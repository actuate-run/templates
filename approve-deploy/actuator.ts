import { ToolError, defineActuator, secret, z, type HttpProvider } from "@actuate/sdk";

export const ConfigSchema = z.object({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/).default("your-org/your-repo").describe("GitHub repository, as owner/name"),
  branch: z.string().min(1).default("main").describe("The only branch that can be deployed"),
  workflow: z.string().min(1).default("deploy.yml").describe("File name of the workflow to run; it needs a workflow_dispatch trigger"),
  githubToken: secret(z.string()).optional().describe("Fine-grained token for this repository: Actions read and write, Contents read"),
  dryRun: z.boolean().default(true).describe("Ask for approval but deploy nothing. Turn it off once githubToken is set"),
  approver: z.string().min(1).default("owner").describe('Who approves: "owner" (your account\'s email), or a chat ID or email for a messaging provider'),
  approvalTimeout: z.enum(["1 hour", "4 hours", "24 hours"]).default("4 hours"),
});

const WAIT_MS = { "1 hour": 3_600_000, "4 hours": 14_400_000, "24 hours": 86_400_000 };

export const InputSchema = z.object({
  commit: z.string().regex(/^[0-9a-f]{40}$/).describe("Full 40-character SHA of the commit to deploy. It must be the newest commit on the deploy branch"),
  summary: z.string().min(10).max(1500).describe("What changes for users, and what could go wrong. The approver decides from this"),
});

export const OutputSchema = z.object({
  status: z.enum(["DISPATCHED", "DRY_RUN", "REJECTED", "EXPIRED", "STALE", "PENDING"]),
  commit: z.string(),
  requestId: z.string().describe("The run that asked. When PENDING, follow this one with actuate_get_run"),
  note: z.string().optional().describe("What the approver wrote"),
});

/** A GitHub API request about the configured repository. Call it inside a step. */
function github(http: HttpProvider, config: z.output<typeof ConfigSchema>, path: string, init: RequestInit = {}) {
  const headers = { authorization: `Bearer ${config.githubToken}`, accept: "application/vnd.github+json", "user-agent": "actuate-approve-deploy" };
  return http.fetch(`https://api.github.com/repos/${config.repo}${path}`, { ...init, headers });
}

export default defineActuator({
  name: "deploy_to_production",
  description:
    "Ask a person to approve deploying a commit to production, then start the deploy. Returns WAITING until they decide, " +
    "then DISPATCHED (the deploy workflow was started, not finished), REJECTED (read the note, fix it, and ask again with a " +
    "new commit), EXPIRED (nobody answered), STALE (the branch moved after you asked: ask again with its newest commit) or " +
    "DRY_RUN (approved, but deploys are switched off). A commit is deployed at most once and stays rejected once rejected: asking " +
    "again returns that answer, or PENDING while an earlier request for it is still open.",
  config: ConfigSchema,
  input: InputSchema,
  output: OutputSchema,
  capabilities: ["http"],
  optionalCapabilities: ["messaging"], // only for an approver other than "owner"
  http: { allow: ["api.github.com"] },
  hints: { destructive: true, openWorld: true },
  async run(ctx, input, config): Promise<z.output<typeof OutputSchema>> {
    const { commit } = input;
    await ctx.db.migrate([
      `CREATE TABLE deploys (id TEXT PRIMARY KEY, commit_sha TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL,
         decided_by TEXT, note TEXT, requested_at INTEGER NOT NULL, finished_at INTEGER)`,
    ]);
    // Before anyone is asked: an approval that can't lead to a deploy wastes the approver's time.
    if (!config.dryRun && !config.githubToken) throw new ToolError("NOT_CONFIGURED", "githubToken is not set. The owner sets it in this actuator's config.");

    // Only database work in this step, so two requests for one commit can't both pass the check.
    const earlier = await ctx.step.do("save-request", async ({ now }) => {
      const open = now - WAIT_MS[config.approvalTimeout]; // an older PENDING belongs to a run that failed or was cancelled
      const found = await ctx.db.first<{ id: string; status: "PENDING" | "REJECTED" | "DISPATCHED"; note: string | null }>(
        `SELECT id, status, note FROM deploys WHERE commit_sha = ? AND (status IN ('REJECTED', 'DISPATCHED') OR (status = 'PENDING' AND requested_at > ?))`,
        [commit, open],
      );
      if (!found) await ctx.db.sql`INSERT INTO deploys (id, commit_sha, summary, status, requested_at) VALUES (${ctx.runId}, ${commit}, ${input.summary}, 'PENDING', ${now})`;
      return found;
    });
    if (earlier) return { status: earlier.status, commit, requestId: earlier.id, ...(earlier.note ? { note: earlier.note } : {}) };

    const decision = await ctx.step.waitForApproval("deploy-ok", {
      message: `Deploy ${config.repo}@${commit.slice(0, 7)} (${config.branch}) to production?\n\n${input.summary}\n\nhttps://github.com/${config.repo}/commit/${commit}`,
      notify: config.approver,
      timeout: config.approvalTimeout,
    });
    const finish = async (status: z.output<typeof OutputSchema>["status"]) => {
      await ctx.step.do("save-outcome", ({ now }) => ctx.db.sql`UPDATE deploys SET status = ${status}, decided_by = ${decision?.by ?? null},
        note = ${decision?.note ?? null}, finished_at = ${now} WHERE id = ${ctx.runId}`);
      return { status, commit, requestId: ctx.runId, ...(decision?.note ? { note: decision.note } : {}) };
    };
    if (decision === null) return finish("EXPIRED");
    if (!decision.approved) return finish("REJECTED");
    if (config.dryRun) return finish("DRY_RUN");

    // GitHub runs a workflow on a branch, not on a commit, so the branch must still be at what was approved.
    const head = await ctx.step.do("read-branch", { retries: 3 }, async () => {
      const res = await github(ctx.http, config, `/commits/${encodeURIComponent(config.branch)}`);
      if (!res.ok) throw new Error(`GitHub answered ${res.status} reading ${config.branch}`);
      return ((await res.json()) as { sha: string }).sha;
    });
    if (head !== commit) return finish("STALE");

    // Recorded first, and never retried: GitHub takes no idempotency key here, so a request that got lost may have started
    // the deploy. Only a clear refusal opens the commit up again.
    const result = await finish("DISPATCHED");
    await ctx.step.do("start-workflow", async () => {
      const res = await github(ctx.http, config, `/actions/workflows/${encodeURIComponent(config.workflow)}/dispatches`, { method: "POST", body: JSON.stringify({ ref: config.branch }) });
      if (res.ok) return;
      await ctx.db.sql`UPDATE deploys SET status = 'FAILED' WHERE id = ${ctx.runId}`;
      throw new ToolError("GITHUB_REFUSED", `GitHub answered ${res.status} and started nothing.`, { details: { status: res.status } });
    });
    return result;
  },
});
