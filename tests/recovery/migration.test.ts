import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { planDirectoryStateMigration } from "../../src/mirror/migrate-state.ts";
import { migrateDirectoryState } from "../../src/cli/migrate-directory-state.ts";

const owner = "BogdanMaryniuk";
const repo = "devpool-directory";
const baseSha = "a".repeat(40);
const foreign = { number: 17, url: "https://github.com/upstream/directory/issues/17" };
const local = { number: 9, url: `https://github.com/${owner}/${repo}/issues/9` };
const originalGuard = process.env.WRITE_TARGET_REPO;
const originalDryRun = process.env.DRY_RUN;
const originalOutput = process.env.GITHUB_OUTPUT;
let temporary: string;

beforeEach(() => {
  process.env.WRITE_TARGET_REPO = `${owner}/${repo}`;
  delete process.env.DRY_RUN;
  delete process.env.GITHUB_OUTPUT;
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), "devpool-migration-test-"));
});
afterEach(() => {
  for (const [key, value] of [["WRITE_TARGET_REPO", originalGuard], ["DRY_RUN", originalDryRun], ["GITHUB_OUTPUT", originalOutput]]) {
    if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
  }
  fs.rmSync(temporary, { recursive: true, force: true });
});

function input() {
  return {
    owner, repo, branch: "__STORAGE__", baseSha,
    index: { "partner/repo#1": foreign, "partner/repo#2": local },
    mirrorState: {
      "partner/repo#1": { directory_issue_number: foreign.number, directory_issue_url: foreign.url, assigned: true, assignees: ["alice"], price_label: "Price: 100 USD", other: { retained: true } },
      "partner/repo#2": { directory_issue_number: local.number, directory_issue_url: local.url, assigned: false },
      "partner/repo#3": { assigned: true, assignees: [] },
    },
  };
}

test("migration detaches both foreign maps, preserves local references and partner state", () => {
  const initial = input();
  const before = structuredClone(initial);
  const result = planDirectoryStateMigration(initial);
  assert.deepEqual(initial, before, "planner must not mutate caller state");
  assert.equal(result.plan.detached.length, 2);
  assert.deepEqual(result.index, { "partner/repo#2": local });
  assert.deepEqual(result.mirrorState["partner/repo#1"], { assigned: true, assignees: ["alice"], price_label: "Price: 100 USD", other: { retained: true } });
  assert.deepEqual(result.mirrorState["partner/repo#2"], initial.mirrorState["partner/repo#2"]);
  assert.deepEqual(result.mirrorState["partner/repo#3"], initial.mirrorState["partner/repo#3"]);
  assert.equal(result.plan.preservedMirrorStateEntries, 3);
  assert.deepEqual(result.changes.map(c => c.path), ["index.json", "mirror-state.json"]);
});

test("digest binds storage baseline, repository and complete proposed file content", () => {
  const initial = input();
  const original = planDirectoryStateMigration(initial).planSha256;
  assert.equal(planDirectoryStateMigration(input()).planSha256, original);
  assert.notEqual(planDirectoryStateMigration({ ...initial, baseSha: "b".repeat(40) }).planSha256, original);
  assert.notEqual(planDirectoryStateMigration({ ...initial, owner: "another-owner" }).planSha256, original);
  initial.mirrorState["partner/repo#1"].price_label = "Price: 200 USD";
  assert.notEqual(planDirectoryStateMigration(initial).planSha256, original);
});

test("already migrated state yields zero storage changes", () => {
  const first = planDirectoryStateMigration(input());
  const again = planDirectoryStateMigration({ ...input(), index: first.index, mirrorState: first.mirrorState });
  assert.deepEqual(again.changes, []);
  assert.equal(again.plan.detached.length, 0);
});

for (const [name, change] of [
  ["array index", { index: [] }],
  ["missing mirror state", { mirrorState: null }],
  ["mismatched issue number", { index: { bad: { ...foreign, number: 99 } } }],
  ["unsafe issue number", { index: { bad: { number: 0, url: "https://github.com/upstream/repo/issues/0" } } }],
  ["partial mirror reference", { mirrorState: { bad: { directory_issue_number: 17 } } }],
  ["invalid GitHub URL", { index: { bad: { number: 17, url: "https://example.com/a/b/issues/17" } } }],
  ["parent owner segment", { index: { bad: { number: 17, url: "https://github.com/../repo/issues/17" } } }],
  ["parent repo segment", { index: { bad: { number: 17, url: "https://github.com/owner/../issues/17" } } }],
  ["encoded repository slash", { index: { bad: { number: 17, url: "https://github.com/owner/repo%2Fother/issues/17" } } }],
  ["colon in owner", { index: { bad: { number: 17, url: "https://github.com/owner:123/repo/issues/17" } } }],
  ["invalid storage SHA", { baseSha: "main" }],
] as const) {
  test(`migration rejects ${name} without guessing`, () => {
    assert.throws(() => planDirectoryStateMigration({ ...input(), ...change }), /migration-blocked/);
  });
}

