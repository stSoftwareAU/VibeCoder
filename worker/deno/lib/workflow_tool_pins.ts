/**
 * The tool pins the emitted workflow templates install (Issue #6017).
 *
 * Copies of `container/tools.json`, held here because the container runs the
 * worker from a staged copy of `worker/deno` alone (Issues #515, #2081): an
 * import of the manifest itself would stop every command there.
 * `worker_staged_tree_6017_test.ts` fails when a copy differs from the
 * manifest, so bump the two together.
 */

export const SHELLCHECK_PIN = {
  version: "0.11.0",
  sha256: {
    amd64: "8c3be12b05d5c177a04c29e3c78ce89ac86f1595681cab149b65b97c4e227198",
  },
};
export const GITLEAKS_PIN = {
  version: "8.30.1",
  sha256: {
    amd64: "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
  },
};
export const NPM_PIN = {
  version: "12.2.3",
  sha256: {
    noarch: "fa0711dd513fa1386bbad3962a292cb813461cb57dedf07d6eb7efe76dffe897",
  },
};
export const MARKDOWNLINT_CLI2_VERSION = "0.25.0";
export const CONTAINER_DENO_VERSION = "2.9.9";
export const CONTAINER_RUST_VERSION = "1.99.1";
