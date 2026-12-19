# DevPool Directory — repository agent guidelines

## Recovery scope

This fork targets **BogdanMaryniuk/devpool-directory**, default branch `development`, data branch `__STORAGE__`. The current operational runbook is `docs/github-app-recovery.md`.

Preserve the user's session authorization boundaries. Never request or publish private keys, tokens or secret values in chat, commits, artifacts or logs. Do not turn a preview into a live operation implicitly.

## Credentials and write guards

- Issue creates/updates and data commits use the installation GitHub App token in `GITHUB_TOKEN`. Workflows verify its actual slug against `APP_SLUG`; expected issue author is `${APP_SLUG}[bot]` with GitHub user type `Bot`.
- `WRITE_TARGET_REPO` must equal the intended `owner/repo` before every live write. Never reinterpret an issue number from another repository as a local ID.
- Readers use `READ_TOKEN`, then `GITHUB_TOKEN`, then anonymous access. `GH_TOKEN` is only the GitHub CLI variable in explicitly scoped shell steps, not an implicit TypeScript client credential.
- Deletion uses the App token by default. A separate `DELETE_TOKEN` may be explicitly selected for reviewed local maintenance, but permission failures never trigger a credential switch or privilege expansion.
- App installation is restricted to this repository. Matrix requires Issues write and Contents write; Cleanup requires only Issues write; the storage migration requires only Contents write. Metadata read is implicit. Do not add Administration, Workflows or organization/account permissions to repair an unexplained denial.

## Recovery workflow behavior

- Matrix and Cleanup default to preview. Adding App credentials does not authorize writes.
- Matrix manual apply requires `ALLOW_LIVE_SYNC=true`, `mode=apply`, the exact target confirmation and the reviewed development ref. Scheduled writes additionally require `ALLOW_SCHEDULED_SYNC=true`.
- Shards are read-only. Every planned shard must complete before aggregate writes; missing output, failed partner access or mismatched manifests block the run.
- Cleanup live apply requires the exact SHA256 of a reviewed plan, explicit apply mode and the live gate. Push creates a preview only.
- Matrix, Cleanup and the storage migration share a non-cancelling writer concurrency group.
- Author enforcement and unauthorized sweeps validate and report. They do not automatically delete user issues or unfamiliar App mirrors.
- Twitter actions and Matrix hard deletion remain disabled in recovery workflows, including post-create deduplication and unpriced mirrors. Report such candidates for separate review.
- Legacy manual maintenance workflows are outside this recovery path. Review their target, credentials and current contracts before dispatching them.

## Identity and data preservation

- Mirror identity is the canonical partner issue URL in its body. Verify repository, issue number, body and expected App author before changing a candidate.
- A complete repository listing is required to establish that a mirror is absent; Search or a fixed recent-page window is insufficient.
- Retain historical partner records, lifetime data and Git history. The reviewed migration removes only foreign directory references from `index.json` and `mirror-state.json`.
- Pin durable state reads to one storage commit. Reject corrupt or denied reads. Reject concurrent storage changes instead of rebasing stale generated files over them.
- Advance watermarks only with a successful committed aggregate. A successful preview is not a checkpoint.
- Closed `not_planned` source transitions must not leave a stale open mirror or count as a completed priced reward.

## Deletion

- Keep the oldest verified App mirror when deleting reviewed duplicates. Do not delete PRs, ordinary issue bodies, unfamiliar authors or ambiguous partner groups.
- HTTP 401/403/404/429/5xx from a partner read is unresolved evidence, not deletion authorization.
- Check `viewerCanDelete` using the actual deletion credential on every candidate, verify GraphQL payloads even after HTTP 200, then verify the issue is absent after a successful mutation.
- Revalidate candidate body and update timestamp. Stop if the approved plan or candidate changed.
- Never close duplicates as a fallback. Closing a genuine mirror to reflect a closed partner issue is a separate status synchronization operation.
- Do not broaden App privileges merely because issue deletion is unavailable. Record the capability gap and keep deletion blocked.

## Validation

- Use `bun install --frozen-lockfile --ignore-scripts`, `npm run test:recovery`, and `npm run build` for isolated recovery verification.
- Recovery tests use mock clients and must not call GitHub or Twitter.
- Do not run legacy integration tests casually: some create remote issues. Their external writes require applicable session authorization.
- Keep the AI-Defender core security workflow enabled. Do not silence a finding by disabling the gate.

## Historical incident

In October 2025, stale indexes, Search latency and concurrent writers produced duplicate mirrors. The recovery retains the lessons: complete identity checks, serialized writes, explicit preview/apply separation, verified hard deletion and no close fallback. Older instructions naming `devpool-directory-superintendent[bot]`, allowing implicit owner-PAT fallback, or deleting automatically on push described the upstream deployment and are not the operational contract of this fork.
