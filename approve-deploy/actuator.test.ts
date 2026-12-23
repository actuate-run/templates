import { test } from "node:test";
import assert from "node:assert/strict";
import { testActuator } from "@actuate/cli/testing";
import actuator from "./actuator.js";

const commit = "a".repeat(40);
const call = { commit, summary: "Fixes the checkout timeout. No migrations." };

test("asks a person first, and out of the box deploys nothing", async () => {
  const t = testActuator(actuator); // no config, no provider: the approval goes to the account's owner
  const run = await t.start(call);
  assert.equal(run.status, "WAITING");
  await t.approve("deploy-ok");
  assert.deepEqual(t.run(run.runId).output, { status: "DRY_RUN", commit, requestId: run.runId });
  assert.equal(t.requests.length, 0);
});

test("starts the workflow once approved, if the branch is still at that commit", async () => {
  const t = testActuator(actuator, {
    config: { repo: "acme/shop", githubToken: "github_pat_test", dryRun: false },
    http: (request) => (request.method === "POST" ? new Response(null, { status: 204 }) : { sha: commit }),
  });
  const run = await t.start(call);
  assert.equal(t.requests.length, 0); // GitHub hears nothing before the approval
  await t.approve("deploy-ok");
  assert.deepEqual(t.run(run.runId).output, { status: "DISPATCHED", commit, requestId: run.runId });
  assert.equal(t.requests.at(-1)!.url, "https://api.github.com/repos/acme/shop/actions/workflows/deploy.yml/dispatches");
});
