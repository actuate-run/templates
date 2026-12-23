import { test } from "node:test";
import assert from "node:assert/strict";
import { testActuator } from "@actuate/cli/testing";
import actuator from "./actuator.js";

const paid = { order: "88", buyer: "Aina", amount: 320, bankRef: "MB 8841", items: "2 butter cakes" };

test("the packers hear nothing until the boss has seen the money", async () => {
  const t = testActuator(actuator, { config: { packers: "packing-group" } });
  const run = await t.start(paid);
  await t.advance("2 hours"); // no answer: the boss is asked again
  assert.equal(t.approvals.length, 2);
  assert.equal(t.messages.length, 0);
  await t.approve("money-in-2");
  assert.deepEqual(t.run(run.runId).output, { status: "PACK", order: "88" });
  assert.deepEqual(t.messages.map((m) => [m.to, m.text]), [["packing-group", "Paid. Pack order 88 for Aina.\n2 butter cakes"]]);
});

test("one receipt pays for one order", async () => {
  const t = testActuator(actuator);
  await t.start(paid);
  const again = await t.start({ ...paid, order: "89", bankRef: "mb8841" });
  assert.deepEqual(again.output, { status: "RECEIPT_REUSED", order: "89", note: "Order 88 already used this reference." });
});
