# deposit-reminder

A booking bot for clinics, salons and studios. It holds an appointment, sends the customer a deposit payment link, reminds them if they have not paid, confirms once the payment webhook arrives, and messages them again the day before the appointment.

```
check the time ─ in the past → INVALID_TIME, nothing saved or sent
   └─ save booking → send payment link → wait for payment (reminderDelay)
                                           ├─ paid → confirm → sleep until 24 h before → "see you tomorrow"
                                           └─ not yet → reminder → wait (holdAfterReminder)
                                                                     ├─ paid → confirm → …
                                                                     └─ not paid → release slot
```

While it waits, the run hibernates and costs nothing, whether that is two hours or two weeks.

```sh
npm create actuate my-bot -- --template deposit-reminder
cd my-bot && npm install && npx actuate dev
npx actuate test   # actuator.test.ts: fake providers and a test clock, no setup
```

## Configuration

Set in `actuate.config.json` locally, or in the dashboard once deployed.

| Key | Default | What it does |
| --- | --- | --- |
| `businessName` | `"Klinik Pergigian Senyum"` | Shown in every message and on the bill. |
| `depositAmount` | `50` | Deposit in major units (RM 50.00). 1 to 10,000. |
| `currency` | `"MYR"` | ISO 4217 code passed to the payment provider. |
| `reminderDelay` | `"2 hours"` | How long to wait for payment before sending a reminder: `30 minutes`, `2 hours` or `24 hours`. |
| `holdAfterReminder` | `"24 hours"` | How much longer the slot is held after the reminder before it is released. |
| `timeZone` | `"Asia/Kuala_Lumpur"` | Used to format the appointment time in messages. |

Capabilities: `payment` (Stripe, Chip, ToyyibPay or Billplz) and `messaging` (Telegram, WhatsApp, or a custom webhook into your own messaging system). Credentials are listed in `.env.example`. Payment providers need the Maker plan to deploy; `actuate dev` runs it free.

## Triggering a run

Each booking is one run. Post it from your booking form, a chatbot, or an AI agent through the actuator's MCP tool:

```sh
# An appointment three days from now, e.g. 2030-06-20T02:00:00.000Z. An offset works too: 2030-06-20T10:00:00+08:00.
WHEN=$(node -p 'new Date(Date.now() + 3 * 86400000).toISOString()')
curl -X POST localhost:8787/run -H 'content-type: application/json' -d '{
  "customerName": "Aina",
  "email": "aina@example.com",
  "contact": "+60123456789",
  "appointmentIso": "'"$WHEN"'"
}'
```

`appointmentIso` must be in the future. A booking for a time that has passed ends at once with `{ "status": "INVALID_TIME", "reason": "appointmentIso must be in the future." }`, and nothing is saved or sent. Locally, keep it within a week unless you start `npx actuate dev --plan maker`: after payment the run sleeps until the day before the appointment, and the Sandbox plan, which `actuate dev` applies until you log in, allows waits of at most 7 days.

`email` goes on the bill: Chip and Billplz refuse one without it. `contact` is a phone number for WhatsApp, a chat ID for Telegram, or whatever your custom webhook reads as `to`. WhatsApp delivers free text only within 24 hours of the person's last message to you. Outside that, pass an approved template to `ctx.messaging.send` (`{ template: { name, language, variables } }`). Once deployed, send the same JSON to the actuator's `/webhook` URL with your `x-actuate-secret` header.

## Events it waits for

| Event | Sent by | Effect |
| --- | --- | --- |
| `payment.<runId>` | Your payment provider's webhook as a `PaymentEvent`. The bill's `referenceId` is the run ID. | `status: "paid"` confirms the booking; anything else counts as not paid yet. |

Locally, `actuate dev` prints the payment link; opening it posts the `payment.<runId>` event, so you can click your way through the happy path. From the terminal, `npx actuate event payment.<runId> '{"status":"paid"}' --local` does the same; an empty payload (`'{}'`) is not a payment and gets the reminder. To try the reminder path, wait for `reminderDelay` or set it to `30 minutes`; `npx actuate test` runs both paths on a test clock.

## Data

Table `bookings`: `id`, `customer_name`, `contact`, `appointment_at`, `status` (`PENDING`, `CONFIRMED`, `EXPIRED`), `bill_id`, `updated_at`. Browse or export it from the dashboard.
