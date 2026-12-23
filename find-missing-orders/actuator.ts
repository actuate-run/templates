import { defineActuator, secret, z, type HttpProvider } from "@actuate/sdk";

/** Your WooCommerce shop's host, exactly as in the browser: redirects are not followed. */
const SHOP = "shop.example.com";
const AIRTABLE = "api.airtable.com";

export const ConfigSchema = z.object({
  demo: z.boolean().default(true).describe("Compare made-up orders. Turn it off once SHOP and the keys below are set"),
  shopKey: secret(z.string()).optional().describe("WooCommerce read-only key, as ck_…:cs_…"),
  airtableToken: secret(z.string()).optional().describe("Airtable token for the base: data.records read and write"),
  airtableBase: z.string().default("").describe("Base ID, app…"),
  airtableTable: z.string().default("Orders"),
  idField: z.string().regex(/^[\w ]+$/).default("Order ID").describe("The column that holds the shop's order ID"),
  approver: z.string().min(1).default("owner").describe('Who decides: "owner" (your account\'s email), or a chat ID or email for a messaging provider'),
  sayWhenFine: z.boolean().default(true).describe("Email you when nothing is missing too, so silence means that something broke"),
});

export const InputSchema = z.object({}); // the schedule starts it; so does Start run in the dashboard

type Config = z.output<typeof ConfigSchema>;
type Order = { id: string; name: string; total: string };

const DEMO: Order[] = [
  { id: "1041", name: "Aina", total: "42.00" },
  { id: "demo-1042", name: "Ben", total: "120.00" },
  { id: "demo-1043", name: "Mei", total: "58.50" },
];
const PAGE = 100;
const ids = (orders: Order[]) => JSON.stringify(orders.map((o) => o.id));

/** Paid orders placed between the two times. Call it inside a step. */
async function shopOrders(http: HttpProvider, config: Config, after: number, before: number): Promise<Order[]> {
  const orders: Order[] = [];
  for (let page = 1; page <= 10; page++) {
    const query = new URLSearchParams({
      after: new Date(after).toISOString(), before: new Date(before).toISOString(), dates_are_gmt: "true",
      per_page: String(PAGE), page: String(page), _fields: "id,total,billing",
    });
    for (const status of ["processing", "completed"]) query.append("status[]", status);
    const res = await http.fetch(`https://${SHOP}/wp-json/wc/v3/orders?${query}`, { headers: { authorization: `Basic ${btoa(config.shopKey ?? "")}` } });
    if (!res.ok) throw new Error(`The shop answered ${res.status}`);
    const rows = (await res.json()) as Array<{ id: number; total: string; billing?: { first_name?: string } }>;
    orders.push(...rows.map((o) => ({ id: String(o.id), name: o.billing?.first_name ?? "", total: o.total })));
    if (rows.length < PAGE) return orders;
  }
  throw new Error("More than 1,000 orders in two days: narrow the window in actuator.ts");
}

