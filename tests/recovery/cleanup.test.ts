import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildCleanupPlan,
  cleanupPlanSha256,
  parseCanonicalPartnerUrl,
  resolveCleanupOptions,
  runCleanup,
  type CleanupDeleteTarget,
  type CleanupEffects,
  type CleanupPlan,
  type CleanupReader,
} from "../../src/mirror/cleanup";
import { assertIssueCanDelete, deleteIssueSafely } from "../../src/github/safety";

const repository = "BogdanMaryniuk/devpool-directory";
const sourceUrl = "https://github.com/partner/project/issues/23";
const otherSourceUrl = "https://github.com/partner/project/issues/24";
const updatedAt = "2026-12-19T06:00:00Z";
const env = {
  DIRECTORY_OWNER: "BogdanMaryniuk",
  DIRECTORY_REPO: "devpool-directory",
  WRITE_TARGET_REPO: repository,
  APP_SLUG: "bm-devpool-directory",
};
const preview = () => resolveCleanupOptions(env);
const apply = (sha: string) => resolveCleanupOptions({ ...env, DRY_RUN: "false" }, ["--approve-plan", sha]);

function mirror(number: number, body = sourceUrl, overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    number,
    node_id: `I_directory_${number}`,
    html_url: `https://github.com/${repository}/issues/${number}`,
    body,
    updated_at: updatedAt,
    user: { login: "bm-devpool-directory[bot]", type: "Bot" },
    ...overrides,
  };
}

function partner(url = sourceUrl, overrides: Record<string, unknown> = {}): Record<string, any> {
  const ref = parseCanonicalPartnerUrl(url)!;
  return {
    number: ref.number,
    node_id: `I_partner_${ref.number}`,
    html_url: url,
    labels: [{ name: "Price: 100 USD" }, { name: "Time: 1h" }],
    state: "open",
    updated_at: updatedAt,
    ...overrides,
  };
}

function harness(issues: Record<string, any>[] = [mirror(1), mirror(2)]) {
  const events: string[] = [];
  const saved: Array<{ plan: CleanupPlan; sha256: string }> = [];
  const deleted: CleanupDeleteTarget[] = [];
  const checked: CleanupDeleteTarget[] = [];
  const reader: CleanupReader = {
    listDirectoryIssues: async () => {
      events.push("read:directory");
      return structuredClone(issues);
    },
    getPartnerIssue: async (ref) => {
      events.push(`read:partner:${ref.number}`);
      return partner(ref.url);
    },
    getDirectoryIssue: async (number) => {
      events.push(`read:keeper:${number}`);
      const issue = issues.find((item) => item.number === number);
      if (!issue) throw Object.assign(new Error("mock not found"), { status: 404 });
      return structuredClone(issue);
    },
  };
  const effects: CleanupEffects = {
    savePlan: (plan, sha256) => { saved.push({ plan: structuredClone(plan), sha256 }); },
    assertCanDelete: async (target) => {
      events.push(`capability:${target.number}`);
      checked.push(target);
    },
    deleteIssue: async (target) => {
      events.push(`delete:${target.number}`);
      deleted.push(target);
    },
  };
  return { issues, reader, effects, events, saved, deleted, checked };
}

