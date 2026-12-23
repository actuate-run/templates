import { ToolError, defineActuator, z } from "@actuate/sdk";

export const ConfigSchema = z.object({
  currency: z.string().default("RM"),
  boss: z.string().min(1).default("owner").describe('Who can see the bank account: "owner" (your account\'s email), or a chat ID for a messaging provider'),
  packers: z.string().default("").describe("Chat ID of the packing group. Empty: nobody is messaged, and the result says PACK"),
});

export const InputSchema = z.object({
  order: z.string().trim().min(1).max(60).describe("Your order number"),
  buyer: z.string().trim().min(1).max(120).describe("Buyer's name, as on the transfer"),
  amount: z.coerce.number().positive().describe("Amount the buyer says they sent"),
  bankRef: z.string().trim().min(4).max(60).describe("Reference number on the receipt"),
  items: z.string().max(500).default("").describe("What to pack"),
});

export const OutputSchema = z.object({
  status: z.enum(["PACK", "NOT_RECEIVED", "NO_ANSWER", "RECEIPT_REUSED", "ALREADY_PACKED", "PENDING"]),
  order: z.string(),
  note: z.string().optional().describe("What the boss wrote, or which order used the receipt first"),
});

/** How long each ask waits before the next one. Three asks in a day; every link stops working when the next goes out. */
const ASKS = ["2 hours", "4 hours", "18 hours"] as const;
const DAY_MS = 86_400_000;

export default defineActuator({
  name: "pack_when_paid",
  description:
    "Use this when a buyer says they paid by bank transfer or sends a receipt. A receipt can be faked, so never tell anyone to pack or " +
    "ship from a receipt. This asks the boss to look in the bank account and returns WAITING until they answer, then PACK (the money is " +
    "in and the packers were told), NOT_RECEIVED, or NO_ANSWER after a day. RECEIPT_REUSED means that another order already used this " +
    "reference. Calling again for an order returns PENDING or ALREADY_PACKED; after NOT_RECEIVED or NO_ANSWER it asks again.",
  config: ConfigSchema,
  input: InputSchema,
  output: OutputSchema,
  optionalCapabilities: ["messaging"], // for the packers, and a boss other than "owner"
  hints: { destructive: false, openWorld: true },
  async run(ctx, input, config): Promise<z.output<typeof OutputSchema>> {
    const { order } = input;
    const bankRef = input.bankRef.replace(/\s/g, "").toUpperCase();
    const amount = `${config.currency}${input.amount.toFixed(2)}`;
    await ctx.db.migrate([
      `CREATE TABLE orders (order_no TEXT PRIMARY KEY, run_id TEXT NOT NULL, buyer TEXT NOT NULL, amount REAL NOT NULL, bank_ref TEXT NOT NULL,
         status TEXT NOT NULL, decided_by TEXT, note TEXT, at INTEGER NOT NULL)`,
      `CREATE INDEX orders_ref ON orders (bank_ref)`,
    ]);

    // Before anyone is asked: a yes that can't reach the packers is no use.
    const { messaging } = ctx;
    if (config.packers && !messaging) throw new ToolError("NOT_CONFIGURED", "packers is set, but no messaging provider is.");

    // Only database work in this step, so two runs can't both claim one order or one receipt.
    const taken = await ctx.step.do("claim", async ({ now }): Promise<z.output<typeof OutputSchema> | null> => {
      const same = await ctx.db.first<{ status: string; at: number }>("SELECT status, at FROM orders WHERE order_no = ?", [order]);
      if (same?.status === "PACK") return { status: "ALREADY_PACKED", order };
      if (same?.status === "PENDING" && same.at > now - DAY_MS) return { status: "PENDING", order }; // older: its run was cancelled
      const used = await ctx.db.first<{ order_no: string }>("SELECT order_no FROM orders WHERE bank_ref = ? AND order_no != ? AND status IN ('PENDING', 'PACK')", [bankRef, order]);
      if (used) return { status: "RECEIPT_REUSED", order, note: `Order ${used.order_no} already used this reference.` };
      await ctx.db.sql`INSERT OR REPLACE INTO orders (order_no, run_id, buyer, amount, bank_ref, status, at)
        VALUES (${order}, ${ctx.runId}, ${input.buyer}, ${input.amount}, ${bankRef}, 'PENDING', ${now})`;
      return null;
    });
    if (taken) return taken;

    let status: "PACK" | "NOT_RECEIVED" | "NO_ANSWER" = "NO_ANSWER";
    let decision: { note?: string; by?: string } = {};
    for (const [i, timeout] of ASKS.entries()) {
      const answer = await ctx.step.waitForApproval(`money-in-${i + 1}`, {
        message: `${i ? "Still waiting. " : ""}Is this in your bank account?\n\n${amount} from ${input.buyer}\nRef ${bankRef}\nOrder ${order}\n\nApprove only if you can see it in the bank, not on a receipt.`,
        notify: config.boss,
        timeout,
      });
      if (answer === null) continue;
      status = answer.approved ? "PACK" : "NOT_RECEIVED";
      decision = answer;
      break;
    }

    await ctx.step.do("save-answer", ({ now }) => ctx.db.sql`UPDATE orders SET status = ${status}, decided_by = ${decision.by ?? null},
      note = ${decision.note ?? null}, at = ${now} WHERE order_no = ${order}`);
    if (status === "PACK" && messaging && config.packers) {
      // The key stays the same if this run is retried later, so a provider that honours it sends once.
      const body = [`Paid. Pack order ${order} for ${input.buyer}.`, input.items, decision.note].filter(Boolean).join("\n");
      await ctx.step.do("tell-packers", { retries: 3 }, () => messaging.send(config.packers, body, { idempotencyKey: `${ctx.runId}:pack` }));
    }
    return { status, order, ...(decision.note ? { note: decision.note } : {}) };
  },
});
