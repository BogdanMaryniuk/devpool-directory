import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { canonicalIssueUrl } from "../../src/mirror/identity";
import { reconcileMirror, deleteMatchingMirror } from "../../src/mirror/reconcile";
import { syncShard } from "../../src/mirror/sync";
import { fetchIssuesForRepoGQL, fetchPRsForRepoGQL } from "../../src/fetch-graphql";
import { fetchIssuesForRepo } from "../../src/fetch";
import { aggregate, loadShardArtifacts, prepareMirrorReferences } from "../../src/cli/aggregate";
import { loadArtifact } from "../../src/storage/load";
import { ensureBranch, commitChanges } from "../../src/storage/git";
import { computeStatistics } from "../../src/artifacts/merge";

const directory = { owner: "BogdanMaryniuk", repo: "devpool-directory" };
const target = `${directory.owner}/${directory.repo}`;
const appSlug = "devpool-recovery";
const keys = ["WRITE_TARGET_REPO", "APP_SLUG", "DRY_RUN", "FINAL_DEDUP", "ALLOW_MATRIX_DELETIONS", "DIRECTORY_OWNER", "DIRECTORY_REPO", "GITHUB_RUN_ID", "GITHUB_SHA", "STORAGE_SNAPSHOT_SHA", "DATA_BRANCH", "COMMIT_RETRIES", "USE_GRAPHQL", "MIRRORS_IN_AGGREGATE", "FULL_RESYNC", "READ_TOKEN", "DELETE_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"];
const originalEnv = new Map(keys.map((key) => [key, process.env[key]]));
const temporary: string[] = [];
beforeEach(() => {
  for (const key of keys) delete process.env[key];
  process.env.WRITE_TARGET_REPO = target;
  process.env.APP_SLUG = appSlug;
  process.env.DRY_RUN = "false";
  process.env.DIRECTORY_OWNER = directory.owner;
  process.env.DIRECTORY_REPO = directory.repo;
});
afterEach(() => {
  for (const key of keys) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function httpError(status: number) { return Object.assign(new Error("HTTP " + status), { status }); }
function sourceIssue(overrides: Record<string, any> = {}) {
  return { owner: "source", repo: "tasks", number: 1, node_id: "SOURCE_1", title: "Source task", url: "https://github.com/source/tasks/issues/1", body: "Implement the task",
    state: "open", labels: ["Price: 100 USD"], assignees: [], created_at: "2026-01-01T00:00:00Z", updated_at: "2026-12-18T00:00:00Z", ...overrides };
}
function partner(overrides: Record<string, any> = {}) {
  const source = sourceIssue(overrides);
  return { node_id: source.node_id, title: source.title, html_url: source.url, state: source.state, labels: source.labels };
}
function localIssue(number: number, overrides: Record<string, any> = {}) {
  return { number, node_id: "LOCAL_" + number, html_url: `https://github.com/${target}/issues/${number}`, body: sourceIssue().url, title: "Old title", state: "open", labels: [],
    user: { login: `${appSlug}[bot]`, type: "Bot" }, updated_at: "2026-12-18T00:00:00Z", ...overrides };
}
function repository(initial: any[] = []) {
  const db = new Map(initial.map((issue) => [issue.number, structuredClone(issue)]));
  const calls = { gets: [] as number[], lists: 0, creates: [] as any[], updates: [] as any[], trees: [] as any[], commits: [] as any[], refs: [] as any[] };
  const state = { getError: undefined as number | undefined, listError: undefined as number | undefined, storageError: undefined as number | undefined, storageSha: "a".repeat(40) };
  const issueApi = {
    get: async (args: any) => {
      calls.gets.push(args.issue_number);
      if (state.getError) throw httpError(state.getError);
      const issue = db.get(args.issue_number);
      if (!issue) throw httpError(404);
      return { data: structuredClone(issue) };
    },
    listForRepo: async (args: any) => {
      calls.lists++;
      if (state.listError) throw httpError(state.listError);
      const items = [...db.values()].sort((a, b) => a.number - b.number);
      return { data: structuredClone(items.slice((args.page - 1) * 100, args.page * 100)) };
    },
    create: async (args: any) => {
      calls.creates.push(args);
      const number = Math.max(0, ...db.keys()) + 1;
      const issue = localIssue(number, args);
      db.set(number, issue);
      return { data: structuredClone(issue) };
    },
    update: async (args: any) => {
      calls.updates.push(args);
      const issue = db.get(args.issue_number);
      assert.ok(issue, "update must target an existing local issue");
      Object.assign(issue, args);
      return { data: structuredClone(issue) };
    }
  };
  const stored: Record<string, any> = {};
  const client: any = {
    rest: { issues: issueApi }, issues: issueApi,
    repos: {
      getContent: async (args: any) => {
        if (state.storageError) throw httpError(state.storageError);
        assert.equal(args.ref, state.storageSha, "all storage reads must use an immutable SHA");
        if (!(args.path in stored)) throw httpError(404);
        return { data: { encoding: "base64", content: Buffer.from(JSON.stringify(stored[args.path])).toString("base64") } };
      },
      get: async () => ({ data: { default_branch: "development" } })
    },
    git: {
      getRef: async () => ({ data: { object: { sha: state.storageSha } } }),
      getCommit: async () => ({ data: { tree: { sha: "old-tree" } } }),
      createTree: async (args: any) => { calls.trees.push(args); return { data: { sha: "new-tree" } }; },
      createCommit: async (args: any) => { calls.commits.push(args); return { data: { sha: "c".repeat(40) } }; },
      updateRef: async (args: any) => { calls.refs.push(args); state.storageSha = args.sha; return { data: { object: { sha: args.sha } } }; },
      createRef: async (args: any) => { calls.refs.push(args); return { data: { object: { sha: args.sha } } }; }
    },
    request: async () => { throw new Error("Unexpected request: no real HTTP is permitted in tests"); }
  };
  return { db, calls, state, stored, client };
}
function assertNoWrites(repo: ReturnType<typeof repository>) {
  assert.equal(repo.calls.creates.length + repo.calls.updates.length + repo.calls.trees.length + repo.calls.commits.length + repo.calls.refs.length, 0);
}

test("canonical issue identity rejects malformed/encoded repository components", () => {
  for (const url of ["https://github.com/../repo/issues/1", "https://github.com/owner/../issues/1", "https://github.com/owner/./issues/1", "https://github.com/owner%2Fother/repo/issues/1", "https://github.com/owner/repo%2Fother/issues/1", "https://github.com/owner:123/repo/issues/1"]) assert.equal(canonicalIssueUrl(url), null);
  assert.equal(canonicalIssueUrl("https://www.github.com/source/tasks/issues/1"), sourceIssue().url);
});
test("a live mirror write requires a mandatory matching target and App slug", async () => {
  const repo = repository();
  delete process.env.WRITE_TARGET_REPO;
  await assert.rejects(reconcileMirror(repo.client, directory, partner(), {}), /WRITE_TARGET_REPO/);
  process.env.WRITE_TARGET_REPO = "another/repository";
  await assert.rejects(reconcileMirror(repo.client, directory, partner(), {}), /WRITE_TARGET_REPO/);
  process.env.WRITE_TARGET_REPO = target;
  delete process.env.APP_SLUG;
  await assert.rejects(reconcileMirror(repo.client, directory, partner(), {}), /APP_SLUG/);
  assertNoWrites(repo);
});
test("an upstream index number cannot overwrite a colliding local issue", async () => {
  const unrelated = localIssue(5, { body: "A human issue", user: { login: "person", type: "User" } });
  const repo = repository([unrelated, localIssue(8)]);
  const index = { SOURCE_1: { number: 5, url: "https://github.com/upstream/directory/issues/5" } };
  const actions: any[] = [];
  const result = await reconcileMirror(repo.client, directory, partner(), index, { onAction: (action) => actions.push(action) });
  assert.equal(result.number, 8);
  assert.deepEqual(repo.db.get(5), unrelated);
  assert.deepEqual(repo.calls.gets, []);
  assert.equal(repo.calls.updates[0].issue_number, 8);
  assert.ok(actions.some((action) => action.action === "discard-foreign-reference"));
});
test("an index/body mismatch triggers safe lookup instead of overwriting the unrelated issue", async () => {
  const unrelated = localIssue(5, { body: "https://github.com/other/project/issues/2" });
  const repo = repository([unrelated, localIssue(8)]);
  const result = await reconcileMirror(repo.client, directory, partner(), { SOURCE_1: { number: 5, url: unrelated.html_url } });
  assert.equal(result.number, 8);
  assert.deepEqual(repo.db.get(5), unrelated);
});
test("a stale 404 reference is replaced only after a complete successful local lookup", async () => {
  const repo = repository();
  const result = await reconcileMirror(repo.client, directory, partner(), { SOURCE_1: { number: 9, url: localIssue(9).html_url } });
  assert.equal(result.number, 1);
  assert.ok(repo.calls.lists >= 2);
  assert.equal(repo.calls.creates.length, 1);
  assert.equal(repo.calls.updates.length, 0);
});
test("lookup reaches an older mirror beyond the former 300-issue window", async () => {
  const unrelated = Array.from({ length: 350 }, (_, index) => localIssue(index + 1, { body: "unrelated" }));
  const repo = repository([...unrelated, localIssue(351)]);
  const result = await reconcileMirror(repo.client, directory, partner(), {});
  assert.equal(result.number, 351);
  assert.equal(repo.calls.lists, 4);
  assert.equal(repo.calls.creates.length, 0);
});
for (const status of [403, 500]) {
  test(`a ${status} on a saved mirror fails closed`, async () => {
    const repo = repository([localIssue(5)]); repo.state.getError = status;
    await assert.rejects(reconcileMirror(repo.client, directory, partner(), { SOURCE_1: { number: 5, url: localIssue(5).html_url } }), new RegExp(String(status)));
    assertNoWrites(repo); assert.equal(repo.calls.lists, 0);
  });
  test(`a ${status} while establishing absence cannot authorize a create`, async () => {
    const repo = repository(); repo.state.listError = status;
    await assert.rejects(reconcileMirror(repo.client, directory, partner(), {}), new RegExp(String(status)));
    assertNoWrites(repo);
  });
}
test("a redirected issue response outside the target cannot be used for an update", async () => {
  const repo = repository([localIssue(5, { html_url: "https://github.com/foreign/repo/issues/5" })]);
  await assert.rejects(reconcileMirror(repo.client, directory, partner(), { SOURCE_1: { number: 5, url: localIssue(5).html_url } }), /mirror-identity-invalid/);
  assertNoWrites(repo);
});
for (const user of [{ login: "human", type: "User" }, { login: `${appSlug}[bot]`, type: "User" }, { login: "another-app[bot]", type: "Bot" }, undefined]) {
  test(`matching body is insufficient to mutate an unauthorized author ${user?.login ?? "unknown"}/${user?.type ?? "unknown"}`, async () => {
    const repo = repository([localIssue(5, { user })]);
    await assert.rejects(reconcileMirror(repo.client, directory, partner(), {}), /mirror-author-blocked/);
    assertNoWrites(repo);
  });
}
test("delete revalidates body and author before invoking any GraphQL mutation", async () => {
  const repo = repository([localIssue(5, { body: "Changed body" })]);
  await assert.rejects(deleteMatchingMirror(repo.client, repo.client, directory, { number: 5, url: localIssue(5).html_url }, sourceIssue().url), /delete-blocked/);
  assertNoWrites(repo);
  repo.db.set(5, localIssue(5, { user: { login: "human", type: "User" } }));
  await assert.rejects(deleteMatchingMirror(repo.client, repo.client, directory, { number: 5, url: localIssue(5).html_url }, sourceIssue().url), /mirror-author-blocked/);
});
test("environment dry run overrides an attempted live reconcile", async () => {
  process.env.DRY_RUN = "true";
  const repo = repository([localIssue(5)]);
  await reconcileMirror(repo.client, directory, partner(), { SOURCE_1: { number: 5, url: localIssue(5).html_url } }, { dryRun: false });
  await reconcileMirror(repo.client, directory, partner({ node_id: "OTHER", url: "https://github.com/source/tasks/issues/2" }), {}, { dryRun: false });
  assertNoWrites(repo);
});
test("a stale closed source never creates a new open mirror", async () => {
  const repo = repository();
  const index = { SOURCE_1: { number: 9, url: localIssue(9).html_url } };
  const result = await reconcileMirror(repo.client, directory, partner({ state: "closed" }), index);
  assert.equal(result.number, -1); assert.deepEqual(index, {}); assertNoWrites(repo);
});

test("an unspecified dry-run setting defaults to a preview", async () => {
  delete process.env.DRY_RUN;
  const repo = repository();
  const result = await reconcileMirror(repo.client, directory, partner(), {});
  assert.equal(result.number, -1); assertNoWrites(repo);
});

test("a raced create keeps the oldest mapping and defers hard deletion by default", async () => {
  const repo = repository();
  repo.client.rest.issues.create = async (args: any) => {
    repo.calls.creates.push(args);
    repo.db.set(1, localIssue(1));
    const created = localIssue(2, args); repo.db.set(2, created);
    return { data: created };
  };
  const actions: any[] = [];
  const result = await reconcileMirror(repo.client, directory, partner(), {}, { onAction: (action) => actions.push(action) });
  assert.equal(result.number, 1); assert.equal(repo.db.size, 2);
  assert.ok(actions.some((action) => action.action === "defer-duplicate-deletion" && action.mirror.number === 2));
  assert.equal(repo.calls.updates.length, 0);
});

function gqlIssue(number: number, overrides: Record<string, any> = {}) {
  return { id: "SOURCE_" + number, number, title: "Task", url: `https://github.com/source/tasks/issues/${number}`, body: "Task detail", state: "OPEN", stateReason: null,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-12-18T00:00:00Z", labels: { nodes: [{ name: "Price: 100 USD" }] }, assignees: { nodes: [] }, ...overrides };
}
for (const field of ["issues", "pullRequests"] as const) {
  test(`GraphQL ${field} follows every returned cursor beyond page one`, async () => {
    const cursors: any[] = [];
    const client: any = { graphql: async (_query: string, variables: any) => {
      cursors.push(variables.after);
      return { repository: { [field]: { nodes: [gqlIssue(variables.after ? 2 : 1)], pageInfo: { hasNextPage: !variables.after, endCursor: variables.after ? "end" : "cursor-1" } } } };
    } };
    const results = field === "issues" ? await fetchIssuesForRepoGQL(client, "source/tasks") : await fetchPRsForRepoGQL(client, "source/tasks");
    assert.deepEqual(cursors, [undefined, "cursor-1"]); assert.equal(results.length, 2);
  });
  test(`GraphQL ${field} rejects a stalled cursor instead of returning partial data`, async () => {
    const client: any = { graphql: async () => ({ repository: { [field]: { nodes: [gqlIssue(1)], pageInfo: { hasNextPage: true, endCursor: "same" } } } }) };
    await assert.rejects(field === "issues" ? fetchIssuesForRepoGQL(client, "source/tasks") : fetchPRsForRepoGQL(client, "source/tasks"), /pagination-stalled/);
  });
}
test("GraphQL cutoffs stop at the first older row, without dropping an earlier eligible page", async () => {
  let calls = 0;
  const client: any = { graphql: async (_query: string, variables: any) => {
    calls++;
    return { repository: { issues: { nodes: [gqlIssue(calls, variables.after ? { updatedAt: "2025-01-01T00:00:00Z" } : {})], pageInfo: { hasNextPage: true, endCursor: "c" + calls } } } };
  } };
  const result = await fetchIssuesForRepoGQL(client, "source/tasks", "2026-01-01T00:00:00Z");
  assert.equal(result.length, 1); assert.equal(calls, 2);
});
test("GraphQL missing data and explicit errors cannot look like an empty successful source", async () => {
  for (const response of [{ repository: null }, { errors: [{ message: "denied" }], repository: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } }]) {
    await assert.rejects(fetchIssuesForRepoGQL({ graphql: async () => response } as any, "source/tasks"), /incomplete-graphql-response/);
  }
});
test("non-rate 403 fails immediately and rate retries have a finite budget", async (t) => {
  let denied = 0;
  await assert.rejects(fetchIssuesForRepoGQL({ graphql: async () => { denied++; throw httpError(403); } } as any, "source/tasks"), /403/);
  assert.equal(denied, 1);
  t.mock.method(globalThis, "setTimeout", ((callback: (...args: any[]) => void) => { queueMicrotask(callback); return 0; }) as any);
  let limited = 0;
  await assert.rejects(fetchIssuesForRepoGQL({ graphql: async () => { limited++; throw httpError(429); } } as any, "source/tasks"), /429/);
  assert.equal(limited, 5);
});
function sourceClient(rawIssues: any[], prError?: number) {
  const issues = { listForRepo: () => undefined };
  const pulls = { list: () => undefined };
  return { issues, pulls,
    paginate: async (route: any) => { if (route === issues.listForRepo) return rawIssues; if (prError) throw httpError(prError); return []; },
    users: { getByUsername: async () => ({ data: { avatar_url: "https://example.test/avatar" } }) },
    orgs: { get: async () => ({ data: { avatar_url: "" } }) }
  } as any;
}
test("NOT_PLANNED closures are propagated by REST and GraphQL and never counted as completed rewards", async () => {
  const raw = { ...localIssue(1), node_id: "SOURCE_1", html_url: sourceIssue().url, state: "closed", state_reason: "not_planned", assignees: [] };
  const rest = await fetchIssuesForRepo(sourceClient([raw]), "source/tasks");
  assert.equal(rest[0].state, "closed"); assert.equal(rest[0].state_reason, "not_planned");
  const gql = await fetchIssuesForRepoGQL({ graphql: async () => ({ repository: { issues: { nodes: [gqlIssue(1, { state: "CLOSED", stateReason: "NOT_PLANNED" })], pageInfo: { hasNextPage: false, endCursor: null } } } }) } as any, "source/tasks");
  assert.equal(gql[0].state_reason, "not_planned");
  const statistics = computeStatistics([gql[0]], { SOURCE_1: { assigned: false, assignees: [], price_label: "Price: 100 USD" } });
  assert.equal(statistics.rewards.completed, 0); assert.equal(statistics.tasks.completed, 0);
});
test("a failed PR read prevents mirror writes and does not advance the source watermark", async () => {
  process.env.USE_GRAPHQL = "false"; process.env.MIRRORS_IN_AGGREGATE = "false";
  const previous = { "source/tasks": { lastSyncISO: "2026-01-01T00:00:00Z" } };
  const repo = repository();
  const raw = { ...localIssue(1), node_id: "SOURCE_1", html_url: sourceIssue().url, labels: ["Price: 100 USD"], body: "Detail", assignees: [] };
  await assert.rejects(syncShard(repo.client, { repos: ["source/tasks"], directoryOwner: directory.owner, directoryRepo: directory.repo, prevSyncMeta: previous, octokitRead: sourceClient([raw], 500) }), /500/);
  assert.deepEqual(previous, { "source/tasks": { lastSyncISO: "2026-01-01T00:00:00Z" } }); assertNoWrites(repo);
});

function artifacts(issues: any[] = [sourceIssue()]) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "devpool-matrix-")); temporary.push(cwd);
  const shards = path.join(cwd, "shards");
  const context = { target, runId: "test-run", commitSha: "b".repeat(40), storageSha: "a".repeat(40) };
  process.env.GITHUB_RUN_ID = context.runId; process.env.GITHUB_SHA = context.commitSha; process.env.STORAGE_SNAPSHOT_SHA = context.storageSha;
  const plan = { schemaVersion: 1, ...context, matrix: { include: [{ shard_id: 0, repos: ["source/tasks"] }] }, maxParallel: 1 };
  const write = (name: string, value: any) => { const file = path.join(shards, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
  write("plan/plan.json", plan);
  const values: Record<string, any> = { "issues": issues, "prs": [], "mirror-state": {}, "owners": [], "twitter-delta": {}, "sync-meta": { "source/tasks": { lastSyncISO: "2026-12-19T00:00:00Z" } } };
  const files = Object.keys(values).map((kind) => `shard-0-${kind}.json`);
  for (const [kind, value] of Object.entries(values)) write(`shard-0/shard-0-${kind}.json`, value);
  write("shard-0/shard-0-manifest.json", { schemaVersion: 1, ...context, shard_id: 0, repos: ["source/tasks"], files, fullResync: false });
  return { cwd, shards, context, write };
}
test("aggregate rejects missing or unplanned shard IDs before any remote mutation", async () => {
  const fixture = artifacts();
  fs.renameSync(path.join(fixture.shards, "shard-0"), path.join(fixture.shards, "shard-1"));
  const repo = repository();
  await assert.rejects(aggregate({ workingDirectory: fixture.cwd, octokit: repo.client }), /incomplete-shards/); assertNoWrites(repo);
});
test("aggregate requires all essential files and a completion manifest", async () => {
  const fixture = artifacts(); fs.unlinkSync(path.join(fixture.shards, "shard-0", "shard-0-prs.json"));
  assert.throws(() => loadShardArtifacts(fixture.shards, fixture.context), /incomplete-shard-files/);
});
test("aggregate rejects an old manifest and a missing per-source success watermark", () => {
  const fixture = artifacts();
  const manifest = JSON.parse(fs.readFileSync(path.join(fixture.shards, "shard-0", "shard-0-manifest.json"), "utf8"));
  fixture.write("shard-0/shard-0-manifest.json", { ...manifest, runId: "old-run" });
  assert.throws(() => loadShardArtifacts(fixture.shards, fixture.context), /shard-manifest-mismatch/);
  fixture.write("shard-0/shard-0-manifest.json", manifest);
  fixture.write("shard-0/shard-0-sync-meta.json", {});
  assert.throws(() => loadShardArtifacts(fixture.shards, fixture.context), /incomplete-shard-repositories/);
});
test("foreign-reference preparation preserves source metadata and refuses malformed links", () => {
  const old = { SOURCE_1: { directory_issue_number: 5, directory_issue_url: "https://github.com/upstream/repo/issues/5", assigned: true, assignees: ["alice"], price_label: "Price: 100 USD" } };
  const result = prepareMirrorReferences(directory, { SOURCE_1: { number: 5, url: old.SOURCE_1.directory_issue_url } }, old, { SOURCE_1: sourceIssue() });
  assert.deepEqual(result.index, {});
  assert.deepEqual(result.mirrors.SOURCE_1, { assigned: true, assignees: ["alice"], price_label: "Price: 100 USD" });
  assert.equal(old.SOURCE_1.directory_issue_number, 5); assert.equal(result.actions.length, 2);
  assert.throws(() => prepareMirrorReferences(directory, { SOURCE_1: { number: 5, url: "https://github.com/../repo/issues/5" } }, {}, {}), /malformed-mirror-reference/);
});
test("aggregate dry run including FINAL_DEDUP produces a plan and performs zero writes", async () => {
  process.env.DRY_RUN = "true"; process.env.FINAL_DEDUP = "true";
  const fixture = artifacts(); const repo = repository([localIssue(5), localIssue(6)]);
  const summary = await aggregate({ workingDirectory: fixture.cwd, octokit: repo.client });
  assertNoWrites(repo); assert.equal(repo.db.size, 2);
  assert.equal(summary.duplicatesDeleted, 0); assert.equal(summary.duplicatesPlanned, 1);
  const migration = JSON.parse(fs.readFileSync(path.join(fixture.cwd, "out-agg", "mirror-migration-plan.json"), "utf8"));
  assert.equal(migration.status, "preview"); assert.ok(migration.actions.some((action: any) => action.action === "defer-duplicate-deletion"));
});
for (const status of [403, 500]) {
  test(`aggregate cannot replace storage after a ${status} read failure`, async () => {
    const fixture = artifacts(); const repo = repository(); repo.state.storageError = status;
    await assert.rejects(aggregate({ workingDirectory: fixture.cwd, octokit: repo.client }), new RegExp(String(status))); assertNoWrites(repo);
  });
}
test("aggregate closes a newly NOT_PLANNED source and clears its completed reward", async () => {
  const closed = sourceIssue({ state: "closed", state_reason: "not_planned" });
  const fixture = artifacts([closed]); const repo = repository([localIssue(5)]);
  repo.stored["issues-map.json"] = { SOURCE_1: sourceIssue() };
  repo.stored["index.json"] = { SOURCE_1: { number: 5, url: localIssue(5).html_url } };
  repo.stored["mirror-state.json"] = { SOURCE_1: { directory_issue_number: 5, directory_issue_url: localIssue(5).html_url, assigned: false, assignees: [] } };
  repo.stored["lifetime-map.json"] = { SOURCE_1: 100 };
  await aggregate({ workingDirectory: fixture.cwd, octokit: repo.client });
  assert.equal(repo.db.get(5).state, "closed"); assert.equal(repo.calls.creates.length, 0);
  const committed = new Map(repo.calls.trees[0].tree.map((entry: any) => [entry.path, entry.content]));
  assert.deepEqual(JSON.parse(committed.get("lifetime-map.json") as string), { SOURCE_1: 0 });
  assert.deepEqual(JSON.parse(committed.get("partner-open-issues.json") as string), []);
});

test("recovery preserves an unpriced mirror and its mapping until deletion is separately allowed", async () => {
  const fixture = artifacts([sourceIssue({ labels: [] })]); const repo = repository([localIssue(5)]);
  repo.stored["issues-map.json"] = { SOURCE_1: sourceIssue() };
  repo.stored["index.json"] = { SOURCE_1: { number: 5, url: localIssue(5).html_url } };
  repo.stored["mirror-state.json"] = { SOURCE_1: { directory_issue_number: 5, directory_issue_url: localIssue(5).html_url, assigned: false, assignees: [] } };
  const summary = await aggregate({ workingDirectory: fixture.cwd, octokit: repo.client });
  assert.ok(repo.db.has(5)); assert.equal(repo.calls.updates.length, 0); assert.equal(repo.calls.creates.length, 0);
  const committed = new Map(repo.calls.trees[0].tree.map((entry: any) => [entry.path, entry.content]));
  assert.equal(JSON.parse(committed.get("index.json") as string).SOURCE_1.number, 5);
  assert.equal(summary.deferredDeletions, 1);
  assert.equal(JSON.parse(committed.get("mirror-migration-plan.json") as string).status, "reconciled-with-deferred-deletions");
});

test("an empty full resync cannot recreate or deduplicate a cached-only open source", async () => {
  process.env.FULL_RESYNC = "true"; process.env.FINAL_DEDUP = "true";
  const fixture = artifacts([]); const repo = repository();
  const cached = sourceIssue(); repo.stored["issues-map.json"] = { SOURCE_1: cached };
  repo.stored["lifetime-map.json"] = { HISTORIC: 250 };
  const summary = await aggregate({ workingDirectory: fixture.cwd, octokit: repo.client });
  assert.equal(repo.calls.creates.length + repo.calls.updates.length, 0); assert.equal(repo.calls.lists, 0);
  assert.equal(summary.freshSourceRecords, 0); assert.equal(summary.cachedSourceRecords, 1);
  const committed = new Map(repo.calls.trees[0].tree.map((entry: any) => [entry.path, entry.content]));
  assert.deepEqual(JSON.parse(committed.get("issues-map.json") as string).SOURCE_1, cached);
  assert.equal(JSON.parse(committed.get("lifetime-map.json") as string).HISTORIC, 250);
});
test("a bounded successful aggregate preserves historical sources, PRs, lifetime and unrelated local mirrors", async () => {
  const fixture = artifacts(); const repo = repository([localIssue(9, { body: "https://github.com/other/archive/issues/2" })]);
  const historic = sourceIssue({ owner: "other", repo: "archive", number: 2, node_id: "HISTORY", url: "https://github.com/other/archive/issues/2", state: "closed" });
  const historicPr = { owner: "other", repo: "archive", number: 7, state: "closed", url: "https://github.com/other/archive/pull/7", title: "Old PR" };
  repo.stored["issues-map.json"] = { HISTORY: historic };
  repo.stored["lifetime-map.json"] = { HISTORY: 250 };
  repo.stored["partner-pull-requests.json"] = [historicPr];
  repo.stored["index.json"] = { HISTORY: { number: 9, url: localIssue(9).html_url } };
  repo.stored["mirror-state.json"] = { HISTORY: { directory_issue_number: 9, directory_issue_url: localIssue(9).html_url, assigned: false, assignees: [] } };
  repo.stored["sync-metadata.json"] = { perRepo: { "other/archive": { lastSyncISO: "2025-01-01T00:00:00Z" } } };
  await aggregate({ workingDirectory: fixture.cwd, octokit: repo.client });
  const committed = new Map(repo.calls.trees[0].tree.map((entry: any) => [entry.path, entry.content]));
  assert.deepEqual(JSON.parse(committed.get("issues-map.json") as string).HISTORY, historic);
  assert.equal(JSON.parse(committed.get("lifetime-map.json") as string).HISTORY, 250);
  assert.ok(JSON.parse(committed.get("partner-pull-requests.json") as string).some((pr: any) => pr.owner === "other" && pr.number === 7));
  assert.equal(repo.db.get(9).title, "Old title"); assert.ok(!repo.calls.updates.some((call: any) => call.issue_number === 9));
  assert.equal(repo.calls.refs.length, 1); assert.equal(repo.calls.refs[0].force, undefined);
});
test("a source mirror API failure prevents any storage commit and leaves a failed migration report", async () => {
  const fixture = artifacts(); const repo = repository(); repo.state.listError = 403;
  await assert.rejects(aggregate({ workingDirectory: fixture.cwd, octokit: repo.client }), /403/); assertNoWrites(repo);
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixture.cwd, "out-agg", "mirror-migration-plan.json"), "utf8")).status, "failed");
});
test("aggregate refuses to apply a plan to a newer storage snapshot", async () => {
  const fixture = artifacts(); const repo = repository(); repo.state.storageSha = "d".repeat(40);
  await assert.rejects(aggregate({ workingDirectory: fixture.cwd, octokit: repo.client }), /storage-snapshot-changed/); assertNoWrites(repo);
});

