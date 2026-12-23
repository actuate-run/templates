import { ToolError, defineActuator, secret, z, type HttpProvider } from "@actuate/sdk";

/** Your Supabase project's host. Only this host can be called. */
const HOST = "your-project.supabase.co";
/** The only columns an agent may change, and what each accepts. Everything else is refused. */
const FIELDS = { plan: z.enum(["free", "pro", "team"]), email: z.email(), notes: z.string().max(500) };

export const ConfigSchema = z.object({
  demo: z.boolean().default(true).describe("Use one made-up customer, 812, kept in this actuator. Turn it off once HOST and serviceKey are set"),
  serviceKey: secret(z.string()).optional().describe("Supabase secret key (sb_secret_… or service_role)"),
  table: z.string().regex(/^\w+$/).default("customers"),
  idColumn: z.string().regex(/^\w+$/).default("id"),
  approver: z.string().min(1).default("owner").describe('Who decides: "owner" (your account\'s email), or a chat ID or email for a messaging provider'),
  approvalTimeout: z.enum(["1 hour", "4 hours", "24 hours"]).default("24 hours"),
});

export const InputSchema = z.object({
  customer: z.string().regex(/^[\w-]{1,64}$/).describe("ID of the one customer to change"),
  field: z.enum(Object.keys(FIELDS) as [keyof typeof FIELDS, ...Array<keyof typeof FIELDS>]),
  value: z.string().min(1).max(500).describe("The new value"),
  reason: z.string().min(5).max(500).describe("Why. The person deciding reads this"),
});

export const OutputSchema = z.object({
  status: z.enum(["CHANGED", "SAME", "NOT_FOUND", "MOVED_ON", "REJECTED", "EXPIRED"]),
  old: z.string().nullable().optional().describe("The value before the change. Ask for it back to undo"),
  note: z.string().optional().describe("What the person wrote"),
});

type Config = z.output<typeof ConfigSchema>;
type Value = string | number | boolean | null;
const text = (v: Value) => (v === null ? null : String(v));

/** One request about one customer's row. Call it inside a step. */
async function supabase(http: HttpProvider, config: Config, customer: string, query: string, init: RequestInit = {}): Promise<Array<Record<string, Value>>> {
  const key = config.serviceKey!;
  // An old service_role key is a JWT and goes in both headers. A new sb_secret_ key is refused as a bearer token.
  const headers = { apikey: key, ...(key.startsWith("eyJ") ? { authorization: `Bearer ${key}` } : {}), "content-type": "application/json", prefer: "return=representation" };
  const res = await http.fetch(`https://${HOST}/rest/v1/${config.table}?${config.idColumn}=eq.${customer}&${query}`, { ...init, headers });
  if (!res.ok) throw new Error(`Supabase answered ${res.status}`);
  return (await res.json()) as Array<Record<string, Value>>;
}

export default defineActuator({
  name: "fix_customer_record",
  description:
    "Change one field on one customer, after a person has seen the old and the new value. Returns WAITING until they decide, then " +
    "CHANGED (with the old value), REJECTED (read the note), EXPIRED (nobody answered), SAME (it already has that value), NOT_FOUND, " +
    "or MOVED_ON (someone else changed it while this waited: look again before asking). To undo, ask for the old value back. " +
    "One field at a time; don't call it again while a request is WAITING.",
  config: ConfigSchema,
  input: InputSchema,
  output: OutputSchema,
  capabilities: ["http"],
  optionalCapabilities: ["messaging"], // only for an approver other than "owner"
  http: { allow: [HOST] },
  hints: { destructive: true, openWorld: true },
  async run(ctx, input, config): Promise<z.output<typeof OutputSchema>> {
    const { customer, field, value } = input;
    await ctx.db.migrate([
      `CREATE TABLE changes (run_id TEXT PRIMARY KEY, customer TEXT NOT NULL, field TEXT NOT NULL, old TEXT, new TEXT NOT NULL, reason TEXT NOT NULL, note TEXT, at INTEGER NOT NULL)`,
      `CREATE TABLE demo_customers (id TEXT PRIMARY KEY, plan TEXT, email TEXT, notes TEXT)`,
      `INSERT INTO demo_customers VALUES ('812', 'free', 'aina@example.com', NULL)`,
    ]);
    // Before anyone is asked: a request that can't work wastes their time.
    if (!FIELDS[field].safeParse(value).success) throw new ToolError("INVALID_VALUE", `"${value}" is not a valid ${field}.`);
    if (!config.demo && !config.serviceKey) throw new ToolError("NOT_CONFIGURED", "serviceKey is not set. The owner sets it in this actuator's config.");

    // `field` is one of FIELDS, never the caller's own text, so it is safe in SQL and in the URL.
    const read = async () => {
      const rows = config.demo
        ? await ctx.db.query<Record<string, Value>>(`SELECT ${field} FROM demo_customers WHERE id = ?`, [customer])
        : await supabase(ctx.http, config, customer, `select=${field}`);
      return rows[0] ? { value: text(rows[0][field] ?? null) } : null;
    };
    const before = await ctx.step.do("read", { retries: 3 }, read);
    if (!before) return { status: "NOT_FOUND" };
    const old = before.value;
    if (old === value) return { status: "SAME", old };

    const decision = await ctx.step.waitForApproval("change", {
      message: `Customer ${customer}, ${field}:\n${old ?? "(empty)"} → ${value}\n\n${input.reason}`,
      notify: config.approver,
      timeout: config.approvalTimeout,
    });
    const note = decision?.note ? { note: decision.note } : {};
    if (decision === null) return { status: "EXPIRED" };
    if (!decision.approved) return { status: "REJECTED", ...note };

    // The write only matches the row while it still holds the value the person saw.
    const changed = await ctx.step.do("write", { retries: 3 }, async () => {
      if (config.demo) await ctx.db.query(`UPDATE demo_customers SET ${field} = ? WHERE id = ? AND ${field} IS ?`, [value, customer, old]);
      else {
        const still = old === null ? `${field}=is.null` : `${field}=eq.${encodeURIComponent(old)}`;
        await supabase(ctx.http, config, customer, still, { method: "PATCH", body: JSON.stringify({ [field]: value }) });
      }
      // Read back, not trusted: a retry after a lost answer matches no row, but the change was made.
      return (await read())?.value === value;
    });
    if (!changed) return { status: "MOVED_ON", ...note };
    await ctx.step.do("log", ({ now }) => ctx.db.sql`INSERT INTO changes VALUES (${ctx.runId}, ${customer}, ${field}, ${old}, ${value}, ${input.reason}, ${decision.note ?? null}, ${now})`);
    return { status: "CHANGED", old, ...note };
  },
});
