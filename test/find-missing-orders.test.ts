import { describe, expect, it } from "vitest";
import { testActuator } from "@actuate/cli/testing";
import actuator from "../find-missing-orders/actuator.js";

const config = { demo: false, shopKey: "ck_1:cs_1", airtableToken: "pat_test", airtableBase: "appX" };

/** A shop with `count` orders, and an Airtable base that starts with `have`. */
function setup(count: number, have: number[], opts: { loseFirstAnswer?: boolean; numbers?: boolean } = {}) {
  const rows = have.map(String);
  let lose = opts.loseFirstAnswer ?? false;
  const orders = Array.from({ length: count }, (_, i) => ({ id: i + 1, total: "20.00", billing: { first_name: "Aina" } }));
  const t = testActuator(actuator, {
    config,
    http: async (r) => {
      const u = new URL(r.url);
      if (u.host === "shop.example.com") {
        const page = Number(u.searchParams.get("page")), per = Number(u.searchParams.get("per_page"));
        return orders.slice((page - 1) * per, page * per);
      }
      if (r.method === "POST") {
        const { records } = (await r.json()) as { records: Array<{ fields: Record<string, string> }> };
        if (records.length > 10) return new Response("", { status: 422 });
        rows.push(...records.map((x) => x.fields["Order ID"]!));
        if (lose) { lose = false; return new Response("", { status: 502 }); }
        return { records };
      }
      const wanted = [...u.searchParams.get("filterByFormula")!.matchAll(/\{Order ID\}&''='(\d+)'/g)].map((m) => m[1]!);
      return { records: rows.filter((id) => wanted.includes(id)).map((id) => ({ fields: { "Order ID": opts.numbers ? Number(id) : id } })) };
    },
  });
  return { t, rows };
}

describe("find-missing-orders", () => {
  it("compares two days of paid orders, leaving out the last hour", async () => {
    const { t } = setup(2, [1, 2]);
    expect((await t.start({})).output).toEqual({ orders: 2, missing: 0, added: 0 });
    const q = new URL(t.requests[0]!.url).searchParams;
    expect(Date.parse(q.get("before")!) - Date.parse(q.get("after")!)).toBe(47 * 3_600_000);
    expect(q.getAll("status[]")).toEqual(["processing", "completed"]);
    expect(t.requests[0]!.headers.get("authorization")).toBe(`Basic ${btoa("ck_1:cs_1")}`);
    expect(t.ownerNotifications[0]!.text).toContain("All 2 orders");
  });

  it("adds exactly the missing ones, in tens, and never one that turned up meanwhile", async () => {
    const { t, rows } = setup(30, [1, 2, 3]);
    const run = await t.start({});
    expect(t.approvals[0]!.message).toContain("27 orders are not in your records");
    expect(t.approvals[0]!.message).toContain("and 7 more");
    rows.push("30");
    await t.approve("add");
    expect(t.run(run.runId).output).toEqual({ orders: 30, missing: 27, added: 26 });
    expect(rows.map(Number).sort((a, b) => a - b)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
  });

  it("adds an order once when Airtable saved it but the answer got lost", async () => {
    const { t, rows } = setup(2, [1], { loseFirstAnswer: true });
    await t.start({});
    await t.approve("add");
    await t.advance("5 minutes");
    expect([...rows].sort()).toEqual(["1", "2"]);
  });

  it("reads every page, and recognises IDs kept as numbers", async () => {
    const { t } = setup(230, Array.from({ length: 230 }, (_, i) => i + 1), { numbers: true });
    expect((await t.start({})).output).toEqual({ orders: 230, missing: 0, added: 0 });
  });

  it("asks again the next morning when nobody answered, and stops after a no", async () => {
    const { t } = setup(2, [1]);
    await t.start({});
    await t.advance("20 hours");
    await t.start({});
    expect(t.approvals).toHaveLength(2);
    await t.reject("add");
    expect((await t.start({})).output).toEqual({ orders: 2, missing: 0, added: 0 });
  });

  it("points at the sync when nothing arrived at all", async () => {
    const { t } = setup(5, []);
    await t.start({});
    expect(t.approvals[0]!.message).toContain("the sync itself may be broken");
  });

  it("fails, so the owner gets an alert, when a login stops working or a key is missing", async () => {
    const t = testActuator(actuator, { config, http: () => new Response("", { status: 401 }) });
    const run = await t.start({});
    await t.advance("1 hour");
    expect(t.run(run.runId)).toMatchObject({ status: "FAILED", error: { message: expect.stringContaining("The shop answered 401") } });
    expect((await testActuator(actuator, { config: { demo: false } }).start({})).error?.message).toContain("or turn demo on");
  });

  it("stays inside one pass's limits on the largest day it takes", async () => {
    const { t, rows } = setup(999, []);
    const run = await t.start({});
    expect(run.status).toBe("WAITING");
    await t.approve("add");
    expect(t.run(run.runId)).toMatchObject({ status: "COMPLETED", output: { orders: 999, missing: 200, added: 200 } }); // the rest tomorrow
    expect(new Set(rows).size).toBe(200);
  });
});
