import { describe, expect, test } from "bun:test";
import { createGithubAdapter, githubIssueIntent, githubOverrides, issueKey, parseExternalId, planGithubResume, type GithubDeps } from "./github";

const HUB = "me/factory-hub";
const env = { FACTORY_HUB_REPO: HUB, FACTORY_LABEL: "factory" };

type FakeIssue = { number: number; title: string; html_url: string; body: string | null; state: string; state_reason?: string | null; labels: string[]; pull_request?: unknown };
type FakeComment = { id: number; body: string; created_at: string };

/** A small in-memory GitHub: issues, labels and comments for the hub repo. */
function fakeHub(issues: FakeIssue[]) {
  const comments = new Map<number, FakeComment[]>();
  let nextId = 1;
  const posted: string[] = [];
  const call: GithubDeps["call"] = async (method, path, options) => {
    const body = options?.body as Record<string, unknown> | undefined;
    const [route, query = ""] = path.split("?");
    const params = new URLSearchParams(query);
    if (method === "GET" && route === "/issues") {
      const label = params.get("labels");
      const list = issues.filter((i) => i.state === (params.get("state") ?? "open") && (!label || i.labels.includes(label)));
      return { status: 200, json: params.get("page") === "1" || !params.get("page") ? list : [] };
    }
    const m = /^\/issues\/(\d+)(\/comments|\/labels(?:\/(.+))?)?$/.exec(route!);
    if (!m) throw new Error(`unhandled ${method} ${path}`);
    const issue = issues.find((i) => i.number === Number(m[1]));
    if (!issue) return { status: 404, json: {} };
    if (!m[2]) {
      if (method === "PATCH") Object.assign(issue, { state: body!.state, state_reason: body!.state_reason });
      return { status: 200, json: issue };
    }
    if (m[2] === "/comments") {
      const list = comments.get(issue.number) ?? [];
      if (method === "POST") {
        const c = { id: nextId++, body: String(body!.body), created_at: new Date(2026, 10, 30, 12, 0, nextId).toISOString() };
        comments.set(issue.number, [...list, c]);
        posted.push(c.body);
        return { status: 201, json: c };
      }
      return { status: 200, json: params.get("page") === "1" || !params.get("page") ? list : [] };
    }
    if (method === "POST") issue.labels.push(...(body!.labels as string[]).filter((l) => !issue.labels.includes(l)));
    if (method === "DELETE") issue.labels = issue.labels.filter((l) => l !== decodeURIComponent(m[3]!));
    return { status: 200, json: issue.labels };
  };
  return { call, comments, posted };
}

const issue = (number: number, labels: string[], extra: Partial<FakeIssue> = {}): FakeIssue => ({ number, title: `T${number}`, html_url: `https://github.com/${HUB}/issues/${number}`, body: "do it", state: "open", labels, ...extra });

const stubDb = () => {
  const writes: unknown[] = [];
  const db = { update: () => ({ set: (v: unknown) => ({ where: async () => void writes.push(v) }) }) };
  return { db: db as never, writes };
};

const adapterFor = (issues: FakeIssue[]) => {
  const hub = fakeHub(issues);
  const { db } = stubDb();
  const adapter = createGithubAdapter(() => ({ hub: HUB, limits: { label: "factory" } as never, db, call: hub.call }));
  return { adapter, ...hub, issues };
};

const job = (number: number, extra: Record<string, unknown> = {}) =>
  ({ id: `github:${HUB}#${number}`, key: issueKey(HUB, number), attempt: 1, writeback: { kind: "github", repo: HUB, number }, source_state: { state: null, labels: [] }, external_id: `${HUB}#${number}`, stage_event_id: null, question: null, delivered_reply_ids: [], ...extra }) as never;

describe("ids", () => {
  test("an external id round-trips and a key is branch-safe", () => {
    expect(parseExternalId("me/factory-hub#12")).toEqual({ repo: "me/factory-hub", number: 12 });
    expect(issueKey("me/Factory_Hub", 7)).toBe("factory-hub-7");
    expect(() => parseExternalId("nope")).toThrow();
  });
});

