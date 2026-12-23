# fix-record

An MCP tool that lets an agent such as Claude fix a customer's record, one field at a time. A person sees the old and the new value first. The agent never holds the database key, and it can only ask for the fields you list.

```
read the value → waitForApproval("change") ─┬─ approved → still the old value? ─┬─ yes → write it → CHANGED (+ the old value)
                                            │                                   └─ no  → MOVED_ON
                                            ├─ rejected → REJECTED (+ your note)
                                            └─ timeout → EXPIRED
```

```sh
npm create actuate my-bot -- --template fix-record
cd my-bot && npm install && npx actuate dev
npx actuate test   # actuator.test.ts: made-up data and a test clock, no setup
```

It works before you set anything up: with `demo` on (the default) it changes a made-up customer, `812`, kept in the actuator's own database. It needs no messaging provider and runs on the free Sandbox plan.

## Try it with Claude Code

With `actuate dev` running:

```sh
claude mcp add --transport http fix_customer_record http://localhost:8787/mcp
```

Ask: *"Customer 812 paid by bank transfer, move them to pro."* The approval link appears in the `actuate dev` terminal; after `npx actuate deploy` it goes to your email.

## Connect your Supabase project

1. In `actuator.ts`, set `HOST` to your project's host, such as `abcdefgh.supabase.co`.
2. Set `FIELDS` to the columns an agent may change and what each accepts. Leave out anything it should never touch.
3. In Supabase, create a secret key for this tool (Settings → API keys), so you can revoke it on its own.
4. Set `serviceKey` and turn `demo` off: in the dashboard's Config tab, or for `actuate dev` in `.dev.vars` as `ACTUATE_CONFIG={"serviceKey":"...","demo":false}`. Never put the key in `actuate.config.json`, which is committed.

The key can read and write your whole project. This tool only ever reads and writes the listed fields of one row, but the limit means something only if the agent has no other way in: don't also give it the key or a database connection that can write.

## Configuration

| Key | Default | What it does |
| --- | --- | --- |
| `demo` | `true` | Use the made-up customer. |
| `serviceKey` | not set | Secret. Required once `demo` is off. |
| `table` | `"customers"` | The table, in the `public` schema. |
| `idColumn` | `"id"` | The column that `customer` is looked up by. It should be unique. |
| `approver` | `"owner"` | Who decides. `"owner"` emails your Actuate account (under `actuate dev`, the terminal). A chat ID or email address needs a messaging provider. |
| `approvalTimeout` | `"24 hours"` | After this an unanswered request EXPIRES: `1 hour`, `4 hours` or `24 hours`. |

Capabilities: `http`, to `HOST` only, and optionally `messaging`.

## How an agent uses this

```json
{ "method": "tools/call", "params": { "name": "fix_customer_record", "arguments": {
  "customer": "812", "field": "plan", "value": "pro", "reason": "Paid by bank transfer on 20 December" } } }
```

The call returns `WAITING` with a `runId`. After you decide, `actuate_get_run` returns:

```json
{ "status": "CHANGED", "old": "free" }
```

To undo, the agent asks for the old value back, and you approve that too. `MOVED_ON` means that the value changed while the request waited, so nothing was written.

Errors: `INVALID_VALUE` (the value doesn't fit the field) and `NOT_CONFIGURED` (no key, and `demo` is off).

## What it waits for

| Wait | Resolved by | Timeout |
| --- | --- | --- |
| `change` | You, through the signed link or the dashboard's approval queue. A note goes back to the agent. | `approvalTimeout` → EXPIRED |

The person sees the customer's ID, both values and the agent's reason. The agent wrote the reason, so check the values.

## Data

Table `changes`: `run_id`, `customer`, `field`, `old`, `new`, `reason`, `note`, `at`. Table `demo_customers` holds the made-up customer.
