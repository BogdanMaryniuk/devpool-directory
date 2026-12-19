import { Octokit } from "@octokit/rest";
import { env } from "../config/load";

// Read credentials are deliberately separate from deletion credentials.
// GH_TOKEN remains available to legacy shell workflows, not these API clients.
export function getOctokitRead(): Octokit {
  const pat = env("READ_TOKEN", false);
  if (pat) return new Octokit({ auth: pat, request: { retries: 0 } });
  const gh = env("GITHUB_TOKEN", false);
  if (gh) return new Octokit({ auth: gh, request: { retries: 0 } });
  return new Octokit({ request: { retries: 0 } });
}

// Workflows verify the minted App slug against APP_SLUG before any write.
// Never use a read or legacy GH_TOKEN credential for creates/updates.
export function getOctokitWrite(): Octokit {
  const app = env("GITHUB_TOKEN", true)!; // required
  return new Octokit({ auth: app, request: { retries: 0 } });
}

// Backwards-compat alias: treat getOctokit() as read client.
export const getOctokit = getOctokitRead;

// An explicitly selected DELETE_TOKEN is only for reviewed deletion runs.
// Otherwise use the App token; permission failures never trigger a token switch.
export function getOctokitDelete(): Octokit {
  const pat = env("DELETE_TOKEN", false);
  if (pat) return new Octokit({ auth: pat as string, request: { retries: 0 } });
  return getOctokitWrite();
}

export async function getRateRemaining(octokit: Octokit): Promise<number> {
  const { data } = await octokit.rateLimit.get();
  return data.rate.remaining;
}
