import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { getOctokitRead, getOctokitWrite, getOctokitDelete } from "../../src/github/client.ts";

const names = ["GITHUB_TOKEN", "GH_TOKEN", "READ_TOKEN", "DELETE_TOKEN"] as const;
const original = Object.fromEntries(names.map(name => [name, process.env[name]]));
beforeEach(() => { names.forEach(name => delete process.env[name]); });
afterEach(() => { for (const name of names) { if (original[name] === undefined) delete process.env[name]; else process.env[name] = original[name]; } });

async function token(client: any) { return (await client.auth()).token; }

test("legacy GH_TOKEN never silently becomes a reader, writer or deletion token", async () => {
  process.env.GH_TOKEN = "legacy-fixture";
  assert.equal(await token(getOctokitRead()), undefined);
  assert.throws(() => getOctokitWrite(), /Missing required env/);
  assert.throws(() => getOctokitDelete(), /Missing required env/);
});

test("read-only override cannot affect writer or default deletion identity", async () => {
  process.env.GITHUB_TOKEN = "app-fixture";
  process.env.READ_TOKEN = "read-fixture";
  process.env.GH_TOKEN = "legacy-fixture";
  assert.equal(await token(getOctokitRead()), "read-fixture");
  assert.equal(await token(getOctokitWrite()), "app-fixture");
  assert.equal(await token(getOctokitDelete()), "app-fixture");
});

test("explicit deletion credential does not affect read or App write clients", async () => {
  process.env.GITHUB_TOKEN = "app-fixture";
  process.env.DELETE_TOKEN = "delete-fixture";
  assert.equal(await token(getOctokitRead()), "app-fixture");
  assert.equal(await token(getOctokitWrite()), "app-fixture");
  assert.equal(await token(getOctokitDelete()), "delete-fixture");
});