test("large Contents entries resolve their immutable blob instead of becoming an empty map", async () => {
  const data = { SOURCE_1: sourceIssue() }; let requested = "";
  const client: any = { repos: { getContent: async () => ({ data: { encoding: "none", content: "", sha: "immutable-blob" } }) }, git: { getBlob: async ({ file_sha }: any) => { requested = file_sha; return { data: { encoding: "base64", content: Buffer.from(JSON.stringify(data)).toString("base64") } }; } } };
  assert.deepEqual(await loadArtifact(client, directory.owner, directory.repo, "issues-map.json", "snapshot"), data); assert.equal(requested, "immutable-blob");
});
test("an unavailable advertised blob or malformed JSON fails instead of pretending the artifact is absent", async () => {
  const client: any = { repos: { getContent: async () => ({ data: { encoding: "none", sha: "blob" } }) }, git: { getBlob: async () => { throw httpError(404); } } };
  await assert.rejects(loadArtifact(client, directory.owner, directory.repo, "issues-map.json", "snapshot"), /404/);
  client.repos.getContent = async () => ({ data: { encoding: "base64", content: Buffer.from("null").toString("base64") } });
  await assert.rejects(loadArtifact(client, directory.owner, directory.repo, "issues-map.json", "snapshot"), /storage-content-null/);
});
for (const retries of ["0", "NaN", "-1", "1.5", "11"]) {
  test(`invalid COMMIT_RETRIES=${retries} cannot report a silent successful commit`, async () => {
    process.env.COMMIT_RETRIES = retries; const repo = repository();
    await assert.rejects(commitChanges(repo.client, directory.owner, directory.repo, "__STORAGE__", "test", [{ path: "test.json", content: "{}" }]), /COMMIT_RETRIES/); assertNoWrites(repo);
  });
}
test("expected storage SHA protects against rebasing a stale aggregate onto newer data", async () => {
  const repo = repository();
  await assert.rejects(commitChanges(repo.client, directory.owner, directory.repo, "__STORAGE__", "test", [{ path: "test.json", content: "{}" }], "other-sha"), /storage-snapshot-changed/); assertNoWrites(repo);
});
test("a denied branch lookup cannot authorize branch bootstrap", async () => {
  const repo = repository(); repo.client.git.getRef = async () => { throw httpError(403); };
  await assert.rejects(ensureBranch(repo.client, directory.owner, directory.repo, "__STORAGE__"), /403/); assertNoWrites(repo);
});

