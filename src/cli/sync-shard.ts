#!/usr/bin/env -S node --enable-source-maps
import { getOctokitRead, getOctokitWrite } from "../github/client";
import { syncShard } from "../mirror/sync";
import { writeJson } from "../artifacts/write";
import fs from "node:fs";
import { getTwitterClient } from "../twitter/client";
import { postTweet, deleteTweet } from "../twitter/lifecycle";
import process from "node:process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export async function runShard() {
  const shardArgIndex = process.argv.indexOf("--shard");
  let shardId = 0;
  if (shardArgIndex !== -1) {
    const shardValue = process.argv[shardArgIndex + 1];
    if (shardValue === undefined || !Number.isSafeInteger(Number(shardValue)) || Number(shardValue) < 0) {
      throw new Error("--shard must be a non-negative integer");
    }
    shardId = Number(shardValue);
  }
  const outDir = `out`;

  const directoryOwner = process.env.DIRECTORY_OWNER ?? "";
  const directoryRepo = process.env.DIRECTORY_REPO ?? "";

  // Load plan.json (downloaded from artifacts in workflow)
  const plan = JSON.parse(fs.readFileSync("plan.json", "utf8"));
  const entries = (plan?.matrix?.include ?? []).filter((entry: any) => entry.shard_id === shardId);
  if (entries.length !== 1 || !Array.isArray(entries[0].repos) || !entries[0].repos.length) throw new Error("shard is absent or empty in plan");
  const repos: string[] = entries[0].repos;
  const target = `${directoryOwner}/${directoryRepo}`;
  if (plan.target !== target || plan.runId !== (process.env.GITHUB_RUN_ID ?? null) || plan.commitSha !== (process.env.GITHUB_SHA ?? null) || plan.storageSha !== (process.env.STORAGE_SNAPSHOT_SHA ?? null)) {
    throw new Error("shard-plan-context-mismatch");
  }
  fs.mkdirSync(outDir, { recursive: true });
  for (const file of fs.readdirSync(outDir)) {
    if (file.startsWith(`shard-${shardId}-`) && file.endsWith(".json")) fs.rmSync(path.join(outDir, file));
  }

  const octokitWrite = getOctokitWrite();
  const octokitRead = getOctokitRead();
  // Optional inputs provided by plan job
  const indexPath = "index.json";
  const twitterMapPath = "twitter-map.json";
  const syncMetaInPath = "sync-metadata.json";

  function readOptionalJson<T>(p: string, fallback: T): T {
    if (!fs.existsSync(p)) return fallback;
    return JSON.parse(fs.readFileSync(p, "utf8")) as T;
  }

  const index = readOptionalJson<Record<string, { number: number; url: string }>>(indexPath, {});
  const syncMetaIn = readOptionalJson<{ perRepo: Record<string, { lastSyncISO?: string }> }>(syncMetaInPath, { perRepo: {} });
  const twitterMap = readOptionalJson<Record<string, string>>(twitterMapPath, {});
  if (!index || Array.isArray(index) || !syncMetaIn?.perRepo || !twitterMap || Array.isArray(twitterMap)) throw new Error("invalid-prior-shard-artifacts");

  // Cold-start guard: if the persistent issues map is absent in the workspace,
  // force a full resync to bootstrap the dataset instead of doing incremental
  // "since" queries that can return nothing and keep artifacts empty.
  // Also allow manual override via FORCE_FULL_RESYNC=true.
  const issuesMapPath = "issues-map.json";
  if (fs.existsSync(issuesMapPath)) {
    const issuesMap = readOptionalJson<Record<string, unknown>>(issuesMapPath, {});
    if (!issuesMap || Array.isArray(issuesMap)) throw new Error("invalid-issues-map");
  }
  const shouldForceFullResync = process.env.FORCE_FULL_RESYNC === "true" || !fs.existsSync(issuesMapPath);
  if (shouldForceFullResync) {
    process.env.FULL_RESYNC = "true";
    console.error("[sync-shard] Forcing FULL_RESYNC (missing issues-map.json or override enabled)");
  }

  const res = await syncShard(
    octokitWrite,
    { repos, directoryOwner, directoryRepo, index, prevSyncMeta: syncMetaIn.perRepo, octokitRead }
  );

  // Twitter lifecycle: compute deltas using current state vs twitterMap
  const tweetOnCreate = process.env.TWEET_ON_CREATE === "true";
  const deleteOnComplete = process.env.DELETE_TWEET_ON_COMPLETE === "true";
  const dryRun = process.env.DRY_RUN !== "false";
  const client = !dryRun && (tweetOnCreate || deleteOnComplete) ? getTwitterClient() : undefined;
  const creates: Record<string, string> = {};
  const deletes: string[] = [];

  for (const issue of res.issues) {
    const nodeId = issue.node_id;
    const priceLabel = issue.labels.find((l) => /^Price:/.test(l));
    const timeLabel = issue.labels.find((l) => l.startsWith("Time:"));
    const text = priceLabel ? `${priceLabel.replace(/^Price:\s*/, "")} for ${timeLabel?.replace(/^Time:\s*/, "") ?? "this task"}\n\n${issue.url}` : null;

    if (issue.state === "open" && tweetOnCreate && text && !twitterMap[nodeId]) {
      if (!dryRun) {
        const id = await postTweet(client, text);
        if (id) creates[nodeId] = id;
      }
    }
    if (issue.state === "closed" && deleteOnComplete && twitterMap[nodeId]) {
      if (!dryRun) {
        const ok = await deleteTweet(client, twitterMap[nodeId]);
        if (ok) deletes.push(nodeId);
      }
    }
  }

  writeJson(outDir, `shard-${shardId}-issues.json`, res.issues);
  writeJson(outDir, `shard-${shardId}-prs.json`, res.prs);
  writeJson(outDir, `shard-${shardId}-mirror-state.json`, res.mirrorState);
  writeJson(outDir, `shard-${shardId}-owners.json`, res.owners);
  // Prefer structured delta with creates/deletes
  const twitterDelta = Object.keys(creates).length || deletes.length ? { creates, deletes } : {};
  writeJson(outDir, `shard-${shardId}-twitter-delta.json`, twitterDelta);
  writeJson(outDir, `shard-${shardId}-sync-meta.json`, res.syncMeta);
  // Publish completion last. The aggregate rejects partial/old shard artifacts.
  writeJson(outDir, `shard-${shardId}-manifest.json`, {
    schemaVersion: 1,
    shard_id: shardId,
    repos,
    target,
    runId: process.env.GITHUB_RUN_ID ?? null,
    commitSha: process.env.GITHUB_SHA ?? null,
    storageSha: process.env.STORAGE_SNAPSHOT_SHA ?? null,
    fullResync: process.env.FULL_RESYNC === "true",
    files: ["issues", "prs", "mirror-state", "owners", "twitter-delta", "sync-meta"].map((kind) => `shard-${shardId}-${kind}.json`)
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runShard().catch((error) => {
    console.error(error instanceof Error ? error.message : "Shard failed");
    process.exitCode = 1;
  });
}