describe("cleanup configuration", () => {
  test("defaults to preview and a digest alone never enables apply", () => {
    assert.equal(preview().dryRun, true);
    assert.equal(resolveCleanupOptions(env, ["--approve-plan", "a".repeat(64)]).dryRun, true);
    assert.equal(resolveCleanupOptions(env, ["--approve-plan", ""]).dryRun, true);
  });

  test("requires an exact target and a verified App slug even in preview", () => {
    assert.throws(() => resolveCleanupOptions({ ...env, WRITE_TARGET_REPO: undefined }), /WRITE_TARGET_REPO/);
    assert.throws(() => resolveCleanupOptions({ ...env, WRITE_TARGET_REPO: "devpool-directory/devpool-directory" }), /WRITE_TARGET_REPO/);
    assert.throws(() => resolveCleanupOptions({ ...env, APP_SLUG: undefined }), /APP_SLUG/);
    assert.throws(() => resolveCleanupOptions({ ...env, APP_SLUG: "bm-devpool-directory[bot]" }), /APP_SLUG/);
  });

  test("requires an explicit apply flag and reviewed SHA256; no force or close fallback", () => {
    assert.throws(() => resolveCleanupOptions({ ...env, DRY_RUN: "false" }), /live apply requires/);
    assert.throws(() => resolveCleanupOptions({ ...env, DRY_RUN: "false" }, ["--approve-plan", ""]), /live apply requires/);
    assert.throws(() => resolveCleanupOptions({ ...env, DRY_RUN: "FALSE" }), /DRY_RUN/);
    assert.throws(() => resolveCleanupOptions({ ...env, CLOSE_FALLBACK: "true" }), /CLOSE_FALLBACK/);
    assert.throws(() => resolveCleanupOptions(env, ["--force"]), /supported argument/);
    assert.throws(() => resolveCleanupOptions(env, ["--approve-plan", "not-a-digest"]), /SHA256/);
    assert.equal(apply("a".repeat(64)).dryRun, false);
  });
});

describe("cleanup planning", () => {
  test("preview is read-only and saves an auditable deterministic plan", async () => {
    const h = harness([mirror(7), mirror(2), mirror(4)]);
    const result = await runCleanup(preview(), h.reader, h.effects);
    assert.equal(result.dry, true);
    assert.equal(result.deleted, 0);
    assert.equal(result.plannedDeletes, 2);
    assert.equal(result.plan.groups[0].keep.number, 2);
    assert.deepEqual(result.plan.groups[0].deletes.map((issue) => issue.number), [4, 7]);
    assert.equal(h.saved[0].sha256, cleanupPlanSha256(h.saved[0].plan));
    assert.equal(h.checked.length, 0);
    assert.equal(h.deleted.length, 0);
    h.issues.reverse();
    const next = await buildCleanupPlan(preview(), h.reader);
    assert.equal(cleanupPlanSha256(next), result.planSha256);
  });

  test("only literal canonical issue URLs participate; whitespace and URL-like prose stay untouched", () => {
    assert.equal(parseCanonicalPartnerUrl(sourceUrl)?.number, 23);
    for (const body of [
      `${sourceUrl}\n`, ` ${sourceUrl}`, `${sourceUrl}/`, `See ${sourceUrl}`,
      sourceUrl.replace("github.com", "www.github.com"), sourceUrl.replace("/23", "/0"),
      sourceUrl.replace("/23", "/023"), sourceUrl.replace("/23", "/9007199254740992"),
      sourceUrl.replace("/issues/", "/pull/"), null,
    ]) assert.equal(parseCanonicalPartnerUrl(body), null);
  });

  test("preserves PRs, ordinary issues and recursive directory references", async () => {
    const h = harness([
      mirror(1, sourceUrl, { pull_request: { url: "https://api.github.com/repos/test/repo/pulls/1" } }),
      mirror(2, "An ordinary bug report"),
      mirror(3, `https://github.com/${repository}/issues/1`),
    ]);
    h.reader.getPartnerIssue = async () => { throw new Error("these records must not become partner reads"); };
    const result = await runCleanup(preview(), h.reader, h.effects);
    assert.equal(result.plannedDeletes, 0);
    assert.deepEqual(result.plan.skipped.map((entry) => entry.reason), ["pull-request", "not-a-canonical-mirror", "directory-self-reference"]);
    assert.equal(h.deleted.length, 0);
  });

  test("preserves unpriced mirrors even when duplicate", async () => {
    const h = harness();
    h.reader.getPartnerIssue = async () => partner(sourceUrl, { labels: [{ name: "Pricing: 100 USD" }] });
    const result = await runCleanup(preview(), h.reader, h.effects);
    assert.equal(result.plannedDeletes, 0);
    assert.equal(result.plan.skipped[0].reason, "unpriced-partner-preserved");
    assert.deepEqual(result.plan.skipped[0].numbers, [1, 2]);
  });

  test("preserves whole groups with unexpected or missing authors", async () => {
    for (const user of [{ login: "upstream-app[bot]" }, null]) {
      const h = harness([mirror(1), mirror(2, sourceUrl, { user })]);
      const result = await runCleanup(preview(), h.reader, h.effects);
      assert.equal(result.plannedDeletes, 0);
      assert.equal(result.plan.skipped[0].reason, "unexpected-or-missing-author-preserved");
    }
  });

  test("preserves source PR mirrors and single valid mirrors", async () => {
    const h = harness([mirror(1), mirror(2, otherSourceUrl)]);
    h.reader.getPartnerIssue = async (ref) => ref.number === 24 ? partner(ref.url, { pull_request: {} }) : partner(ref.url);
    const result = await runCleanup(preview(), h.reader, h.effects);
    assert.equal(result.plannedDeletes, 0);
    assert.deepEqual(result.plan.skipped.map((item) => item.reason), ["single-mirror-preserved", "partner-is-a-pull-request"]);
  });

  for (const status of [401, 403, 404, 429, 500, 503]) {
    test(`partner ${status} blocks the entire apply before any mutation`, async () => {
      const h = harness([mirror(1), mirror(2), mirror(3, otherSourceUrl), mirror(4, otherSourceUrl)]);
      const previous = await runCleanup(preview(), h.reader);
      h.reader.getPartnerIssue = async (ref) => {
        if (ref.number === 24) throw Object.assign(new Error("mock read failure"), { status });
        return partner(ref.url);
      };
      await assert.rejects(runCleanup(apply(previous.planSha256), h.reader, h.effects), /unresolved/);
      assert.equal(h.saved[0].plan.unresolved[0].status, status);
      assert.equal(h.saved[0].plan.groups.length, 1);
      assert.equal(h.checked.length, 0);
      assert.equal(h.deleted.length, 0);
    });
  }

  test("failed directory listing still saves a blocked plan and never mutates", async () => {
    const h = harness();
    h.reader.listDirectoryIssues = async () => { throw Object.assign(new Error("mock listing denied"), { status: 403 }); };
    await assert.rejects(runCleanup(preview(), h.reader, h.effects), /unresolved/);
    assert.equal(h.saved[0].plan.unresolved[0].reason, "directory-read-failed");
    assert.equal(h.deleted.length, 0);
  });

  test("foreign identities, repeated pagination entries and malformed partner metadata block apply", async () => {
    const fixtures = [
      [mirror(1), mirror(2, sourceUrl, { html_url: "https://github.com/upstream/repo/issues/2" })],
      [mirror(1), mirror(1)],
      [mirror(1), mirror(2, sourceUrl, { node_id: "I_directory_1" })],
    ];
    for (const issues of fixtures) {
      const h = harness(issues);
      await assert.rejects(runCleanup(preview(), h.reader, h.effects), /unresolved/);
      assert.equal(h.deleted.length, 0);
    }
    const h = harness();
    h.reader.getPartnerIssue = async () => partner(sourceUrl, { html_url: "https://github.com/redirected/project/issues/23" });
    await assert.rejects(runCleanup(preview(), h.reader, h.effects), /unresolved/);
    assert.equal(h.deleted.length, 0);
  });
});

