import type { Octokit } from "@octokit/rest";
import pLimit from "p-limit";
import type { MirrorState, PartnerIssue, PartnerPullRequest } from "../artifacts/types";
import { fetchIssuesForRepo, fetchPRsForRepo, fetchOwnersAvatars } from "../fetch";
import { fetchIssuesForRepoGQL, fetchPRsForRepoGQL } from "../fetch-graphql";
import { computeMirrorStateEntry } from "../artifacts/state";
import { reconcileMirror, type IndexMap } from "./reconcile";
import { canonicalIssueUrl } from "./identity";

export type SyncResult = {
  issues: PartnerIssue[];
  mirrorState: MirrorState;
  prs: PartnerPullRequest[];
  owners: Array<{ owner: string; type: "User" | "Organization"; avatar_url: string }>;
  twitterDelta: Record<string, string>;
  syncMeta: Record<string, { lastSyncISO: string }>;
};

export async function syncShard(
  octokitWrite: Octokit,
  opts: {
    repos: string[];
    directoryOwner: string;
    directoryRepo: string;
    index?: IndexMap;
    prevSyncMeta?: Record<string, { lastSyncISO?: string }>;
    octokitRead?: Octokit;
  }
): Promise<SyncResult> {
  if (!opts.repos.length || new Set(opts.repos).size !== opts.repos.length || opts.repos.some((repo) => !/^[^/\s]+\/[^/\s]+$/.test(repo))) {
    throw new Error("invalid-shard-repositories");
  }
  const issues: PartnerIssue[] = [];
  const mirrorState: MirrorState = {};
  const prs: PartnerPullRequest[] = [];
  const ownersSet = new Set<string>();
  const twitterDelta: Record<string, string> = {};
  const syncMeta: SyncResult["syncMeta"] = {};
  const index: IndexMap = opts.index ?? {};
  const dryRun = process.env.DRY_RUN !== "false";
  const mirrorsInAggregate = process.env.MIRRORS_IN_AGGREGATE === "true";
  const pool = pLimit(Math.max(1, Number(process.env.SHARD_CONCURRENCY ?? "4")));
  const okRead = opts.octokitRead ?? octokitWrite;

  async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([promise, new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout: " + label)), ms);
      })]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  await Promise.all(opts.repos.map((full) => pool(async () => {
    const startedAt = new Date().toISOString();
    const [owner] = full.split("/");
    ownersSet.add(owner);
    const useGql = process.env.USE_GRAPHQL === "true";
    const timeoutMs = Math.max(30000, Number(process.env.REPO_TIMEOUT_MS ?? "180000"));
    let since: string | undefined;
    if (process.env.FULL_RESYNC !== "true") {
      const previous = opts.prevSyncMeta?.[full]?.lastSyncISO;
      if (previous) {
        const timestamp = Date.parse(previous);
        if (!Number.isFinite(timestamp)) throw new Error("invalid-sync-watermark: " + full);
        const fudge = Math.max(0, Number(process.env.SYNC_SINCE_FUDGE_MINUTES ?? "5"));
        since = new Date(Math.max(0, timestamp - fudge * 60000)).toISOString();
      }
    }
    // Only watermarks committed with a successful aggregate are trusted.
    // An Actions success (including a preview) is not a data checkpoint.
    let fetchedIssues: PartnerIssue[];
    if (useGql) {
      try {
        fetchedIssues = await withTimeout(fetchIssuesForRepoGQL(okRead, full, since), timeoutMs, "issues GQL " + full);
      } catch {
        fetchedIssues = await withTimeout(fetchIssuesForRepo(okRead, full, since), timeoutMs, "issues REST " + full);
      }
    } else {
      fetchedIssues = await withTimeout(fetchIssuesForRepo(okRead, full, since), timeoutMs, "issues REST " + full);
    }
    let fetchedPrs: PartnerPullRequest[];
    if (useGql) {
      try {
        fetchedPrs = await withTimeout(fetchPRsForRepoGQL(okRead, full), timeoutMs, "PRs GQL " + full);
      } catch {
        fetchedPrs = await withTimeout(fetchPRsForRepo(okRead, full), timeoutMs, "PRs REST " + full);
      }
    } else {
      fetchedPrs = await withTimeout(fetchPRsForRepo(okRead, full), timeoutMs, "PRs REST " + full);
    }
    // A failed read throws before any output or new watermark is returned.
    issues.push(...fetchedIssues);
    prs.push(...fetchedPrs);
    syncMeta[full] = { lastSyncISO: startedAt };
  })));

  // No mirror writes until every planned source in the shard has been read.
  for (const issue of issues) {
    if (canonicalIssueUrl(issue.body)) continue;
    const hasPrice = issue.labels.some((label) => /^Price:\s*/.test(label));
    let directory: { number?: number; url?: string } | null = null;
    if (!mirrorsInAggregate && ((issue.state === "open" && hasPrice) || (issue.state === "closed" && index[issue.node_id]))) {
      const result = await reconcileMirror(
        octokitWrite,
        { owner: opts.directoryOwner, repo: opts.directoryRepo },
        { node_id: issue.node_id, title: issue.title, html_url: issue.url, state: issue.state, labels: issue.labels },
        index,
        { dryRun }
      );
      if (result.number > 0) directory = result;
    }
    mirrorState[issue.node_id] = computeMirrorStateEntry(issue, directory);
  }
  const owners = await fetchOwnersAvatars(okRead, ownersSet);
  return { issues, mirrorState, prs, owners, twitterDelta, syncMeta };
}
