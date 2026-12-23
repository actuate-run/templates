import { describe, expect, it } from "vitest";
import { testActuator } from "@actuate/cli/testing";
import actuator from "../pack-when-paid/actuator.js";

const paid = { order: "88", buyer: "Aina", amount: 320, bankRef: "MB 8841" };
const setup = (config: Record<string, unknown> = { packers: "packing-group" }) => testActuator(actuator, { config });

describe("pack-when-paid", () => {
  it("asks the boss to look in the bank, with the amount, name and reference", async () => {
    const t = setup({});
    expect((await t.start(paid)).status).toBe("WAITING");
    expect(t.approvals[0]).toMatchObject({ notify: "owner", message: expect.stringContaining("RM320.00 from Aina\nRef MB8841\nOrder 88") });
    expect(t.approvals[0]!.message).toContain("not on a receipt");
  });

  it("asks three times in a day, then gives up, and only the newest link works", async () => {
    const t = setup();
    const run = await t.start(paid);
    const first = t.approvals[0]!.approveUrl!;
    await t.advance("2 hours");
    expect(await t.followLink(first)).toMatchObject({ ok: false });
    await t.advance("4 hours"); await t.advance("18 hours");
    expect(t.approvals).toHaveLength(3);
    expect(t.run(run.runId).output).toEqual({ status: "NO_ANSWER", order: "88" });
    expect(t.messages).toHaveLength(0);
  });

  it("tells the packers nothing on a no, and asks again if the buyer pays later", async () => {
    const t = setup();
    const run = await t.start(paid);
    await t.reject("money-in-1", { note: "Nothing from Aina today" });
    expect(t.run(run.runId).output).toEqual({ status: "NOT_RECEIVED", order: "88", note: "Nothing from Aina today" });
    expect(t.messages).toHaveLength(0);
    const later = await t.start({ ...paid, bankRef: "MB9000" });
    await t.approve("money-in-1", { runId: later.runId });
    expect(t.run(later.runId).output).toEqual({ status: "PACK", order: "88" });
    expect(t.messages).toHaveLength(1);
  });

  it("never packs an order twice, whoever calls again", async () => {
    const t = setup();
    await t.start(paid);
    expect((await t.start(paid)).output).toEqual({ status: "PENDING", order: "88" });
    await t.approve("money-in-1");
    await t.advance("3 days"); // long after a repeated call would match the first run
    expect((await t.start(paid)).output).toEqual({ status: "ALREADY_PACKED", order: "88" });
    expect(t.messages).toHaveLength(1);
  });

  it("refuses a used reference however it is typed, but not one the boss turned down", async () => {
    const t = setup();
    await t.start(paid);
    expect((await t.start({ ...paid, order: "89", bankRef: " mb 8841 " })).output).toMatchObject({ status: "RECEIPT_REUSED" });
    await t.reject("money-in-1");
    expect((await t.start({ ...paid, order: "89" })).status).toBe("WAITING"); // a mistyped order number, corrected
  });

  it("takes the amount as text, as a form sends it, and says so when the packers can't be reached", async () => {
    expect((await setup({}).start({ ...paid, amount: "320" as never })).status).toBe("WAITING");
    const t = testActuator(actuator, { config: { packers: "packing-group" }, providers: { messaging: undefined } });
    expect((await t.start(paid)).error?.message).toContain("no messaging provider");
    expect(t.approvals).toHaveLength(0);
  });
});
