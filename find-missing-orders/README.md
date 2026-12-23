# find-missing-orders

When the shop's webhook never arrives, nothing fails and nobody is told. The order is just missing from the client's records until a customer asks. This checks from outside, every morning: it compares the shop's paid orders with the records, asks about the missing ones, and adds them after a yes.

```
08:00 → compare two days of orders with the records ─┬─ nothing missing → "All 14 orders…" email
                                                     └─ some missing → waitForApproval("add") ─┬─ approved → look again → add what is still missing
                                                                                               ├─ rejected → never ask about those again
                                                                                               └─ no answer → ask again tomorrow
```

```sh
npm create actuate my-bot -- --template find-missing-orders
cd my-bot && npm install && npx actuate dev
curl -X POST localhost:8787/run -H 'content-type: application/json' -d '{}'   # don't wait for the morning
npx actuate test   # actuator.test.ts: made-up orders and a test clock, no setup
```

It works before you set anything up: with `demo` on (the default) it compares made-up orders. It needs no messaging provider and runs on the free Sandbox plan.

## Connect a WooCommerce shop and an Airtable base

1. In `actuator.ts`, set `SHOP` to the shop's host exactly as in the browser, with or without `www.`: redirects are not followed.
2. In WooCommerce, create a **read-only** key (Settings → Advanced → REST API). `shopKey` is the two parts joined by a colon: `ck_…:cs_…`.
3. In Airtable, create a token for that one base with `data.records:read` and `data.records:write`.
4. The table needs three fields: the one named in `idField` (default `Order ID`), `Name` and `Total`.
5. Set `shopKey`, `airtableToken` and `airtableBase` in the dashboard's Config tab, and turn `demo` off. For `actuate dev`, put them in `.dev.vars` as `ACTUATE_CONFIG={...}`. Never put keys in `actuate.config.json`, which is committed.
6. Press **Start run** once to see it work now.

Another shop or another place for the records? Change `shopOrders` and `airtable`; the rest stays the same. Google Sheets needs a Google sign-in, which this doesn't have.

## Configuration

| Key | Default | What it does |
| --- | --- | --- |
| `demo` | `true` | Compare made-up orders (`demo-1042` and `demo-1043`) and add nothing. They are never mixed with real ones. |
| `shopKey` | not set | Secret. WooCommerce key, `ck_…:cs_…`. |
| `airtableToken` | not set | Secret. |
| `airtableBase` | `""` | Base ID, `app…`. |
| `airtableTable` | `"Orders"` | Table name or ID. |
| `idField` | `"Order ID"` | The field that holds the shop's order ID. Text and number fields both work. |
| `approver` | `"owner"` | Who decides. `"owner"` emails your Actuate account (under `actuate dev`, the terminal). A chat ID or email address needs a messaging provider. |
| `sayWhenFine` | `true` | Email you when nothing is missing too, so a silent morning means that something broke. |

Capabilities: `http`, to `SHOP` and `api.airtable.com` only, and optionally `messaging`.

## What it checks

- Orders with the status *processing* or *completed*, from the last two days. A morning that failed is covered by the next one.
- Not the last hour, because those may still be on their way.
- Up to 1,000 orders in two days. It adds at most 200 a morning and asks about the rest on the next one.

Just before adding, it looks again, so an order that turned up late, or was added by an attempt whose answer got lost, isn't added twice. If your own sync adds the same order in that very moment, you can still get two.

If the shop or Airtable refuses the login, the run fails and Actuate emails you.

## What it waits for

| Wait | Resolved by | Timeout |
| --- | --- | --- |
| `add` | You, through the signed link or the dashboard's approval queue | 20 hours → asked again next morning |

The email lists up to 20 orders with the buyer's first name and total.

## Data

Table `missing`: `order_id`, `name`, `total`, `status` (`OPEN`, `DONE`, `IGNORED`), `found_at`.
