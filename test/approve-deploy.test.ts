import { describe, expect, it } from "vitest";
import { testActuator } from "@actuate/cli/testing";
import actuator from "../approve-deploy/actuator.js";

const commit = "a".repeat(40);
const call = { commit, summary: "Fixes the checkout timeout. No migrations." };
const token = "github_pat_secret_value";

/** GitHub with the branch at `head`, answering the dispatch with `dispatch`. */
const setup = (opts: { head?: string; dispatch?: () => Response; config?: Record<string, unknown> } = {}) =>
  testActuator(actuator, {
    config: { repo: "acme/shop", githubToken: token, dryRun: false, ...opts.config },
    http: (request) => (request.method === "POST" ? (opts.dispatch?.() ?? new Response(null, { status: 204 })) : { sha: opts.head ?? commit }),
  });
const dispatches = (t: ReturnType<typeof setup>) => t.requests.filter((r) => r.method === "POST");

describe("approve-deploy", () => {
  it("shows the approver the commit and the summary, and sends nothing to GitHub until they decide", async () => {
    const t = setup();
    expect((await t.start(call)).status).toBe("WAITING");
    expect(t.approvals[0]).toMatchObject({ notify: "owner", message: expect.stringContaining(`acme/shop@${commit.slice(0, 7)}`) });
    expect(t.approvals[0]!.message).toContain(call.summary);
    expect(t.requests).toHaveLength(0);
  });

  it("dispatches the configured workflow on the configured branch, with the token, and records who decided", async () => {
    const t = setup({ config: { branch: "release", workflow: "ship.yml" } });
    const run = await t.start(call);
    await t.approve("deploy-ok", { note: "Go" });
    expect(t.run(run.runId).output).toEqual({ status: "DISPATCHED", commit, requestId: run.runId, note: "Go" });
    expect(t.requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      "GET /repos/acme/shop/commits/release",
      "POST /repos/acme/shop/actions/workflows/ship.yml/dispatches",
    ]);
    expect(await dispatches(t)[0]!.json()).toEqual({ ref: "release" });
    expect(dispatches(t)[0]!.headers.get("authorization")).toBe(`Bearer ${token}`);
    expect(t.rows("deploys")[0]).toMatchObject({ commit_sha: commit, status: "DISPATCHED", note: "Go" });
  });

  it("deploys nothing when rejected, unanswered, or when the branch moved on", async () => {
    const rejected = setup();
    const a = await rejected.start(call);
    await rejected.reject("deploy-ok", { note: "Not on a Friday" });
    expect(rejected.run(a.runId).output).toEqual({ status: "REJECTED", commit, requestId: a.runId, note: "Not on a Friday" });

    const expired = setup();
    const b = await expired.start(call);
    await expired.advance("4 hours");
    expect(expired.run(b.runId).output).toEqual({ status: "EXPIRED", commit, requestId: b.runId });

    const stale = setup({ head: "b".repeat(40) });
    const c = await stale.start(call);
    await stale.approve();
    expect(stale.run(c.runId).output).toEqual({ status: "STALE", commit, requestId: c.runId });

    for (const t of [rejected, expired, stale]) expect(dispatches(t)).toHaveLength(0);
  });

  it("asks once per commit: an open request is PENDING, and a rejection or a deploy stands", async () => {
    const t = setup();
    const first = await t.start(call);
    const again = await t.start({ ...call, summary: "Please, it is really urgent now." });
    expect(again.output).toEqual({ status: "PENDING", commit, requestId: first.runId });
    expect(t.approvals).toHaveLength(1);
    await t.reject("deploy-ok", { note: "No" });
    expect((await t.start(call)).output).toEqual({ status: "REJECTED", commit, requestId: first.runId, note: "No" });

    const other = { ...call, commit: "c".repeat(40) };
    const shipped = setup({ head: other.commit });
    const run = await shipped.start(other);
    await shipped.approve();
    expect((await shipped.start(other)).output).toEqual({ status: "DISPATCHED", commit: other.commit, requestId: run.runId });
    expect(dispatches(shipped)).toHaveLength(1);
  });

  it("can ask again after nobody answered, after a dry run, and after GitHub refused", async () => {
    const expired = setup();
    await expired.start(call);
    await expired.advance("4 hours");
    expect((await expired.start(call)).status).toBe("WAITING");

    const dry = setup({ config: { dryRun: true } });
    const run = await dry.start(call);
    await dry.approve();
    expect(dry.run(run.runId).output).toMatchObject({ status: "DRY_RUN" });
    expect((await dry.start(call)).status).toBe("WAITING");

    const refused = setup({ dispatch: () => new Response("{}", { status: 422 }) });
    await refused.start(call);
    await refused.approve();
    expect((await refused.start(call)).status).toBe("WAITING");
  });

  it("never repeats a dispatch that may have gone through", async () => {
    const t = setup({ dispatch: () => { throw new Error("connection reset"); } });
    const run = await t.start(call);
    await t.approve();
    await t.advance("1 day");
    expect(t.run(run.runId).status).toBe("FAILED");
    expect(dispatches(t)).toHaveLength(1);
    expect((await t.start(call)).output).toMatchObject({ status: "DISPATCHED", requestId: run.runId });
    expect(dispatches(t)).toHaveLength(1);
  });

  it("says what is wrong, without the token: refused by GitHub, or not configured", async () => {
    const refused = setup({ dispatch: () => new Response("{}", { status: 422 }) });
    const run = await refused.start(call);
    await refused.approve();
    expect(refused.run(run.runId).error).toMatchObject({ code: "GITHUB_REFUSED", retryable: false, details: { status: 422 } });
    expect(JSON.stringify(refused.run(run.runId))).not.toContain(token);

    const unset = setup({ config: { githubToken: undefined } });
    expect((await unset.start(call)).error).toMatchObject({ code: "NOT_CONFIGURED" });
    expect(unset.approvals).toHaveLength(0);
  });

  it("takes only a full commit SHA", async () => {
    await expect(setup().start({ ...call, commit: "main" })).rejects.toThrow();
  });
});