function fixture(options: { currentSha?: string; missingSha?: boolean; badJson?: boolean; updateError?: boolean } = {}) {
  const calls: string[] = [];
  const initial = input();
  let refReads = 0;
  const client = {
    git: {
      getRef: async () => {
        calls.push("read-ref");
        const sha = ++refReads > 1 ? options.currentSha ?? baseSha : baseSha;
        return { data: { object: options.missingSha ? {} : { sha } } };
      },
      getCommit: async (args: any) => { calls.push("read-commit"); assert.equal(args.commit_sha, baseSha); return { data: { tree: { sha: "tree-old" } } }; },
      createTree: async (args: any) => {
        calls.push("write-tree");
        assert.equal(args.base_tree, "tree-old");
        assert.deepEqual(args.tree.map((item: any) => item.path), ["index.json", "mirror-state.json"]);
        return { data: { sha: "tree-new" } };
      },
      createCommit: async (args: any) => { calls.push("write-commit"); assert.deepEqual(args.parents, [baseSha]); return { data: { sha: "commit-new" } }; },
      updateRef: async (args: any) => {
        calls.push("update-ref");
        assert.notEqual(args.force, true);
        if (options.updateError) throw Object.assign(new Error("not a fast forward"), { status: 422 });
        return {};
      },
    },
    repos: { getContent: async (args: any) => {
      calls.push(`read-${args.path}`);
      assert.equal(args.ref, baseSha, "all files must use the immutable baseline");
      const value = args.path === "index.json" ? initial.index : initial.mirrorState;
      return { data: { encoding: "base64", content: Buffer.from(options.badJson ? "invalid" : JSON.stringify(value)).toString("base64") } };
    } },
  };
  const runOptions = { owner, repo, branch: "__STORAGE__", dryRun: false, planFile: path.join(temporary, "plan.json") };
  const approvedPlanSha256 = planDirectoryStateMigration(initial).planSha256;
  return { calls, client, runOptions, approvedPlanSha256 };
}

test("preview writes an auditable plan and never mutates GitHub", async () => {
  const f = fixture();
  const result = await migrateDirectoryState(f.client, { ...f.runOptions, dryRun: true });
  assert.deepEqual(f.calls, ["read-ref", "read-index.json", "read-mirror-state.json"]);
  const artifact = JSON.parse(fs.readFileSync(f.runOptions.planFile, "utf8"));
  assert.equal(artifact.planSha256, result.planSha256);
  assert.equal(artifact.dryRun, true);
});

test("live migration without reviewed digest never creates Git objects", async () => {
  const f = fixture();
  await assert.rejects(migrateDirectoryState(f.client, f.runOptions), /exact --approve-plan digest/);
  assert.ok(f.calls.every(call => call.startsWith("read-")));
});

test("approved migration preserves unrelated files via base tree and non-forced commit", async () => {
  const f = fixture();
  await migrateDirectoryState(f.client, { ...f.runOptions, approvedPlanSha256: f.approvedPlanSha256 });
  assert.deepEqual(f.calls.slice(-3), ["write-tree", "write-commit", "update-ref"]);
});

test("storage movement after preview blocks before any Git write", async () => {
  const f = fixture({ currentSha: "b".repeat(40) });
  await assert.rejects(migrateDirectoryState(f.client, { ...f.runOptions, approvedPlanSha256: f.approvedPlanSha256 }), /storage-snapshot-changed/);
  assert.ok(f.calls.every(call => call.startsWith("read-")));
});

test("concurrent branch update is not retried over newer data", async () => {
  const f = fixture({ updateError: true });
  await assert.rejects(migrateDirectoryState(f.client, { ...f.runOptions, approvedPlanSha256: f.approvedPlanSha256 }), /storage-snapshot-changed/);
  assert.equal(f.calls.filter(call => call === "write-tree").length, 1);
});

test("missing storage SHA stops before loading unpinned files", async () => {
  const f = fixture({ missingSha: true });
  await assert.rejects(migrateDirectoryState(f.client, { ...f.runOptions, dryRun: true }), /invalid storage baseline/);
  assert.deepEqual(f.calls, ["read-ref"]);
});

test("malformed storage JSON is not replaced with empty maps", async () => {
  const f = fixture({ badJson: true });
  await assert.rejects(migrateDirectoryState(f.client, { ...f.runOptions, approvedPlanSha256: f.approvedPlanSha256 }), /invalid JSON/);
  assert.ok(f.calls.every(call => call.startsWith("read-")));
});

test("migration cannot target the source branch", async () => {
  const f = fixture();
  await assert.rejects(migrateDirectoryState(f.client, { ...f.runOptions, branch: "development" }), /only __STORAGE__/);
  assert.deepEqual(f.calls, []);
});
