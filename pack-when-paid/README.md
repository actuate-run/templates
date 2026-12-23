# pack-when-paid

For sellers who take bank transfers, where someone else packs. A receipt can be edited, so the packers hear nothing until the person who can see the bank account says that the money is in.

```
new order → receipt used before? → RECEIPT_REUSED
          → waitForApproval, asked 3 times in a day ─┬─ approved → tell the packers → PACK
                                                     ├─ rejected → NOT_RECEIVED (+ note)
                                                     └─ no answer → NO_ANSWER
```

It doesn't look into the bank for you: no code here can. It makes sure that nobody packs because of a screenshot, reminds the boss, and refuses a reference that another order already used. If your buyers will pay through a payment link, use that instead, because it confirms itself.

```sh
npm create actuate my-bot -- --template pack-when-paid
cd my-bot && npm install && npx actuate dev
npx actuate test   # actuator.test.ts: fake messages and a test clock, no setup
```

It runs on the free Sandbox plan. With no setup, questions go to your account's email.

## Set it up for a shop

1. Make a Telegram bot with [@BotFather](https://t.me/BotFather) and add it in the dashboard under Settings → Providers. The boss must send the bot a message first. Add the bot to the packing group.
2. In the Config tab, set `boss` and `packers` to those chat IDs. The boss gets Approve and Reject buttons in Telegram.
3. Choose how orders come in: the form below, your own order bot, or an agent.

On the Sandbox, 50 messages a day covers about 12 to 25 orders, depending on how often the boss needs reminding.

## Orders from a Google Form

Make a form with these questions, in this order: order number, buyer's name, amount, bank reference, items. In the form's **⋮ → Apps Script**, paste this, with the webhook URL and secret from the dashboard's **Connect** tab. Then add a trigger for `onSubmit`, *From form*, *On form submit*.

```js
const URL = "https://run.actuate.run/a/<id>/webhook";
const SECRET = "<webhook secret>";

function onSubmit(e) {
  const [order, buyer, amount, bankRef, items] = e.response.getItemResponses().map((r) => String(r.getResponse()));
  UrlFetchApp.fetch(URL, {
    method: "post",
    contentType: "application/json",
    headers: { "x-actuate-secret": SECRET },
    payload: JSON.stringify({ order, buyer, amount, bankRef, items: items || "" }),
  });
}
```

Use *Short answer* for all five, because Google leaves out other kinds when they are unanswered, which would shift the rest. Make the first four required, and turn on number validation for **amount**, so nobody types "RM320".

## Configuration

| Key | Default | What it does |
| --- | --- | --- |
| `currency` | `"RM"` | Shown before the amount. |
| `boss` | `"owner"` | Who can see the bank account. `"owner"` emails your Actuate account (under `actuate dev`, the terminal). A chat ID needs a messaging provider. |
| `packers` | `""` | Chat ID of the packing group. Empty: nobody is messaged, and the result says `PACK`. |

Capabilities: none required, optionally `messaging`.

## How an agent uses this

An order bot calls it when a buyer sends a receipt:

```json
{ "method": "tools/call", "params": { "name": "pack_when_paid", "arguments": {
  "order": "88", "buyer": "Aina", "amount": 320, "bankRef": "MB8841", "items": "2 butter cakes" } } }
```

The call returns `WAITING` with a `runId`, so the bot can say *"Thanks, we're checking the payment."* Later, `actuate_get_run` returns:

```json
{ "status": "PACK", "order": "88" }
```

An order is packed once: calling again gives `PENDING` while the boss hasn't answered, and `ALREADY_PACKED` afterwards. After `NOT_RECEIVED` or `NO_ANSWER`, calling again asks the boss again. If the message to the packers can't be sent, the run fails and Actuate emails you: fix the chat ID and retry that run from the dashboard, because calling the tool again only answers `ALREADY_PACKED`.

Error: `NOT_CONFIGURED` (`packers` is set, but there is no messaging provider).

## What it waits for

| Wait | Resolved by | Timeout |
| --- | --- | --- |
| `money-in-1` | The boss | 2 hours, then a reminder |
| `money-in-2` | The boss | 4 hours, then a reminder |
| `money-in-3` | The boss | 18 hours → NO_ANSWER |

Whoever holds the link can approve, so send it to the boss alone and not to the group that packs. Telegram can deliver a message twice in rare cases; the order number is in it, so packers can tell.

## Data

Table `orders`: `order_no`, `run_id`, `buyer`, `amount`, `bank_ref`, `status` (`PENDING`, `PACK`, `NOT_RECEIVED`, `NO_ANSWER`), `decided_by`, `note`, `at`.
