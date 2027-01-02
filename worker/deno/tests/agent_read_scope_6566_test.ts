/**
 * The read scope of a managed run: the target and its declared dependencies
 * (Issue #6566). Synthetic repositories and a throwaway key; no network.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { resolveAgentReadRepositories } from "../lib/agent_read_scope.ts";
import {
  APP_ID,
  captureError,
  INSTALLATION_ID,
  keyFile,
  withTempDir,
} from "./support/agent_run_credential_fixtures.ts";
import { ScopedGitHub } from "./support/agent_read_scope_fixtures.ts";

const TARGET = "stSoftwareAU/Target";

/** Resolve against `gh` with a throwaway key. */
function resolve(gh: ScopedGitHub, repository = TARGET): Promise<string[]> {
  return withTempDir(async (dir) =>
    await resolveAgentReadRepositories({
      appConfig: {
        appId: APP_ID,
        installationId: INSTALLATION_ID,
        privateKeyPath: await keyFile(dir),
      },
      repository,
      fetchFn: gh.fetch,
    })
  );
}

const imports = (...names: string[]) =>
  JSON.stringify({
    imports: Object.fromEntries(
      names.map((n) => [n, `jsr:@stsoftware/${n}@^1.0.0`]),
    ),
  });

Deno.test("read scope: direct and transitive dependencies, installed ones only (Issue #6566)", async () => {
  const gh = new ScopedGitHub([
    TARGET,
    "stSoftwareAU/Zeta",
    "stSoftwareAU/Alpha",
    "stSoftwareAU/Deep",
    "stSoftwareAU/Unrelated",
  ]);
  gh.manifests.set(`${TARGET}/deno.json`, imports("zeta", "missing"));
  gh.manifests.set(
    "stSoftwareAU/Zeta/package.json",
    JSON.stringify({ dependencies: { "@stsoftware/alpha": "^1.0.0" } }),
  );
  gh.manifests.set(
    "stSoftwareAU/Alpha/Cargo.toml",
    '[dependencies]\ndeep = { path = "../Deep" }\n',
  );
  // A cycle back to the target must end.
  gh.manifests.set("stSoftwareAU/Deep/deno.json", imports("target"));

  assertEquals(await resolve(gh), [
    TARGET,
    "stSoftwareAU/Alpha",
    "stSoftwareAU/Deep",
    "stSoftwareAU/Zeta",
  ]);

  // The discovery token is read-only, installation-wide and revoked.
  assertEquals(gh.mintBodies, [{
    permissions: { contents: "read", metadata: "read" },
  }]);
  assertEquals(gh.revoked, gh.minted);
});

Deno.test("read scope: a repository with no manifests reads only itself (Issue #6566)", async () => {
  const gh = new ScopedGitHub([TARGET, "stSoftwareAU/Unrelated"]);
  assertEquals(await resolve(gh), [TARGET]);
});

Deno.test("read scope: a failed manifest read throws and revokes the discovery token (Issue #6566)", async () => {
  const gh = new ScopedGitHub([TARGET]);
  gh.contentsStatus = 500;
  const error = await captureError(resolve(gh));
  assertStringIncludes(error.message, "500");
  assertEquals(gh.minted.length, 1);
  assertEquals(gh.revoked, gh.minted);
});

Deno.test("read scope: a target outside the installation is refused (Issue #6566)", async () => {
  const gh = new ScopedGitHub(["stSoftwareAU/Unrelated"]);
  const error = await captureError(resolve(gh));
  assertStringIncludes(error.message, "does not include stSoftwareAU/Target");
  assertEquals(gh.revoked, gh.minted);
});

Deno.test("read scope: more than 100 repositories is refused (Issue #6566)", async () => {
  const names = Array.from({ length: 100 }, (_, i) => `dep${i}`);
  const gh = new ScopedGitHub([
    TARGET,
    ...names.map((n) => `stSoftwareAU/${n}`),
  ]);
  gh.manifests.set(`${TARGET}/deno.json`, imports(...names));
  const error = await captureError(resolve(gh));
  assert(error.message.includes("more than 100"), error.message);
  assertEquals(gh.revoked, gh.minted);
});
