import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { assertIssueCanDelete, deleteIssueSafely, requireWriteTarget } from "../../src/github/safety.ts";

const target = { owner: "BogdanMaryniuk", repo: "devpool-directory", number: 7, nodeId: "I_fixture_7" };
const originalGuard = process.env.WRITE_TARGET_REPO;
beforeEach(() => { process.env.WRITE_TARGET_REPO = `${target.owner}/${target.repo}`; });
afterEach(() => {
  if (originalGuard === undefined) delete process.env.WRITE_TARGET_REPO;
  else process.env.WRITE_TARGET_REPO = originalGuard;
});

function fixture(options: { issue?: Record<string, unknown>; queryErrors?: boolean; mutationErrors?: boolean; missingMutation?: boolean; afterStatus?: number } = {}) {
  const calls: string[] = [];
  const issue = {
    id: target.nodeId, number: target.number,
    url: `https://github.com/${target.owner}/${target.repo}/issues/${target.number}`,
    body: "https://github.com/partner/tasks/issues/1", updatedAt: "2026-12-19T10:00:00Z",
    viewerCanDelete: true, ...options.issue,
  };
  const client = {
    request: async (route: string, args: { query: string; variables: Record<string, unknown> }) => {
      assert.equal(route, "POST /graphql");
      if (args.query.startsWith("query")) {
        calls.push("capability-query");
        assert.deepEqual(args.variables, { owner: target.owner, repo: target.repo, number: target.number });
        return options.queryErrors ? { data: { data: null, errors: [{ type: "FORBIDDEN" }] } } : { data: { data: { repository: { issue } } } };
      }
      calls.push("delete-mutation");
      assert.deepEqual(args.variables, { id: target.nodeId });
      if (options.mutationErrors) return { data: { data: null, errors: [{ type: "FORBIDDEN" }] } };
      return { data: { data: options.missingMutation ? {} : { deleteIssue: { clientMutationId: null } } } };
    },
    issues: { get: async (args: unknown) => {
      calls.push("verify-read");
      assert.deepEqual(args, { owner: target.owner, repo: target.repo, issue_number: target.number });
      const status = options.afterStatus ?? 404;
      if (status === 200) return { status, data: issue };
      throw Object.assign(new Error("fixture response"), { status });
    } },
  };
  return { calls, client, issue };
}

test("a missing target guard blocks before API access", async () => {
  delete process.env.WRITE_TARGET_REPO;
  const f = fixture();
  await assert.rejects(deleteIssueSafely(f.client, target), /WRITE_TARGET_REPO/);
  assert.deepEqual(f.calls, []);
});

test("a different target guard blocks before API access", async () => {
  process.env.WRITE_TARGET_REPO = "devpool-directory/devpool-directory";
  const f = fixture();
  await assert.rejects(deleteIssueSafely(f.client, target), /WRITE_TARGET_REPO/);
  assert.deepEqual(f.calls, []);
});

test("guard accepts GitHub's case-insensitive owner names but rejects malformed paths", () => {
  requireWriteTarget("bogdanmaryniuk", target.repo);
  assert.throws(() => requireWriteTarget("owner/other", target.repo), /invalid/);
  assert.throws(() => requireWriteTarget(target.owner, ".."), /invalid/);
});

for (const number of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
  test(`invalid issue number ${number} is rejected before API access`, async () => {
    const f = fixture();
    await assert.rejects(deleteIssueSafely(f.client, { ...target, number }), /invalid issue identity/);
    assert.deepEqual(f.calls, []);
  });
}

test("false deletion capability never attempts a mutation", async () => {
  const f = fixture({ issue: { viewerCanDelete: false } });
  await assert.rejects(deleteIssueSafely(f.client, target), /viewerCanDelete/);
  assert.deepEqual(f.calls, ["capability-query"]);
});

for (const changed of [{ id: "I_other" }, { number: 8 }, { url: "https://github.com/upstream/repo/issues/7" }]) {
  test(`mismatched issue identity ${Object.keys(changed)[0]} is never deleted`, async () => {
    const f = fixture({ issue: changed });
    await assert.rejects(deleteIssueSafely(f.client, target), /reviewed target identity/);
    assert.deepEqual(f.calls, ["capability-query"]);
  });
}

test("a body changed after review blocks deletion", async () => {
  const f = fixture();
  await assert.rejects(deleteIssueSafely(f.client, { ...target, expectedBody: "changed" }), /body changed/);
  assert.deepEqual(f.calls, ["capability-query"]);
});

test("an issue updated after review blocks deletion", async () => {
  const f = fixture();
  await assert.rejects(deleteIssueSafely(f.client, { ...target, expectedUpdatedAt: "2026-12-18T10:00:00Z" }), /changed after review/);
  assert.deepEqual(f.calls, ["capability-query"]);
});

test("read-only capability preflight makes no mutations", async () => {
  const f = fixture();
  await assertIssueCanDelete(f.client, { ...target, expectedBody: f.issue.body, expectedUpdatedAt: f.issue.updatedAt });
  assert.deepEqual(f.calls, ["capability-query"]);
});

test("GraphQL query errors are rejected despite HTTP success", async () => {
  const f = fixture({ queryErrors: true });
  await assert.rejects(deleteIssueSafely(f.client, target), /github-graphql-error/);
  assert.deepEqual(f.calls, ["capability-query"]);
});

test("GraphQL mutation errors are not counted as deletion", async () => {
  const f = fixture({ mutationErrors: true });
  await assert.rejects(deleteIssueSafely(f.client, target), /github-graphql-error/);
  assert.deepEqual(f.calls, ["capability-query", "delete-mutation"]);
});

test("a missing deleteIssue payload is not success", async () => {
  const f = fixture({ missingMutation: true });
  await assert.rejects(deleteIssueSafely(f.client, target), /result is missing/);
});

for (const status of [404, 410]) {
  test(`deletion requires a successful payload and follow-up ${status}`, async () => {
    const f = fixture({ afterStatus: status });
    await deleteIssueSafely(f.client, target);
    assert.deepEqual(f.calls, ["capability-query", "delete-mutation", "verify-read"]);
  });
}

test("a failed follow-up read cannot confirm deletion", async () => {
  const f = fixture({ afterStatus: 403 });
  await assert.rejects(deleteIssueSafely(f.client, target), /delete-unverified/);
});

test("an issue still readable after mutation fails verification", async () => {
  const f = fixture({ afterStatus: 200 });
  await assert.rejects(deleteIssueSafely(f.client, target), /still readable/);
});
