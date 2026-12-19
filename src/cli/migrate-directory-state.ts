import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { getOctokitWrite } from "../github/client";
import { requireWriteTarget } from "../github/safety";
import { commitChanges } from "../storage/git";
import { planDirectoryStateMigration } from "../mirror/migrate-state";

export async function migrateDirectoryState(client: any, options: {
  owner: string; repo: string; branch: string; dryRun: boolean; approvedPlanSha256?: string;
  planFile?: string;
}) {
  requireWriteTarget(options.owner, options.repo);
  if (options.branch !== "__STORAGE__") throw new Error("migration-blocked: only __STORAGE__ is allowed");
  const { data: ref } = await client.git.getRef({ owner: options.owner, repo: options.repo, ref: `heads/${options.branch}` });
  const baseSha = ref.object?.sha;
  if (typeof baseSha !== "string" || !/^[a-f0-9]{40}$/.test(baseSha)) {
    throw new Error("migration-blocked: invalid storage baseline");
  }
  async function load(file: string) {
    const { data } = await client.repos.getContent({ owner: options.owner, repo: options.repo, path: file, ref: baseSha });
    if (Array.isArray(data) || data?.encoding !== "base64" || typeof data.content !== "string") {
      throw new Error(`migration-blocked: ${file} is not an inline JSON file`);
    }
    try { return JSON.parse(Buffer.from(data.content, "base64").toString("utf8")); }
    catch (error) { throw new Error(`migration-blocked: invalid JSON in ${file}`, { cause: error }); }
  }
  const [index, mirrorState] = await Promise.all([load("index.json"), load("mirror-state.json")]);
  const result = planDirectoryStateMigration({ ...options, baseSha, index, mirrorState });
  const planFile = options.planFile ?? "directory-migration-plan.json";
  fs.writeFileSync(planFile, JSON.stringify({ ...result.plan, planSha256: result.planSha256, dryRun: options.dryRun }, null, 2) + "\n");
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `plan_sha256=${result.planSha256}\n`);
  console.log(JSON.stringify({ dryRun: options.dryRun, planSha256: result.planSha256, detachedReferences: result.plan.detached.length, changedFiles: result.changes.map(c => c.path) }));
  if (options.dryRun) return result;
  if (!/^[a-f0-9]{64}$/.test(options.approvedPlanSha256 ?? "") || options.approvedPlanSha256 !== result.planSha256) {
    throw new Error("migration-blocked: review the current preview and supply its exact --approve-plan digest");
  }
  if (result.changes.length) {
    await commitChanges(client, options.owner, options.repo, options.branch,
      "fix: detach inherited directory issue references", result.changes, baseSha);
  }
  return result;
}

async function main() {
  const owner = process.env.DIRECTORY_OWNER ?? "";
  const repo = process.env.DIRECTORY_REPO ?? "";
  const branch = process.env.DATA_BRANCH ?? "__STORAGE__";
  const dryRun = process.env.DRY_RUN !== "false";
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== "--approve-plan" || !/^[a-f0-9]{64}$/.test(args[1]))) {
    throw new Error("migration-blocked: expected --approve-plan <64-character sha256>");
  }
  const approvedPlanSha256 = args[1];
  const client = getOctokitWrite();
  await migrateDirectoryState(client, { owner, repo, branch, dryRun, approvedPlanSha256 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