async function airtable(http: HttpProvider, config: Config, query: string, body?: object): Promise<{ records: Array<{ fields: Record<string, unknown> }> }> {
  const res = await http.fetch(`https://${AIRTABLE}/v0/${config.airtableBase}/${encodeURIComponent(config.airtableTable)}${query}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${config.airtableToken}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw new Error(`Airtable answered ${res.status}`);
  return (await res.json()) as { records: Array<{ fields: Record<string, unknown> }> };
}

/** Which of these orders the records already have. `&''` compares as text, whether the column holds text or numbers. */
async function recorded(http: HttpProvider, config: Config, orders: Order[]): Promise<Set<string>> {
  if (config.demo) return new Set(["1041"]);
  const found = new Set<string>();
  for (let i = 0; i < orders.length; i += 50) {
    const formula = `OR(${orders.slice(i, i + 50).map((o) => `{${config.idField}}&''='${o.id}'`).join(",")})`;
    const { records } = await airtable(http, config, `?${new URLSearchParams({ filterByFormula: formula, pageSize: "100" })}`);
    for (const r of records) found.add(String(r.fields[config.idField]));
  }
  return found;
}

export default defineActuator({
  name: "find_missing_orders",
  description:
    "Every morning, compares the shop's paid orders with the records they should have reached, asks a person about the missing ones, and adds those after a yes.",
  config: ConfigSchema,
  input: InputSchema,
  capabilities: ["http"],
  optionalCapabilities: ["messaging"], // only for an approver other than "owner"
  http: { allow: [SHOP, AIRTABLE] },
  cron: ["0 0 * * *"], // 00:00 UTC = 08:00 in Malaysia
  async run(ctx, _input, config) {
    await ctx.db.migrate([
      `CREATE TABLE missing (order_id TEXT PRIMARY KEY, name TEXT NOT NULL, total TEXT NOT NULL, status TEXT NOT NULL, found_at INTEGER NOT NULL)`,
    ]);
    if (!config.demo && !(config.shopKey && config.airtableToken && config.airtableBase)) {
      throw new Error("Set shopKey, airtableToken and airtableBase, or turn demo on.");
    }

    // Two days, so a morning that failed is covered by the next one. The last hour is left out: those may still be on their way.
    const checked = await ctx.step.do("compare", { retries: 3 }, async ({ now }) => {
      const orders = config.demo ? DEMO : await shopOrders(ctx.http, config, now - 48 * 3_600_000, now - 3_600_000);
      const have = await recorded(ctx.http, config, orders);
      const gone = orders.filter((o) => !have.has(o.id));
      await ctx.db.sql`INSERT OR IGNORE INTO missing SELECT value ->> 'id', value ->> 'name', value ->> 'total', 'OPEN', ${now} FROM json_each(${JSON.stringify(gone)})`;
      return { orders: orders.length, none: orders.length > 3 && gone.length === orders.length };
    });
    // Includes the ones nobody answered yesterday, but never the made-up ones once demo is off. An order a person said no to is never asked about again.
    const open = await ctx.step.do("list-open", () => ctx.db.query<Order>("SELECT order_id AS id, name, total FROM missing WHERE status = 'OPEN' AND (order_id LIKE 'demo-%') = ? ORDER BY order_id LIMIT 200", [config.demo ? 1 : 0]));
    if (open.length === 0) {
      if (config.sayWhenFine && !config.demo) await ctx.step.do("all-fine", () => ctx.notifyOwner(`All ${checked.orders} orders from the last two days are in your records.`, { subject: "No missing orders" }));
      return { orders: checked.orders, missing: 0, added: 0 };
    }

    const shown = open.slice(0, 20).map((o) => `#${o.id} ${o.name} ${o.total}`).join("\n");
    const decision = await ctx.step.waitForApproval("add", {
      message: `${config.demo ? "(Made-up orders: demo is on.) " : ""}${open.length} ${open.length === 1 ? "order is" : "orders are"} not in your records:\n${shown}${open.length > 20 ? `\nand ${open.length - 20} more` : ""}\n\n` +
        `${checked.none ? "None of the recent orders arrived, so the sync itself may be broken. " : ""}Add ${open.length === 1 ? "it" : "them"}?`,
      notify: config.approver,
      timeout: "20 hours", // over before the next morning's run
    });
    if (!decision?.approved) {
      if (decision) await ctx.step.do("ignore", () => ctx.db.sql`UPDATE missing SET status = 'IGNORED' WHERE order_id IN (SELECT value FROM json_each(${ids(open)}))`);
      return { orders: checked.orders, missing: open.length, added: 0 };
    }

    let added = 0;
    for (let i = 0; i < open.length; i += 10) { // Airtable takes ten at a time
      const batch = open.slice(i, i + 10);
      added += await ctx.step.do(`add-${i / 10 + 1}`, { retries: 3 }, async () => {
        // Looked up again: some may have arrived since, or an earlier attempt may have added them before its answer got lost.
        const have = await recorded(ctx.http, config, batch);
        const rest = batch.filter((o) => !have.has(o.id));
        if (rest.length && !config.demo) {
          await airtable(ctx.http, config, "", { typecast: true, records: rest.map((o) => ({ fields: { [config.idField]: o.id, Name: o.name, Total: o.total } })) });
        }
        await ctx.db.sql`UPDATE missing SET status = 'DONE' WHERE order_id IN (SELECT value FROM json_each(${ids(batch)}))`;
        return rest.length;
      });
    }
    return { orders: checked.orders, missing: open.length, added };
  },
});
