import { describe, expect, it } from "vitest";
import { testActuator } from "@actuate/cli/testing";
import actuator from "../fix-record/actuator.js";

const call = { customer: "812", field: "plan" as const, value: "pro", reason: "Paid by bank transfer" };
const key = "sb_secret_test";

/** A Supabase project with one customer, honouring the filters the actuator sends. */
function setup(row: Record<string, string | null> = { plan: "free", email: "a@b.co", notes: null }, opts: { loseFirstAnswer?: boolean } = {}) {
  let lose = opts.loseFirstAnswer ?? false;
  const t = testActuator(actuator, {
    config: { demo: false, serviceKey: key },
    http: async (r) => {
      const q = new URL(r.url).searchParams;
      if (q.get("id") !== "eq.812") return [];
      if (r.method !== "PATCH") return [{ [q.get("select")!]: row[q.get("select")!] ?? null }];
      const body = (await r.json()) as Record<string, string>;
      const [field] = Object.keys(body) as [string];
      if (q.get(field) !== (row[field] === null ? "is.null" : `eq.${row[field]}`)) return [];
      Object.assign(row, body);
      if (lose) { lose = false; return new Response("", { status: 502 }); }
      return [row];
    },
  });
  return { t, row };
}
const writes = (t: ReturnType<typeof setup>["t"]) => t.requests.filter((r) => r.method === "PATCH");

describe("fix-record", () => {
  it("reads one column of one row, writes nothing before a yes, and logs old and new", async () => {
    const { t, row } = setup();
    const run = await t.start(call);
    expect(new URL(t.requests[0]!.url).search).toBe("?id=eq.812&select=plan");
    expect(t.approvals[0]).toMatchObject({ notify: "owner", message: expect.stringContaining("free → pro\n\nPaid by bank transfer") });
    expect(writes(t)).toHaveLength(0);
    await t.approve("change", { note: "ok" });
    expect(t.run(run.runId).output).toEqual({ status: "CHANGED", old: "free", note: "ok" });
    expect(row.plan).toBe("pro");
    expect(t.rows("changes")).toMatchObject([{ customer: "812", field: "plan", old: "free", new: "pro", note: "ok" }]);
  });

  it("undoes a change by asking for the old value back, and fills an empty field", async () => {
    const { t, row } = setup();
    await t.start(call); await t.approve("change");
    await t.start({ ...call, value: "free", reason: "Undo that" }); await t.approve("change");
    expect(row.plan).toBe("free");
    const run = await t.start({ ...call, field: "notes", value: "Prefers email & SMS" });
    expect(t.approvals.at(-1)!.message).toContain("(empty) → Prefers email & SMS");
    await t.approve("change");
    expect(t.run(run.runId).output).toEqual({ status: "CHANGED", old: null });
    expect(row.notes).toBe("Prefers email & SMS");
  });

  it("leaves the row alone when someone else changed it while it waited", async () => {
    const { t, row } = setup();
    const run = await t.start(call);
    row.plan = "team";
    await t.approve("change");
    expect(t.run(run.runId).output).toEqual({ status: "MOVED_ON" });
    expect(row.plan).toBe("team");
    expect(t.rows("changes")).toHaveLength(0);
  });

  it("says CHANGED when the write worked but its answer got lost", async () => {
    const { t, row } = setup(undefined, { loseFirstAnswer: true });
    const run = await t.start(call);
    await t.approve("change");
    await t.advance("5 minutes");
    expect(t.run(run.runId).output).toEqual({ status: "CHANGED", old: "free" });
    expect(row.plan).toBe("pro");
  });

  it("changes nothing on a no, on silence, for an unknown customer or for the same value", async () => {
    const { t, row } = setup();
    const no = await t.start(call); await t.reject("change", { note: "Not yet paid" });
    expect(t.run(no.runId).output).toEqual({ status: "REJECTED", note: "Not yet paid" });
    const silent = await t.start(call); await t.advance("24 hours");
    expect(t.run(silent.runId).output).toEqual({ status: "EXPIRED" });
    expect((await t.start({ ...call, customer: "999" })).output).toEqual({ status: "NOT_FOUND" });
    expect((await t.start({ ...call, value: "free" })).output).toEqual({ status: "SAME", old: "free" });
    expect(row.plan).toBe("free");
    expect(writes(t)).toHaveLength(0);
  });

  it("refuses IDs that would widen the filter, bad values, and a missing key", async () => {
    const { t } = setup();
    for (const customer of ["812&id=neq.0", "*", "812,813", "8 12"]) await expect(t.start({ ...call, customer })).rejects.toThrow(/customer/);
    expect((await t.start({ ...call, field: "email", value: "nope" })).error?.message).toContain("not a valid email");
    expect(t.requests).toHaveLength(0);
    expect((await testActuator(actuator, { config: { demo: false } }).start(call)).error?.message).toContain("serviceKey is not set");
  });

  it("sends a new secret key only as apikey, and an old service_role key as a bearer token too", async () => {
    for (const [serviceKey, bearer] of [[key, null], ["eyJhbGciOi.x.y", "Bearer eyJhbGciOi.x.y"]] as const) {
      const t = testActuator(actuator, { config: { demo: false, serviceKey }, http: () => [] });
      await t.start(call);
      expect([t.requests[0]!.headers.get("apikey"), t.requests[0]!.headers.get("authorization")]).toEqual([serviceKey, bearer]);
    }
  });

  it("never shows the key", async () => {
    const t = testActuator(actuator, { config: { demo: false, serviceKey: key }, redactSecrets: true, http: () => new Response(key, { status: 401 }) });
    const run = await t.start(call);
    await t.advance("1 hour");
    expect(t.run(run.runId).status).toBe("FAILED");
    expect(JSON.stringify([t.run(run.runId), t.steps(run.runId), t.logs(run.runId)])).not.toContain(key);
  });
});
