import { eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import type * as schema from "../../db/schema";
import { jobs } from "../../db/schema";
import { loadConfig, type FactoryLimits } from "../config";
import type { Stage } from "../events";
import { attemptBranch } from "../factory";
import { GITHUB_API, GitHubError, githubRequest, installationTokens } from "../github/app";
import type { SourceOverrides } from "../ticket-overrides";
import type { IntentDraft } from "../webhooks";
import { jobId, type SourceStateDraftOf } from "./shapes";
import type { Job as AnyJob, FileDraft, FiledJob, LabelGroupSpec, Reply, ResumePlan, SourceAdapter } from "./types";
import { SourceGoneError } from "./types";

// A GitHub source: the tickets are issues in one hub repo, and the label named by `factory.label`
// (default "factory") on an open issue starts a job. The ticket picks a target repo, a harness and a
// place with prefixed labels (`repo:`, `harness:`, `runs-on:`). The stage shows as one label.
//
// GitHub lets no client choose a comment's id, so a comment the factory posts carries a hidden
// marker. The marker is what tells the factory's comments from a person's reply, and what makes a
// replayed write post once. The App posts as itself, and the owner's panel answer is posted without
// the marker, so it reads as a reply.

type Job = AnyJob<"github">;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export const STAGE_LABELS = { building: "building", review: "in-review", waiting: "waiting-on-owner" } as const;
const STAGE_LABEL_LIST: readonly string[] = Object.values(STAGE_LABELS);
export const FAILED_LABEL = "factory-failed";
export const OVERRIDE_PREFIXES = { harness: "harness:", runsOn: "runs-on:", repository: "repo:" } as const;

const MARKER = /<!-- marshal-factory:([^\s>]+) -->/;
const marked = (key: string, body: string) => `<!-- marshal-factory:${key} -->\n${body}`;
const PANEL_MARKER = (requestId: string) => `<!-- marshal-factory-panel:${requestId} -->`;

export const externalIdOf = (repo: string, number: number) => `${repo}#${number}`;
export function parseExternalId(externalId: string) {
  const at = externalId.lastIndexOf("#");
  const number = Number(externalId.slice(at + 1));
  if (at < 1 || !Number.isInteger(number) || number < 1) throw new Error(`not a GitHub issue id: ${externalId}`);
  return { repo: externalId.slice(0, at), number };
}

/** A branch-safe key, such as `factory-hub-12`, from the hub repo's name and the issue number. */
export const issueKey = (repo: string, number: number) => `${repo.split("/")[1]!.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}-${number}`;

const labelSchema = z.union([z.string(), z.object({ name: z.string() })]).transform((l) => (typeof l === "string" ? l : l.name));
const issueSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  html_url: z.string(),
  body: z.string().nullable().optional(),
  state: z.string(),
  state_reason: z.string().nullable().optional(),
  labels: z.array(labelSchema).default([]),
  pull_request: z.unknown().optional(),
});
type Issue = z.infer<typeof issueSchema>;
const commentSchema = z.object({ id: z.number().int(), body: z.string().nullable().optional(), created_at: z.string() });
type Comment = z.infer<typeof commentSchema>;

const hasLabel = (labels: readonly string[], name: string) => labels.some((l) => same(l, name));
const stageOf = (labels: readonly string[]) => STAGE_LABEL_LIST.find((s) => hasLabel(labels, s)) ?? null;

/** The labels the ticket asks for in one override field, without their prefix. */
const withPrefix = (labels: readonly string[], prefix: string) => labels.filter((l) => l.toLowerCase().startsWith(prefix)).map((l) => l.slice(prefix.length).trim()).filter(Boolean);

export function githubOverrides(state: SourceStateDraftOf<"github">): SourceOverrides {
  return {
    harness: withPrefix(state.labels, OVERRIDE_PREFIXES.harness),
    runsOn: withPrefix(state.labels, OVERRIDE_PREFIXES.runsOn),
    repository: withPrefix(state.labels, OVERRIDE_PREFIXES.repository),
  };
}

// ---- webhook intents ---------------------------------------------------------------------

const eventIssue = z.object({
  number: z.number().int(),
  state: z.string(),
  state_reason: z.string().nullable().optional(),
  labels: z.array(labelSchema).default([]),
  pull_request: z.unknown().optional(),
});
const issuePayload = z.object({
  action: z.string(),
  issue: eventIssue,
  label: z.object({ name: z.string() }).optional(),
  repository: z.object({ full_name: z.string() }),
  comment: z.object({ id: z.number().int(), body: z.string().nullable().optional() }).optional(),
});