describe("overrides", () => {
  test("prefixed labels name the harness, place and repository", () => {
    expect(githubOverrides({ state: null, labels: ["factory", "harness:Claude Code", "runs-on:Local", "repo:my-app", "bug"] })).toEqual({ harness: ["Claude Code"], runsOn: ["Local"], repository: ["my-app"] });
  });
});

describe("webhook intents", () => {
  const body = (over: Record<string, unknown>) => ({ action: "labeled", issue: { number: 5, state: "open", labels: [{ name: "factory" }] }, label: { name: "factory" }, repository: { full_name: HUB }, ...over });
  test("the factory label on an open issue claims it", () => {
    expect(githubIssueIntent("issues", body({}), env)).toEqual({ kind: "claim", jobId: `github:${HUB}#5` });
  });
  test("an issue already in a stage or failed is not claimed again", () => {
    expect(githubIssueIntent("issues", body({ issue: { number: 5, state: "open", labels: [{ name: "factory" }, { name: "building" }] } }), env)).toBeNull();
    expect(githubIssueIntent("issues", body({ issue: { number: 5, state: "open", labels: [{ name: "factory" }, { name: "factory-failed" }] } }), env)).toBeNull();
  });
  test("removing the label, deleting, or closing as not planned stops; closing as completed does not", () => {
    expect(githubIssueIntent("issues", body({ action: "unlabeled", issue: { number: 5, state: "open", labels: [] } }), env)?.kind).toBe("stop");
    expect(githubIssueIntent("issues", body({ action: "deleted" }), env)?.kind).toBe("stop");
    expect(githubIssueIntent("issues", body({ action: "closed", issue: { number: 5, state: "closed", state_reason: "not_planned", labels: [] } }), env)?.kind).toBe("stop");
    expect(githubIssueIntent("issues", body({ action: "closed", issue: { number: 5, state: "closed", state_reason: "completed", labels: [] } }), env)).toBeNull();
  });
  test("a person's comment is an answer; the factory's own comment and other repos are not", () => {
    const comment = (text: string) => body({ action: "created", comment: { id: 1, body: text } });
    expect(githubIssueIntent("issue_comment", comment("use option A"), env)?.kind).toBe("answer");
    expect(githubIssueIntent("issue_comment", comment("<!-- marshal-factory:claim -->\nPicked up"), env)).toBeNull();
    expect(githubIssueIntent("issues", body({ repository: { full_name: "me/other" } }), env)).toBeNull();
    expect(githubIssueIntent("issues", body({ issue: { number: 5, state: "open", labels: [{ name: "factory" }], pull_request: {} } }), env)).toBeNull();
  });
  test("with no hub repo set, nothing is an intent", () => {
    expect(githubIssueIntent("issues", body({}), {})).toBeNull();
  });
});

describe("ready", () => {
  test("lists open labelled issues that are not pull requests, in a stage, or failed", async () => {
    const { adapter } = adapterFor([issue(1, ["factory"]), issue(2, ["factory", "building"]), issue(3, ["factory", "factory-failed"]), issue(4, ["factory"], { pull_request: {} }), issue(5, ["bug"]), issue(6, ["factory", "repo:my-app"])]);
    const drafts = await adapter.ready();
    expect(drafts.map((d) => d.key)).toEqual(["factory-hub-1", "factory-hub-6"]);
    expect(drafts[1]!.sourceState.labels).toContain("repo:my-app");
    expect(drafts[0]!.externalId).toBe(`${HUB}#1`);
  });
});

