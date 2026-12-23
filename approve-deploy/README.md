# approve-deploy

An MCP tool that lets a coding agent ship, but not on its own. The agent names a commit and says what it changes; you approve it from an email; the actuator starts your GitHub deploy workflow. The agent never holds the GitHub token, so there is no way around the approval.

```
save request → waitForApproval("deploy-ok") ─┬─ approved → is the branch still at that commit? ─┬─ yes → start the workflow → DISPATCHED
                                             │                                                  └─ no  → STALE
                                             ├─ rejected → REJECTED (+ your note)
                                             └─ timeout → EXPIRED
```

```sh
npm create actuate my-bot -- --template approve-deploy
cd my-bot && npm install && npx actuate dev
npx actuate test   # actuator.test.ts: a fake GitHub and a test clock, no setup
```

It works before you set anything up: with `dryRun` on (the default) it asks for approval and deploys nothing. It needs no messaging provider and runs on the free Sandbox plan.

## Try it with Claude Code

With `actuate dev` running:

```sh
claude mcp add --transport http deploy_to_production http://localhost:8787/mcp
```

Ask Claude to deploy your latest commit. The approval link appears in the `actuate dev` terminal; after `npx actuate deploy` it goes to your email.

## Turn on real deploys

1. Give your deploy workflow a manual trigger: `on: workflow_dispatch`.
2. Create a [fine-grained token](https://github.com/settings/personal-access-tokens) for that one repository, with **Actions: read and write** and **Contents: read**.
3. Set `repo`, `workflow` and `githubToken`, and turn `dryRun` off: in the dashboard's Config tab, or for `actuate dev` in `.dev.vars` as `ACTUATE_CONFIG={"githubToken":"...","dryRun":false}`. Never put the token in `actuate.config.json`, which is committed.

The approval only means something if the agent has no other way to deploy. Keep tokens that can deploy, or push to the deploy branch, away from it.

## Configuration

| Key | Default | What it does |
| --- | --- | --- |
| `repo` | `"your-org/your-repo"` | GitHub repository, as `owner/name`. |
| `branch` | `"main"` | The only branch that can be deployed. |
| `workflow` | `"deploy.yml"` | File name of the workflow to start. |
| `githubToken` | not set | Secret. Required once `dryRun` is off. |
| `dryRun` | `true` | Ask, record the decision, deploy nothing. |
| `approver` | `"owner"` | Who approves. `"owner"` emails your Actuate account (under `actuate dev`, the terminal). A chat ID or email address needs a messaging provider. |
| `approvalTimeout` | `"4 hours"` | After this an unanswered request EXPIRES: `1 hour`, `4 hours` or `24 hours`. |

Capabilities: `http`, to `api.github.com` only, and optionally `messaging`.

## How an agent uses this

```json
{ "method": "tools/call", "params": { "name": "deploy_to_production", "arguments": {
  "commit": "3f2a9c1e5b7d4f6a8c0e2b4d6f8a0c2e4b6d8f0a",
  "summary": "Fixes the checkout timeout. No migrations. Risk: the new retry could slow the payment page." } } }
```

The call returns `WAITING` with a `runId`. After you decide, `actuate_get_run` returns:

```json
{ "status": "REJECTED", "commit": "3f2a9c1e...", "requestId": "run_019a...", "note": "Not on a Friday" }
```

`DISPATCHED` means that GitHub accepted the request to start the workflow, not that the deploy finished.

A commit is asked about once. While a request is open, another call for the same commit gets `PENDING` with the first one's `requestId`. A rejected commit stays rejected, and a dispatched one is never dispatched again; to run it a second time, use GitHub. After `EXPIRED`, `STALE`, `DRY_RUN` or a refusal from GitHub, the agent may ask again.

Errors: `NOT_CONFIGURED` (no token, and `dryRun` is off) and `GITHUB_REFUSED` (GitHub answered with an error and started nothing). If the connection drops while the workflow is being started, the run fails without a second try, because the deploy may have started: check the Actions tab.

## What it waits for

| Wait | Resolved by | Timeout |
| --- | --- | --- |
| `deploy-ok` | You, through the signed link or the dashboard's approval queue. A note goes back to the agent. | `approvalTimeout` → EXPIRED |

GitHub starts a workflow on a branch, not on a commit, so the actuator checks that the branch is still at the commit you approved just before it starts the workflow. A push in the moment between the two would still be deployed; have the workflow check `github.sha` if that matters to you.

## Data

Table `deploys`: `id`, `commit_sha`, `summary`, `status` (`PENDING`, `DISPATCHED`, `DRY_RUN`, `REJECTED`, `EXPIRED`, `STALE`, `FAILED`), `decided_by`, `note`, `requested_at`, `finished_at`.
