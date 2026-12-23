import { test } from "node:test";
import assert from "node:assert/strict";
import { testActuator } from "@actuate/cli/testing";
import actuator from "./actuator.js";

const call = { customer: "812", field: "plan" as const, value: "pro", reason: "Paid by bank transfer" };

test("shows a person the old and new value, then changes one field", async () => {
  const t = testActuator(actuator); // demo is on: one made-up customer, no setup
  const run = await t.start(call);
  assert.equal(run.status, "WAITING");
  assert.match(t.approvals[0]!.message, /free → pro/);
  assert.equal(t.rows("demo_customers")[0]!.plan, "free");
  await t.approve("change");
  assert.deepEqual(t.run(run.runId).output, { status: "CHANGED", old: "free" });
  assert.equal(t.rows("demo_customers")[0]!.plan, "pro");
});

test("asks nobody about a field or value that isn't allowed", async () => {
  const t = testActuator(actuator);
  await assert.rejects(t.start({ ...call, field: "is_admin" as never }), /field/);
  assert.match((await t.start({ ...call, value: "gold" })).error!.message, /not a valid plan/);
  assert.equal(t.approvals.length, 0);
});