describe("reviewed cleanup apply", () => {
  test("rejects stale approval after a duplicate or source state changed", async () => {
    const h = harness();
    const reviewed = await runCleanup(preview(), h.reader);
    h.issues.push(mirror(3));
    await assert.rejects(runCleanup(apply(reviewed.planSha256), h.reader, h.effects), /differs from the approved SHA256/);
    assert.equal(h.checked.length, 0);
    assert.equal(h.deleted.length, 0);
    h.issues.pop();
    h.reader.getPartnerIssue = async () => partner(sourceUrl, { updated_at: "2026-12-19T07:00:00Z" });
    await assert.rejects(runCleanup(apply(reviewed.planSha256), h.reader, h.effects), /differs from the approved SHA256/);
    assert.equal(h.deleted.length, 0);
  });

  test("rejects changed or missing keeper before any capability check or mutation", async () => {
    const h = harness();
    const reviewed = await runCleanup(preview(), h.reader);
    h.reader.getDirectoryIssue = async () => mirror(1, "Changed into an ordinary issue");
    await assert.rejects(runCleanup(apply(reviewed.planSha256), h.reader, h.effects), /keeper #1 changed/);
    assert.equal(h.checked.length, 0);
    assert.equal(h.deleted.length, 0);
    h.reader.getDirectoryIssue = async () => { throw Object.assign(new Error("keeper disappeared"), { status: 404 }); };
    await assert.rejects(runCleanup(apply(reviewed.planSha256), h.reader, h.effects), /keeper disappeared/);
    assert.equal(h.deleted.length, 0);
  });

  test("preflights every planned deletion before deleting the first item", async () => {
    const h = harness([mirror(1), mirror(2), mirror(3)]);
    const reviewed = await runCleanup(preview(), h.reader);
    h.effects.assertCanDelete = async (target) => {
      h.checked.push(target);
      if (target.number === 3) throw new Error("viewerCanDelete denied");
    };
    await assert.rejects(runCleanup(apply(reviewed.planSha256), h.reader, h.effects), /viewerCanDelete denied/);
    assert.deepEqual(h.checked.map((target) => target.number), [2, 3]);
    assert.equal(h.deleted.length, 0);
  });

  test("approved unchanged plan deletes only newer duplicates after all reads and capability checks", async () => {
    const h = harness([mirror(5), mirror(1), mirror(3), mirror(8, "Preserve this ordinary issue")]);
    const reviewed = await runCleanup(preview(), h.reader);
    h.events.length = 0;
    const result = await runCleanup(apply(reviewed.planSha256), h.reader, h.effects);
    assert.equal(result.deleted, 2);
    assert.deepEqual(h.deleted.map((target) => target.number), [3, 5]);
    assert.deepEqual(h.events, ["read:directory", "read:partner:23", "read:keeper:1", "capability:3", "capability:5", "delete:3", "delete:5"]);
    assert.deepEqual(h.deleted[0], {
      owner: "BogdanMaryniuk", repo: "devpool-directory", number: 3,
      nodeId: "I_directory_3", expectedBody: sourceUrl, expectedUpdatedAt: updatedAt,
    });
  });

  test("a failed verified deletion stops subsequent mutations and has no close fallback", async () => {
    const h = harness([mirror(1), mirror(2), mirror(3)]);
    const reviewed = await runCleanup(preview(), h.reader);
    const attempted: number[] = [];
    h.effects.deleteIssue = async (target) => { attempted.push(target.number); throw new Error("delete-unverified"); };
    await assert.rejects(runCleanup(apply(reviewed.planSha256), h.reader, h.effects), /delete-unverified/);
    assert.deepEqual(attempted, [2]);
    assert.equal(h.deleted.length, 0);
  });

  test("real shared safety helper rejects HTTP 200 GraphQL errors instead of reporting a deletion", async () => {
    const h = harness();
    const reviewed = await runCleanup(preview(), h.reader);
    const requests: string[] = [];
    const client = {
      request: async (_route: string, args: { query: string; variables: { number?: number } }) => {
        requests.push(args.query);
        if (args.query.startsWith("mutation")) return { data: { errors: [{ message: "mock denied" }], data: null } };
        return { data: { data: { repository: { issue: {
          id: "I_directory_2", number: 2, url: `https://github.com/${repository}/issues/2`,
          body: sourceUrl, updatedAt, viewerCanDelete: true,
        } } } } };
      },
      issues: { get: async () => { throw new Error("verification must not run after GraphQL errors"); } },
    };
    h.effects.assertCanDelete = (target) => assertIssueCanDelete(client, target);
    h.effects.deleteIssue = (target) => deleteIssueSafely(client, target);
    const previousGuard = process.env.WRITE_TARGET_REPO;
    process.env.WRITE_TARGET_REPO = repository;
    try {
      await assert.rejects(runCleanup(apply(reviewed.planSha256), h.reader, h.effects), /github-graphql-error/);
      assert.equal(requests.filter((query) => query.startsWith("mutation")).length, 1);
      assert.equal(h.deleted.length, 0);
    } finally {
      if (previousGuard === undefined) delete process.env.WRITE_TARGET_REPO;
      else process.env.WRITE_TARGET_REPO = previousGuard;
    }
  });
});
