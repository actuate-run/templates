import { test } from "node:test";
import assert from "node:assert/strict";
import { testActuator } from "@actuate/cli/testing";
import actuator from "./actuator.js";

test("asks about the missing orders, and adds them after a yes", async () => {
  const t = testActuator(actuator); // demo is on: three made-up orders, one of them recorded
  const run = await t.start({});
  assert.equal(run.status, "WAITING");
  assert.match(t.approvals[0]!.message, /2 orders are not in your records:\n#demo-1042 Ben 120.00\n#demo-1043 Mei 58.50/);
  await t.approve("add");
  assert.deepEqual(t.run(run.runId).output, { orders: 3, missing: 2, added: 2 });
});

test("a no is remembered: the next morning doesn't ask again", async () => {
  const t = testActuator(actuator);
  await t.start({});
  await t.reject("add");
  assert.deepEqual((await t.start({})).output, { orders: 3, missing: 0, added: 0 });
  assert.equal(t.approvals.length, 1);
});