/**
 * What an `issues` or `issue_comment` delivery on the hub repo means. Deliveries about other repos,
 * pull requests and the factory's own comments mean nothing here. A close as completed is the
 * factory's own merge write-back, so only a close as not planned stops a job.
 */
export function githubIssueIntent(event: string, body: unknown, env: Readonly<Record<string, string | undefined>>): IntentDraft | null {
  if (event !== "issues" && event !== "issue_comment") return null;
  const hub = env.FACTORY_HUB_REPO;
  if (!hub) return null;
  const payload = issuePayload.parse(body);
  if (!same(payload.repository.full_name, hub) || payload.issue.pull_request) return null;
  const label = env.FACTORY_LABEL ?? "factory";
  const base = { jobId: jobId("github", externalIdOf(payload.repository.full_name, payload.issue.number)) };

  if (event === "issue_comment") {
    if (payload.action !== "created" || !payload.comment) return null;
    return MARKER.test(payload.comment.body ?? "") ? null : { kind: "answer", ...base };
  }
  if (payload.action === "deleted") return { kind: "stop", ...base, detail: "the issue was deleted in GitHub" };
  if (payload.action === "closed") {
    return payload.issue.state_reason === "not_planned" ? { kind: "stop", ...base, detail: "the issue was closed as not planned in GitHub" } : null;
  }
  if (payload.action === "unlabeled" && payload.label && same(payload.label.name, label)) {
    return { kind: "stop", ...base, detail: `the ${label} label was removed in GitHub` };
  }
  const claimable = payload.issue.state === "open" && hasLabel(payload.issue.labels, label) && !stageOf(payload.issue.labels) && !hasLabel(payload.issue.labels, FAILED_LABEL);
  if ((payload.action === "labeled" || payload.action === "opened" || payload.action === "reopened") && claimable) return { kind: "claim", ...base };
  return null;
}

// ---- GitHub API --------------------------------------------------------------------------

export type GithubDeps = {
  hub: string;
  limits: FactoryLimits;
  db: NodePgDatabase<typeof schema>;
  /** One authenticated call on the hub repo; `allow` lists statuses to return instead of throwing. */
  call(method: string, path: string, options?: { body?: unknown; allow?: number[] }): Promise<{ status: number; json: unknown }>;
};

async function runtimeDeps(): Promise<GithubDeps> {
  const { factory } = loadConfig();
  if (!factory.hubRepo) throw new Error("factory.hubRepo is not set in the factory config");
  const { db } = await import("../../db/client");
  return { hub: factory.hubRepo, limits: factory, db, call: hubCaller(factory.hubRepo) };
}

export const hubCaller = (hub: string, api = GITHUB_API): GithubDeps["call"] => async (method, path, options) =>
  githubRequest(api, await installationTokens.get(hub as `${string}/${string}`), method, `/repos/${hub}${path}`, options);

