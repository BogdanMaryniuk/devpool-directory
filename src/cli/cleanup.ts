#!/usr/bin/env -S node --enable-source-maps
import fs from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { getOctokitRead, getOctokitDelete } from "../github/client";
import { requireWriteTarget, assertIssueCanDelete, deleteIssueSafely } from "../github/safety";
import { resolveCleanupOptions, runCleanup } from "../mirror/cleanup";

export async function main() {
  const options = resolveCleanupOptions(process.env, process.argv.slice(2));
  requireWriteTarget(options.owner, options.repo);
  const read = getOctokitRead();
  let deletionClient: ReturnType<typeof getOctokitDelete> | undefined;
  const deletion = () => deletionClient ?? (deletionClient = getOctokitDelete());
  const result = await runCleanup(options, {
    listDirectoryIssues: () => read.paginate(read.issues.listForRepo, {
      owner: options.owner,
      repo: options.repo,
      state: "all",
      sort: "created",
      direction: "asc",
      per_page: 100,
    }),
    getPartnerIssue: async (partner) => (await read.issues.get({
      owner: partner.owner, repo: partner.repo, issue_number: partner.number,
    })).data,
    getDirectoryIssue: async (number) => (await read.issues.get({
      owner: options.owner, repo: options.repo, issue_number: number,
    })).data,
  }, {
    savePlan: (plan, sha256) => {
      fs.writeFileSync("cleanup-plan.json", JSON.stringify({ plan_sha256: sha256, plan }, null, 2) + "\n", { mode: 0o600 });
      const plannedDeletes = plan.groups.reduce((sum, group) => sum + group.deletes.length, 0);
      console.log(JSON.stringify({
        dry: options.dryRun,
        plan_sha256: sha256,
        planned_deletions: plannedDeletes,
        skipped_groups: plan.skipped.length,
        unresolved: plan.unresolved.length,
        plan_file: "cleanup-plan.json",
      }));
      if (process.env.GITHUB_OUTPUT) {
        fs.appendFileSync(process.env.GITHUB_OUTPUT, `plan_sha256=${sha256}\nplanned_deletions=${plannedDeletes}\nunresolved=${plan.unresolved.length}\n`);
      }
    },
    assertCanDelete: (target) => assertIssueCanDelete(deletion(), target),
    deleteIssue: (target) => deleteIssueSafely(deletion(), target),
  });
  console.log(JSON.stringify({
    dry: result.dry,
    plan_sha256: result.planSha256,
    planned_deletions: result.plannedDeletes,
    deleted: result.deleted,
    kept_duplicates_groups: result.plan.groups.length,
    skipped_groups: result.plan.skipped.length,
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Cleanup failed");
    process.exitCode = 1;
  });
}