describe("claim and write-back", () => {
  test("announcing a claim labels the issue once and a replay posts nothing", async () => {
    const t = adapterFor([issue(1, ["factory"])]);
    await t.adapter.announceClaim(job(1));
    await t.adapter.announceClaim(job(1));
    expect(t.issues[0]!.labels).toContain("building");
    expect(t.posted).toHaveLength(1);
    expect(t.posted[0]).toContain("<!-- marshal-factory:claim -->");
  });

  test("a failure drops the factory label, adds the failed label and says how to retry", async () => {
    const t = adapterFor([issue(1, ["factory", "building"])]);
    expect(await t.adapter.writeBack(job(1, { attempt: 2, stage_summary: "tests kept failing" }), { stage: "failed", eventId: "ev1" })).toBe(true);
    expect(t.issues[0]!.labels).toEqual(["factory-failed"]);
    expect(t.posted[0]).toContain("gave up");
    expect(t.posted[0]).toContain("`factory` label");
    expect(await t.adapter.writeBack(job(1), { stage: "implementing", eventId: "ev2" })).toBe(false);
  });

  test("a merge clears the stage and closes the issue as completed", async () => {
    const t = adapterFor([issue(1, ["factory", "in-review"])]);
    await t.adapter.writeBack(job(1), { stage: "merged", eventId: "ev3" });
    expect(t.issues[0]).toMatchObject({ state: "closed", state_reason: "completed", labels: ["factory"] });
  });

  test("a deleted issue is reported as gone", async () => {
    const t = adapterFor([]);
    await expect(t.adapter.writeBack(job(9), { stage: "pr", eventId: "ev4" })).rejects.toThrow("gone");
  });
});

describe("resume", () => {
  const ask = (id: number, at: string, text: string) => ({ id, created_at: at, body: text });
  const waiting = { stage_event_id: "ev9", question: "Which scope?", delivered_reply_ids: [] as string[] };
  const question = ask(1, "2026-11-30T10:00:00Z", "<!-- marshal-factory:stage:ev9 -->\nneeds an answer");

  test("waits until a person replies, ignoring the factory's own comments", () => {
    const own = ask(2, "2026-11-30T10:05:00Z", "<!-- marshal-factory:note:x -->\nfyi");
    expect(planGithubResume(waiting, { state: "open" }, [question, own])).toEqual({ kind: "wait" });
  });
  test("resumes with the replies after the question, once each", () => {
    const reply = ask(3, "2026-11-30T10:10:00Z", "Go with A");
    const plan = planGithubResume(waiting, { state: "open" }, [question, reply]);
    expect(plan).toMatchObject({ kind: "resume", question: "Which scope?", answer: "Go with A" });
    expect(planGithubResume({ ...waiting, delivered_reply_ids: ["3"] }, { state: "open" }, [question, reply])).toEqual({ kind: "wait" });
  });
  test("a closed issue closes the wait", () => {
    expect(planGithubResume(waiting, { state: "closed" }, [question])).toEqual({ kind: "close", state: "closed" });
  });
  test("an answer typed before the question was posted is not a reply", () => {
    const early = ask(0, "2026-11-30T09:00:00Z", "an old comment");
    expect(planGithubResume(waiting, { state: "open" }, [early, question])).toEqual({ kind: "wait" });
  });
});

describe("stops", () => {
  test("flags deleted, closed and unlabelled issues, and keeps a live one", async () => {
    const t = adapterFor([issue(1, ["factory"]), issue(2, ["factory"], { state: "closed" }), issue(3, ["bug"])]);
    const wanted = await t.adapter.stopWanted([job(1), job(2), job(3), job(4)] as never);
    expect(wanted.map((w) => (w.job as { key: string }).key)).toEqual(["factory-hub-2", "factory-hub-3", "factory-hub-4"]);
  });
  test("confirming a stop re-reads the issue", async () => {
    const t = adapterFor([issue(1, ["factory"]), issue(2, ["bug"]), issue(3, ["factory"], { state: "closed" })]);
    expect(await t.adapter.confirmStop(`${HUB}#1`, "x")).toEqual({ stop: false });
    expect(await t.adapter.confirmStop(`${HUB}#2`, "x")).toEqual({ stop: true, reopen: true });
    expect(await t.adapter.confirmStop(`${HUB}#3`, "x")).toEqual({ stop: true, reopen: false });
    expect(await t.adapter.confirmStop(`${HUB}#99`, "x")).toEqual({ stop: true, reopen: false });
  });
});

describe("requeue", () => {
  test("puts a failed issue back in the queue with the factory label and no failed label", async () => {
    const t = adapterFor([issue(1, ["factory-failed"])]);
    await t.adapter.requeue(job(1));
    expect(t.issues[0]!.labels).toEqual(["factory"]);
  });
});