async function pages<T>(d: GithubDeps, path: string, item: z.ZodType<T>, max = 5): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; page <= max; page++) {
    const { json } = await d.call("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    const batch = z.array(item).parse(json);
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

async function getIssue(d: GithubDeps, number: number): Promise<Issue | undefined> {
  const { status, json } = await d.call("GET", `/issues/${number}`, { allow: [404, 410] });
  return status === 404 || status === 410 ? undefined : issueSchema.parse(json);
}

const comments = (d: GithubDeps, number: number) => pages(d, `/issues/${number}/comments`, commentSchema, 10);

async function addLabels(d: GithubDeps, number: number, names: string[]) {
  if (names.length > 0) await d.call("POST", `/issues/${number}/labels`, { body: { labels: names } });
}
async function removeLabels(d: GithubDeps, number: number, names: string[]) {
  for (const name of names) await d.call("DELETE", `/issues/${number}/labels/${encodeURIComponent(name)}`, { allow: [404] });
}

/** Moves the issue to one stage label, leaving every other label as it is. */
async function setStage(d: GithubDeps, number: number, stage: string | null, alsoRemove: string[] = []) {
  const issue = await getIssue(d, number);
  if (!issue) throw new SourceGoneError(`issue ${number} is gone`);
  const drop = [...STAGE_LABEL_LIST.filter((s) => s !== stage && hasLabel(issue.labels, s)), ...alsoRemove.filter((l) => hasLabel(issue.labels, l))];
  await removeLabels(d, number, drop);
  if (stage && !hasLabel(issue.labels, stage)) await addLabels(d, number, [stage]);
}

/** Posts a comment once per key; a replay finds the marker and posts nothing. */
async function postKeyed(d: GithubDeps, number: number, key: string, body: string) {
  const existing = await comments(d, number);
  if (existing.some((c) => MARKER.exec(c.body ?? "")?.[1] === key)) return;
  await d.call("POST", `/issues/${number}/comments`, { body: { body: marked(key, body) } });
}

async function recordState({ db }: GithubDeps, job: Job, state: string | null) {
  await db
    .update(jobs)
    .set({ source_state: sql`jsonb_set(${jobs.source_state}, '{state}', ${state === null ? sql`'null'::jsonb` : sql`to_jsonb(${state}::text)`})`, updated_at: new Date() })
    .where(eq(jobs.id, job.id));
}

// ---- write-back --------------------------------------------------------------------------

type WriteBack = { stage?: string | null; failed?: boolean; close?: boolean; comment?: (job: Job) => string };

const writeBackTable = (factoryLabel: string): Partial<Record<Stage, WriteBack>> => ({
  pr: {
    stage: STAGE_LABELS.review,
    comment: (j) =>
      [
        `marshal-factory has a pull request ready for review: ${j.pr_url}`,
        j.stage_summary ?? "",
        j.merge_assessment?.assumptions.length ? `**Assumptions I made**\n\n${j.merge_assessment.assumptions.map((a) => `- ${a}`).join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
  },
  waiting: {
    stage: STAGE_LABELS.waiting,
    comment: (j) => `marshal-factory stopped and needs an answer before it can continue:\n\n${j.question ?? j.stage_summary}`,
  },
  // The factory label comes off so the runner does not pick the issue up again in a loop.
  // Adding the label again retries it as a new attempt.
  failed: {
    stage: null,
    failed: true,
    comment: (j) => `marshal-factory gave up on this issue (attempt ${j.attempt}): ${j.stage_summary}\n\nAdd the \`${factoryLabel}\` label again to retry.`,
  },
  merged: { stage: null, close: true },
});

// ---- resume ------------------------------------------------------------------------------

const stageKey = (eventId: string) => `stage:${eventId}`;

type WaitingJob = Pick<Job, "stage_event_id" | "question" | "delivered_reply_ids">;

/**
 * What a waiting issue needs from what GitHub shows. Replies are the comments after the question
 * that carry no factory marker and that no earlier resume delivered.
 */
export function planGithubResume(job: WaitingJob, issue: { state: string }, all: readonly Comment[]): ResumePlan {
  if (issue.state === "closed") return { kind: "close", state: "closed" };
  if (!job.stage_event_id) return { kind: "wait" };
  const asked = all.find((c) => MARKER.exec(c.body ?? "")?.[1] === stageKey(job.stage_event_id!));
  if (!asked) return { kind: "wait" };
  const delivered = new Set(job.delivered_reply_ids);
  const replies: Reply[] = all
    .filter((c) => c.created_at > asked.created_at && !MARKER.test(c.body ?? "") && !delivered.has(String(c.id)))
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .map((c) => ({ id: String(c.id), body: c.body ?? "", createdAt: c.created_at }));
  if (replies.length === 0) return { kind: "wait" };
  return {
    kind: "resume",
    question: job.question ?? (asked.body ?? "").replace(MARKER, "").trim(),
    replies,
    answer: replies.map((r) => r.body.trim()).join("\n\n"),
  };
}

// ---- the adapter -------------------------------------------------------------------------

const ANNOUNCED = STAGE_LABELS.building;

export function createGithubAdapter(load: () => GithubDeps | Promise<GithubDeps>): SourceAdapter<"github"> {
  let loaded: GithubDeps | undefined;
  const deps = async () => (loaded ??= await load());

  const stopReason = (issue: Issue | undefined, label: string) => {
    if (!issue) return "the issue was deleted in GitHub";
    if (issue.state === "closed") return "the issue was closed in GitHub";
    if (!hasLabel(issue.labels, label)) return `the ${label} label was removed in GitHub`;
    return undefined;
  };

  return {
    source: "github",

    async ready() {
      const d = await deps();
      const issues = await pages(d, `/issues?state=open&labels=${encodeURIComponent(d.limits.label)}`, issueSchema);
      return issues
        .filter((i) => !i.pull_request && !stageOf(i.labels) && !hasLabel(i.labels, FAILED_LABEL))
        .map((i) => ({
          externalId: externalIdOf(d.hub, i.number),
          key: issueKey(d.hub, i.number),
          title: i.title,
          url: i.html_url,
          description: i.body ?? null,
          writeback: { kind: "github" as const, repo: d.hub, number: i.number },
          sourceState: { state: null, labels: i.labels },
        }));
    },

    async announceClaim(job) {
      if (job.source_state.state === ANNOUNCED) return;
      const d = await deps();
      const { number } = job.writeback;
      await setStage(d, number, ANNOUNCED, [FAILED_LABEL]);
      await postKeyed(
        d,
        number,
        job.attempt > 1 ? `claim:${job.attempt}` : "claim",
        job.attempt > 1 ? `Picked up by marshal-factory again (attempt ${job.attempt}, branch ${attemptBranch(job.key, job.attempt)}).` : "Picked up by marshal-factory.",
      );
      await recordState(d, job, ANNOUNCED);
    },

    async writeBack(job, transition) {
      try {
        const d = await deps();
        const action = writeBackTable(d.limits.label)[transition.stage];
        if (!action) return false;
        const { number } = job.writeback;
        if (action.failed) await removeLabels(d, number, [d.limits.label]);
        if (action.stage !== undefined) await setStage(d, number, action.stage, action.failed ? [] : []);
        if (action.failed) await addLabels(d, number, [FAILED_LABEL]);
        if (action.comment) await postKeyed(d, number, stageKey(transition.eventId), action.comment(job));
        if (action.close) await d.call("PATCH", `/issues/${number}`, { body: { state: "closed", state_reason: "completed" } });
        if (action.stage !== undefined) await recordState(d, job, action.stage);
        return true;
      } catch (error) {
        if (error instanceof GitHubError && (error.status === 404 || error.status === 410)) throw new SourceGoneError(error.message);
        throw error;
      }
    },

    async replies(job) {
      const d = await deps();
      const { number } = job.writeback;
      const issue = await getIssue(d, number);
      if (!issue) return { kind: "close", state: "deleted" };
      return planGithubResume(job, issue, await comments(d, number));
    },

    async acknowledgeReplies(job, replyIds) {
      const d = await deps();
      await postKeyed(d, job.writeback.number, `resume:${replyIds.join(",")}`, "Answer received, resuming.");
      await setStage(d, job.writeback.number, STAGE_LABELS.building);
      await recordState(d, job, STAGE_LABELS.building);
    },

    async stopWanted(open) {
      const d = await deps();
      const wanted = [];
      for (const job of open) {
        const reason = stopReason(await getIssue(d, job.writeback.number), d.limits.label);
        if (reason) wanted.push({ job, reason });
      }
      return wanted;
    },

    async confirmStop(externalId, detail) {
      const d = await deps();
      const issue = await getIssue(d, parseExternalId(externalId).number);
      if (!issue) return { stop: true, reopen: false };
      if (issue.state === "open" && hasLabel(issue.labels, d.limits.label)) return { stop: false };
      void detail;
      return { stop: true, reopen: issue.state === "open" };
    },

    async note(job, key, body) {
      await postKeyed(await deps(), job.writeback.number, `note:${key}`, body);
    },

    async labels(job) {
      const issue = await getIssue(await deps(), job.writeback.number);
      return issue?.labels ?? [];
    },

    async reopen(job) {
      await setStage(await deps(), job.writeback.number, null);
    },

    async requeue(job) {
      const d = await deps();
      await setStage(d, job.writeback.number, null, [FAILED_LABEL]);
      await addLabels(d, job.writeback.number, [d.limits.label]);
    },

    async syncLabelGroups(groups) {
      const d = await deps();
      return syncLabels(d, groups);
    },

    overrides: githubOverrides,

    describe: (job) => `GitHub issue ${job.key}`,
  };
}

const COLORS = { stage: "1d76db", override: "c5def5", state: "d93f0b" };

/** Creates the labels the hub repo is missing: the stages, the failed label and one per override value. It never edits or deletes one. */
async function syncLabels(d: GithubDeps, groups: readonly LabelGroupSpec[]) {
  const wanted = [
    ...STAGE_LABEL_LIST.map((name) => ({ name, color: COLORS.stage })),
    { name: FAILED_LABEL, color: COLORS.state },
    { name: d.limits.label, color: COLORS.stage },
    ...groups.flatMap(({ group, children }) => {
      const prefix = group.toLowerCase() === "runs on" ? OVERRIDE_PREFIXES.runsOn : group.toLowerCase() === "repository" ? OVERRIDE_PREFIXES.repository : `${group.toLowerCase()}:`;
      return children.map((child) => ({ name: `${prefix}${child}`, color: COLORS.override }));
    }),
  ];
  const created: string[] = [];
  const problems: string[] = [];
  for (const { name, color } of wanted) {
    const { status } = await d.call("POST", "/labels", { body: { name, color }, allow: [422] });
    if (status === 201) created.push(name);
    else if (status !== 422) problems.push(`could not create the label "${name}" (status ${status})`);
  }
  return { team: d.hub, created, problems };
}

/**
 * Files a job as an open issue with the factory label. A request id travels in the body as a
 * marker, so a double submit finds the first issue among the recent ones.
 */
export function githubFiler(d: Pick<GithubDeps, "hub" | "call">, label: string) {
  return async (draft: FileDraft): Promise<FiledJob> => {
    const marker = `<!-- marshal-factory-request:${draft.requestId} -->`;
    const recent = z.array(issueSchema).parse((await d.call("GET", "/issues?state=all&per_page=50&sort=created&direction=desc")).json);
    const earlier = recent.find((i) => !i.pull_request && (i.body ?? "").includes(marker));
    if (earlier) return { key: issueKey(d.hub, earlier.number), url: earlier.html_url };
    const labels = [
      label,
      ...(draft.tags ?? []),
      ...(draft.labels ?? []).map((l) => {
        const group = l.group.toLowerCase();
        const prefix = group === "runs on" ? OVERRIDE_PREFIXES.runsOn : group === "repository" ? OVERRIDE_PREFIXES.repository : `${group}:`;
        return `${prefix}${l.name}`;
      }),
    ];
    const { json } = await d.call("POST", "/issues", { body: { title: draft.title, body: `${draft.description}\n\n${marker}`, labels } });
    const issue = issueSchema.parse(json);
    return { key: issueKey(d.hub, issue.number), url: issue.html_url };
  };
}

// The panel runs on Vercel, which has no config file, so it reads the hub repo from the env.
const hubFromEnv = () => {
  const hub = process.env.FACTORY_HUB_REPO;
  if (!hub) throw new Error("FACTORY_HUB_REPO is not set, so the panel cannot reach the GitHub hub repo");
  return hub;
};
const fileFromEnv = (draft: FileDraft) => {
  const hub = hubFromEnv();
  return githubFiler({ hub, call: hubCaller(hub) }, process.env.FACTORY_LABEL ?? "factory")(draft);
};
const syncFromEnv = async (groups: readonly LabelGroupSpec[]) => {
  const hub = hubFromEnv();
  return syncLabels({ hub, limits: { label: process.env.FACTORY_LABEL ?? "factory" } as FactoryLimits, db: undefined as never, call: hubCaller(hub) }, groups);
};

/**
 * Posts the owner's answer from the panel as a comment on the waiting issue. It carries no factory
 * marker, so the runner reads it as a reply like one typed in GitHub; a panel marker keyed by the
 * request makes a retry find the comment already posted.
 */
export async function postPanelReply(d: Pick<GithubDeps, "call">, number: number, requestId: string, body: string) {
  const marker = PANEL_MARKER(requestId);
  const existing = await pages({ call: d.call } as GithubDeps, `/issues/${number}/comments`, commentSchema, 10);
  if (existing.some((c) => (c.body ?? "").includes(marker))) return;
  await d.call("POST", `/issues/${number}/comments`, { body: { body: `${body}\n\n${marker}` } });
}

const replyFromEnv = (job: Job, requestId: string, body: string) => postPanelReply({ call: hubCaller(hubFromEnv()) }, job.writeback.number, requestId, body);

const githubConfigured = () => {
  try {
    return Boolean(loadConfig().factory.hubRepo);
  } catch {
    return false;
  }
};

export const github: SourceAdapter<"github"> = {
  ...createGithubAdapter(runtimeDeps),
  enabled: githubConfigured,
  file: fileFromEnv,
  reply: replyFromEnv,
  panelSyncLabelGroups: syncFromEnv,
};
