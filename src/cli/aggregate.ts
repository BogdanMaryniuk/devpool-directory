#!/usr/bin/env -S node --enable-source-maps
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { Octokit } from "@octokit/rest";
import { mergeIssues, mergePRs, computeStatistics } from "../artifacts/merge";
import { writeJson } from "../artifacts/write";
import { ensureBranch, commitChanges } from "../storage/git";
import { loadArtifact } from "../storage/load";
import { computeMirrorStateEntry } from "../artifacts/state";
import { reconcileMirror, resolveMirrorReference, listMatchingMirrors, deleteMatchingMirror, type IndexMap, type MirrorAction } from "../mirror/reconcile";
import { canonicalIssueUrl, isTargetMirrorReference, sameIssueUrl, type DirectoryTarget, type MirrorReference } from "../mirror/identity";
import { getOctokitDelete, getOctokitWrite } from "../github/client";
import { requireWriteTarget } from "../github/safety";

type RunContext = { target: string; runId: string | null; commitSha: string | null; storageSha: string | null };
const outputKinds = ["issues", "prs", "mirror-state", "owners", "twitter-delta", "sync-meta"] as const;

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function assertRecord(value: unknown, name: string): asserts value is Record<string, any> {
  if (!isRecord(value)) throw new Error("invalid-artifact-object: " + name);
}
function equalStrings(a: string[], b: string[]): boolean {
  return a.length === b.length && JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
}
function readJsonFile(file: string) {
  if (!fs.lstatSync(file).isFile()) throw new Error("artifact-not-a-file: " + file);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
function validateIssue(issue: any) {
  if (!issue || typeof issue.node_id !== "string" || !issue.node_id || !Number.isSafeInteger(issue.number) || issue.number <= 0 ||
      typeof issue.owner !== "string" || typeof issue.repo !== "string" || typeof issue.title !== "string" ||
      !sameIssueUrl(issue.url, `https://github.com/${issue.owner}/${issue.repo}/issues/${issue.number}`) ||
      !["open", "closed"].includes(issue.state) || !Array.isArray(issue.labels) || issue.labels.some((label: any) => typeof label !== "string") ||
      !Array.isArray(issue.assignees) || issue.assignees.some((name: any) => typeof name !== "string")) {
    throw new Error("invalid-partner-issue: refusing to reconcile incomplete source data");
  }
}

/** Validate the complete plan and every shard before reading state or writing. */
export function loadShardArtifacts(shardsDir: string, context: RunContext) {
  const plan = readJsonFile(path.join(shardsDir, "plan", "plan.json"));
  if (plan.schemaVersion !== 1 || !Array.isArray(plan.matrix?.include) || !plan.matrix.include.length ||
      Object.entries(context).some(([key, value]) => plan[key] !== value)) {
    throw new Error("aggregate-plan-context-mismatch");
  }
  const planned = new Map<number, string[]>();
  const plannedRepos = new Set<string>();
  for (const shard of plan.matrix.include) {
    if (!Number.isSafeInteger(shard?.shard_id) || shard.shard_id < 0 || planned.has(shard.shard_id) || !Array.isArray(shard.repos) || !shard.repos.length) throw new Error("invalid-plan-shard");
    for (const repo of shard.repos) {
      if (typeof repo !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(repo) || plannedRepos.has(repo)) throw new Error("invalid-or-repeated-plan-repository");
      plannedRepos.add(repo);
    }
    planned.set(shard.shard_id, shard.repos);
  }
  const actual = fs.readdirSync(shardsDir).filter((entry) => entry.startsWith("shard-"));
  const expected = [...planned.keys()].map((id) => "shard-" + id);
  if (!equalStrings(actual, expected)) throw new Error("incomplete-shards: downloaded shard IDs do not match the plan");
  const issueChunks: any[][] = [];
  const prChunks: any[][] = [];
  const mirrorChunks: Record<string, any>[] = [];
  const ownerChunks: any[][] = [];
  const syncChunks: Record<string, any>[] = [];
  const twitterDeltas: Record<string, any>[] = [];
  for (const [id, repos] of planned) {
    const directory = path.join(shardsDir, "shard-" + id);
    if (!fs.lstatSync(directory).isDirectory()) throw new Error("invalid-shard-directory");
    const files = outputKinds.map((kind) => `shard-${id}-${kind}.json`);
    const manifestFile = `shard-${id}-manifest.json`;
    if (!equalStrings(fs.readdirSync(directory), [...files, manifestFile])) throw new Error("incomplete-shard-files: " + id);
    const manifest = readJsonFile(path.join(directory, manifestFile));
    if (manifest.schemaVersion !== 1 || manifest.shard_id !== id || !Array.isArray(manifest.repos) || !equalStrings(manifest.repos, repos) ||
        !Array.isArray(manifest.files) || !equalStrings(manifest.files, files) || Object.entries(context).some(([key, value]) => manifest[key] !== value)) {
      throw new Error("shard-manifest-mismatch: " + id);
    }
    const [issues, prs, mirrors, owners, twitter, metadata] = files.map((name) => readJsonFile(path.join(directory, name)));
    if (!Array.isArray(issues) || !Array.isArray(prs) || !Array.isArray(owners)) throw new Error("invalid-shard-array: " + id);
    assertRecord(mirrors, "mirror-state");
    assertRecord(twitter, "twitter-delta");
    assertRecord(metadata, "sync-meta");
    if (!equalStrings(Object.keys(metadata), repos)) throw new Error("incomplete-shard-repositories: " + id);
    for (const repo of repos) {
      if (!metadata[repo] || typeof metadata[repo].lastSyncISO !== "string" || !Number.isFinite(Date.parse(metadata[repo].lastSyncISO))) throw new Error("invalid-shard-watermark: " + repo);
    }
    for (const issue of issues) {
      validateIssue(issue);
      if (!repos.includes(`${issue.owner}/${issue.repo}`)) throw new Error("unexpected-shard-source");
    }
    for (const pr of prs) {
      if (!pr || !repos.includes(`${pr.owner}/${pr.repo}`) || !Number.isSafeInteger(pr.number) || pr.number <= 0) throw new Error("invalid-shard-pull-request");
    }
    issueChunks.push(issues); prChunks.push(prs); mirrorChunks.push(mirrors); ownerChunks.push(owners); syncChunks.push(metadata); twitterDeltas.push(twitter);
  }
  return { plan, plannedRepos, shardIdSet: new Set(planned.keys()), issueChunks, prChunks, mirrorChunks, ownerChunks, syncChunks, twitterDeltas };
}

/** Drop only invalid directory links; preserve source records and their metadata. */
export function prepareMirrorReferences(directory: DirectoryTarget, oldIndex: Record<string, any>, oldMirrors: Record<string, any>, issues: Record<string, any>) {
  const index: IndexMap = {};
  const mirrors: Record<string, any> = {};
  const actions: MirrorAction[] = [];
  function adopt(node: string, ref: MirrorReference) {
    const url = canonicalIssueUrl(ref.url);
    if (!url || !Number.isSafeInteger(ref.number) || ref.number <= 0 || Number(url.split("/").at(-1)) !== ref.number) throw new Error("malformed-mirror-reference: " + node);
    if (!isTargetMirrorReference(ref, directory)) {
      actions.push({ action: "discard-foreign-reference", partnerNodeId: node, partnerUrl: issues[node]?.url ?? "", previous: ref });
      return false;
    }
    if (index[node] && !sameIssueUrl(index[node].url, ref.url)) throw new Error("inconsistent-local-mirror-references: " + node);
    index[node] = { number: ref.number, url: ref.url };
    return true;
  }
  for (const [node, raw] of Object.entries(oldIndex)) {
    assertRecord(raw, "index entry");
    adopt(node, { number: raw.number, url: raw.url });
  }
  for (const [node, value] of Object.entries(oldMirrors)) {
    assertRecord(value, "mirror-state entry");
    mirrors[node] = { ...value };
    if (value.directory_issue_number !== undefined || value.directory_issue_url !== undefined) {
      const valid = adopt(node, { number: value.directory_issue_number, url: value.directory_issue_url });
      if (!valid) {
        delete mirrors[node].directory_issue_number;
        delete mirrors[node].directory_issue_url;
      }
    }
  }
  return { index, mirrors, actions };
}

export async function aggregate(options: { workingDirectory?: string; octokit?: Octokit; deletionClient?: Octokit } = {}) {
  const cwd = options.workingDirectory ?? process.cwd();
  const owner = process.env.DIRECTORY_OWNER ?? "";
  const repo = process.env.DIRECTORY_REPO ?? "";
  if (!owner || !repo) throw new Error("directory-target-required");
  const directory = { owner, repo };
  const target = `${owner}/${repo}`;
  const branch = process.env.DATA_BRANCH ?? "__STORAGE__";
  const dry = process.env.DRY_RUN !== "false";
  const allowDeletions = process.env.ALLOW_MATRIX_DELETIONS === "true";
  if (!dry) requireWriteTarget(owner, repo);
  const context: RunContext = { target, runId: process.env.GITHUB_RUN_ID ?? null, commitSha: process.env.GITHUB_SHA ?? null, storageSha: process.env.STORAGE_SNAPSHOT_SHA ?? null };
  const { plannedRepos, shardIdSet, issueChunks, prChunks, ownerChunks, syncChunks, twitterDeltas } = loadShardArtifacts(path.join(cwd, "shards"), context);
  const octokit = options.octokit ?? getOctokitWrite();
  let storageSha: string | null = null;
  try {
    storageSha = (await octokit.git.getRef({ owner, repo, ref: `heads/${branch}` })).data.object.sha;
  } catch (error: any) {
    if ((error?.status ?? error?.response?.status) !== 404) throw error;
  }
  if (process.env.STORAGE_SNAPSHOT_SHA !== undefined && (process.env.STORAGE_SNAPSHOT_SHA || null) !== storageSha) {
    throw new Error("storage-snapshot-changed: create a new plan");
  }
  async function previous<T>(name: string, fallback: T): Promise<T> {
    if (storageSha === null) return fallback;
    return (await loadArtifact<T>(octokit, owner, repo, name, storageSha)) ?? fallback;
  }
  // Read every durable input before the first issue mutation. A denied, corrupt
  // or truncated read must never replace existing datasets with empty objects.
  const [ownersPrev, issuesMap, mirrorPrev, indexPrev, syncPrev, twitterMap, lifetimeMap, prsPrev] = await Promise.all([
    previous<any[]>("owners-avatars.json", []),
    previous<Record<string, any>>("issues-map.json", {}),
    previous<Record<string, any>>("mirror-state.json", {}),
    previous<Record<string, any>>("index.json", {}),
    previous<{ perRepo: Record<string, any> }>("sync-metadata.json", { perRepo: {} }),
    previous<Record<string, string>>("twitter-map.json", {}),
    previous<Record<string, number>>("lifetime-map.json", {}),
    previous<any[]>("partner-pull-requests.json", [])
  ]);
  if (!Array.isArray(ownersPrev) || !Array.isArray(prsPrev)) throw new Error("invalid-prior-storage-array");
  for (const [name, value] of Object.entries({ issuesMap, mirrorPrev, indexPrev, twitterMap, lifetimeMap })) assertRecord(value, name);
  assertRecord(syncPrev?.perRepo, "sync-metadata.perRepo");
  const issues = mergeIssues(issueChunks);
  const freshlyReadNodes = new Set(issues.map((issue) => issue.node_id));
  for (const issue of issues) issuesMap[issue.node_id] = issue;
  const allIssues = Object.values(issuesMap);
  for (const issue of allIssues) validateIssue(issue);
  // A bounded recovery run preserves PR data for sources outside this plan.
  const prs = mergePRs([prsPrev.filter((pr) => !plannedRepos.has(`${pr.owner}/${pr.repo}`)), ...prChunks]);
  const ownersMap = new Map(ownersPrev.map((entry) => [entry.owner, entry]));
  for (const chunk of ownerChunks) for (const entry of chunk) ownersMap.set(entry.owner, entry);
  const owners = [...ownersMap.values()].sort((a, b) => a.owner.localeCompare(b.owner));
  const syncMeta = { perRepo: { ...syncPrev.perRepo } };
  for (const chunk of syncChunks) Object.assign(syncMeta.perRepo, chunk);

  const issuesOpenPricedFromMap = allIssues.filter((issue) => issue.state === "open" && issue.labels.some((label: string) => /^Price:\s*/.test(label)));
  const issuesOpenUnpricedFromMap = allIssues.filter((issue) => issue.state === "open" && !issue.labels.some((label: string) => /^Price:\s*/.test(label)));
  const mirrorForStats: Record<string, any> = {};
  for (const issue of allIssues) mirrorForStats[issue.node_id] = computeMirrorStateEntry(issue, null);
  const stats = computeStatistics(issuesOpenPricedFromMap, mirrorForStats);
  const prepared = prepareMirrorReferences(directory, indexPrev, mirrorPrev, issuesMap);
  const indexBuilt = prepared.index;
  const mirrorStateNew = prepared.mirrors;
  const migration = { schemaVersion: 1, target, sourceStorageSha: storageSha, dryRun: dry, status: "planned", actions: prepared.actions };
  const outDir = path.join(cwd, "out-agg");
  writeJson(outDir, "mirror-migration-plan.json", migration);
  const onAction = (action: MirrorAction) => { migration.actions.push(action); };
  let duplicatesDeleted = 0;
  let duplicatesPlanned = 0;
  try {
    for (const issue of allIssues) {
      // Keep historical/excluded source records, but do not mutate their mirrors
      // from a plan that did not fetch that repository.
      if (!freshlyReadNodes.has(issue.node_id) || !plannedRepos.has(`${issue.owner}/${issue.repo}`) || canonicalIssueUrl(issue.body)) continue;
      const hasPrice = issue.labels.some((label: string) => /^Price:\s*/.test(label));
      const hadReference = Boolean(indexPrev[issue.node_id] || mirrorPrev[issue.node_id]?.directory_issue_number || indexBuilt[issue.node_id]);
      const identity = { node_id: issue.node_id, html_url: issue.url };
      let reference: MirrorReference | null = null;
      if ((issue.state === "open" && hasPrice) || (issue.state === "closed" && hadReference)) {
        const result = await reconcileMirror(octokit, directory, { ...identity, title: issue.title, state: issue.state, labels: issue.labels }, indexBuilt,
          { dryRun: dry, onAction, deletionClient: options.deletionClient });
        if (result.number > 0) reference = result;
      } else if (!hasPrice && hadReference) {
        const existing = await resolveMirrorReference(octokit, directory, identity, indexBuilt, onAction);
        if (existing) {
          onAction({ action: allowDeletions ? "delete-unpriced" : "defer-unpriced-deletion", partnerNodeId: issue.node_id, partnerUrl: issue.url, mirror: { number: existing.number, url: existing.url } });
          if (allowDeletions) {
            if (!dry) await deleteMatchingMirror(octokit, options.deletionClient ?? getOctokitDelete(), directory, existing, issue.url);
            delete indexBuilt[issue.node_id];
          } else {
            reference = { number: existing.number, url: existing.url };
          }
        } else {
          delete indexBuilt[issue.node_id];
        }
      }
      mirrorStateNew[issue.node_id] = computeMirrorStateEntry(issue, reference);
    }
    if (process.env.FINAL_DEDUP === "true") {
      for (const issue of issuesOpenPricedFromMap) {
        if (!freshlyReadNodes.has(issue.node_id) || !plannedRepos.has(`${issue.owner}/${issue.repo}`) || canonicalIssueUrl(issue.body)) continue;
        const matches = await listMatchingMirrors(octokit, directory, issue.url);
        if (!matches.length) continue;
        const kept = { number: matches[0].number, url: matches[0].url };
        indexBuilt[issue.node_id] = kept;
        mirrorStateNew[issue.node_id] = computeMirrorStateEntry(issue, kept);
        for (const duplicate of matches.slice(1)) {
          duplicatesPlanned++;
          onAction({ action: allowDeletions ? "delete-duplicate" : "defer-duplicate-deletion", partnerNodeId: issue.node_id, partnerUrl: issue.url, mirror: { number: duplicate.number, url: duplicate.url } });
          if (!dry && allowDeletions) {
            await deleteMatchingMirror(octokit, options.deletionClient ?? getOctokitDelete(), directory, duplicate, issue.url);
            duplicatesDeleted++;
          }
        }
      }
    }
    migration.status = dry ? "preview" : migration.actions.some((action) => action.action.startsWith("defer-")) ? "reconciled-with-deferred-deletions" : "reconciled";
  } catch (error) {
    migration.status = "failed";
    throw error;
  } finally {
    writeJson(outDir, "mirror-migration-plan.json", migration);
  }

  let tweetsCreated = 0;
  let tweetsDeleted = 0;
  for (const delta of twitterDeltas) {
    if (delta.creates || delta.deletes) {
      const creates = delta.creates ?? {};
      const deletes = delta.deletes ?? [];
      assertRecord(creates, "twitter creates");
      if (!Array.isArray(deletes)) throw new Error("invalid-twitter-deletes");
      Object.assign(twitterMap, creates);
      for (const id of deletes) delete twitterMap[id];
      tweetsCreated += Object.keys(creates).length;
      tweetsDeleted += deletes.length;
    } else {
      Object.assign(twitterMap, delta);
    }
  }
  const parsePrice = (labels: string[]) => {
    const raw = labels.find((label) => /^Price:\s*/.test(label));
    const amount = raw ? parseInt(raw.replace(/[^0-9]/g, ""), 10) : 0;
    return Number.isFinite(amount) ? amount : 0;
  };
  for (const issue of issues) lifetimeMap[issue.node_id] = issue.state === "closed" && issue.state_reason !== "not_planned" ? parsePrice(issue.labels) : 0;
  const completed = Object.values(lifetimeMap);
  (stats as any).lifetime = {
    rewardsCompletedUSD: completed.reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0),
    tasksCompletedPriced: completed.filter((value) => Number.isFinite(value) && value > 0).length,
    tasksCompletedAll: allIssues.filter((issue) => issue.state === "closed" && issue.state_reason !== "not_planned").length
  };
  (stats as any).projects = {
    openPriced: new Set(issuesOpenPricedFromMap.map((issue) => `${issue.owner}/${issue.repo}`)).size,
    any: new Set(allIssues.map((issue) => `${issue.owner}/${issue.repo}`)).size,
    closedAny: new Set(allIssues.filter((issue) => issue.state === "closed").map((issue) => `${issue.owner}/${issue.repo}`)).size
  };
  (stats as any).breakdown = {
    openPricedUSD: stats.rewards.total, openPricedCount: issuesOpenPricedFromMap.length,
    availableUSD: stats.rewards.notAssigned, availableCount: stats.tasks.notAssigned,
    ongoingUSD: stats.rewards.assigned, ongoingCount: stats.tasks.assigned
  };
  const artifacts: Record<string, unknown> = {
    "partner-open-issues.json": issuesOpenPricedFromMap, "partner-open-proposals.json": issuesOpenUnpricedFromMap,
    "partner-pull-requests.json": prs, "owners-avatars.json": owners, "mirror-state.json": mirrorStateNew,
    "statistics.json": stats, "sync-metadata.json": syncMeta, "twitter-map.json": twitterMap, "index.json": indexBuilt,
    "issues-map.json": issuesMap, "lifetime-map.json": lifetimeMap, "mirror-migration-plan.json": migration
  };
  for (const [name, value] of Object.entries(artifacts)) writeJson(outDir, name, value);
  // Generate a concise README for the data branch (__STORAGE__) to help integrators
  const storageReadme = `# DevPool Directory — Data Branch (__STORAGE__)

This branch is an artifacts-only branch for UIs and services. Files are updated atomically per run.

How to fetch (Contents API):
- GET /repos/{owner}/{repo}/contents/{path}?ref=__STORAGE__
- Use ETag/If-None-Match to avoid re-downloading unchanged files.
- Poll summary.json first; if unchanged, skip other reads.

Primary artifacts:
- partner-open-issues.json — Open + priced partner issues (Price: label).
- partner-open-proposals.json — Open partner issues without Price: ("proposals").
- mirror-state.json — node_id -> mirror linkage + assignment flags.
- index.json — node_id -> { number, url } for directory issues.
- statistics.json — Aggregate counts + lifetime rollups.
- owners-avatars.json — { owner, type, avatar_url }[] for badges.
- partner-pull-requests.json — Partner PRs (state=all).
- twitter-map.json — node_id -> tweetId.
- issues-map.json — Persistent map of all known issues (state=all). Large.
- lifetime-map.json — node_id -> closed priced amount (for totals).
- sync-metadata.json — Per-repo since/etag hints.
- summary.json — Run summary and list of committed files.

Notes:
- Price label standard is "Price:" only. The legacy "Pricing:" prefix is deprecated and treated as unpriced.
- Array order is not guaranteed; sort client-side as needed.
- Identity key is GitHub GraphQL node_id.
`;
  try { fs.writeFileSync(path.join(outDir, "README.md"), storageReadme); } catch {}

  const summary = {
    reposProcessed: plannedRepos.size, shards: shardIdSet.size,
    issuesOpen: allIssues.filter((issue) => issue.state === "open").length,
    issuesOpenPriced: issuesOpenPricedFromMap.length, issuesOpenUnpriced: issuesOpenUnpricedFromMap.length,
    issuesClosed: allIssues.filter((issue) => issue.state === "closed").length,
    prs: prs.length, mirrors: Object.keys(indexBuilt).length, sourceRecords: allIssues.length,
    freshSourceRecords: freshlyReadNodes.size, cachedSourceRecords: allIssues.length - freshlyReadNodes.size, owners: owners.length,
    tweetsCreated, tweetsDeleted, duplicatesDeleted, duplicatesPlanned,
    deferredDeletions: new Set(migration.actions.filter((action) => action.action.startsWith("defer-")).map((action) => action.mirror?.url)).size,
    dryRun: dry, target, sourceStorageSha: storageSha,
    committedFiles: [...Object.keys(artifacts), "summary.json", "README.md"]
  };
  writeJson(outDir, "summary.json", summary);
  if (dry) return summary;

  const baseSha = await ensureBranch(octokit, owner, repo, branch);
  if (storageSha !== null && baseSha !== storageSha) throw new Error("storage-snapshot-changed: rebuild before committing");
  const changes = Object.entries(artifacts).map(([name, value]) => ({ path: name, content: JSON.stringify(value) }));
  changes.push({ path: "summary.json", content: JSON.stringify(summary) }, { path: "README.md", content: storageReadme });
  await commitChanges(octokit, owner, repo, branch, "sync: update artifacts", changes, baseSha);
  return summary;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  aggregate().catch((error) => {
    console.error(error instanceof Error ? error.message : "Aggregate failed");
    process.exitCode = 1;
  });
}
