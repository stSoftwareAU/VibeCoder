/**
 * Immutable pins for the third-party CI components referenced by the
 * workflow templates this worker emits into managed repositories.
 *
 * Issue #3645: the emitted templates referenced actions by mutable tag or
 * branch (`@v4`, `@main`, `@master`, `@stable`) and the Semgrep container
 * by an untagged image, so whoever could hijack an upstream tag — or push
 * to an upstream default branch — obtained code execution in every managed
 * repository that adopted a template, in several cases with an org-level
 * PAT (`ACTIONS_PUSH`) or a CI token in scope. Every coordinate is now
 * pinned to a 40-character commit SHA (containers to an image digest).
 *
 * Selection rule:
 * - Where this repository already pins the same action in its own
 *   `.github/workflows/`, reuse that exact SHA — one source of truth, so
 *   the emitted template and the local workflow cannot drift.
 * - Otherwise pin the latest upstream release.
 * - Where the template tracked a branch and upstream releases are stale,
 *   pin that branch's HEAD so behaviour is preserved while the reference
 *   becomes immutable.
 *
 * **The catalogue is the fallback floor, not the final emitted value**
 * (Issue #1823). `lib/action_pin_resolver.ts` resolves every `"release"`
 * entry against upstream's own release history and rewrites a rendered
 * template to the highest release that has cleared the supply-chain
 * quarantine window; the SHA recorded here is what survives when that lookup
 * cannot produce an answer, and every such fallback is logged. Only the
 * `"catalogue"` entries below are never looked up.
 *
 * That resolver is a library — `workflow-sync` is its intended caller and is
 * wired up separately (Issue #1755), so `pinnedAction()` below still renders
 * the catalogue SHA verbatim on its own.
 *
 * Bumping: change the SHA and the `version` label together, honouring the
 * supply-chain quarantine (Issue #1613) — do not adopt a release younger
 * than 24 hours. `worker/deno/tests/pinned_actions_test.ts` and
 * `worker/deno/tests/workflow_definitions_test.ts` assert that every
 * emitted `uses:` line resolves to a 40-character SHA, so a new template
 * cannot regress to a floating tag.
 */

/**
 * How an entry's emitted pin is chosen at sync time (Issue #1823).
 *
 * - `"release"` (the default) — resolve upstream's release history and emit
 *   the highest release past the quarantine window, falling back to the
 *   catalogue SHA with a logged reason.
 * - `"catalogue"` — emit the SHA recorded here verbatim. The action is never
 *   looked up and a fallback is never logged, because there is no stable
 *   release series to resolve against.
 */
export type ActionPinResolution = "release" | "catalogue";

/** An immutable pin: the commit SHA plus the human-readable version. */
export interface ActionPin {
  /** 40-character lowercase hex commit SHA. */
  sha: string;
  /** Human-readable label rendered as a trailing YAML comment. */
  version: string;
  /** Resolution strategy; absent means {@link ActionPinResolution} `"release"`. */
  resolution?: ActionPinResolution;
}

/** Action coordinate (`owner/repo`) → immutable pin. */
export const PINNED_ACTIONS: Readonly<Record<string, ActionPin>> = {
  // Reused from this repository's own workflows (Issues #2316, #2317).
  "actions/checkout": {
    sha: "3d3c42e5aac5ba805825da76410c181273ba90b1",
    version: "v7.0.1",
  },
  "actions/setup-node": {
    sha: "8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce",
    version: "v7.2.0",
  },
  "actions/upload-artifact": {
    sha: "cf430e030ddbb5b0abf93d22962f4752f3646cd9",
    version: "v7.0.2",
  },
  // Paired with `actions/upload-artifact` in the App-token templates
  // (Issue #5861).
  "actions/download-artifact": {
    sha: "9000827ccba6bdab643e8b6fd33ac0654aef8333",
    version: "v8.0.2",
  },
  // v3.5.0 is the first release that mints from a workflow's own OIDC token
  // when no private key is given (Issue #5861).
  "actions/create-github-app-token": {
    sha: "acaece7d8da19e4b5d04e168913c70a76932682e",
    version: "v3.5.0",
  },
  "denoland/setup-deno": {
    sha: "22d081ff2d3a40755e97629de92e3bcbfa7cf2ed",
    version: "v2.0.5",
  },
  "gitleaks/gitleaks-action": {
    sha: "e0c47f4f8be36e29cdc102c57e68cb5cbf0e8d1e",
    version: "v3.0.0",
  },
  // Latest upstream release past the 24h quarantine. Refreshed from v6.0.0
  // for Issue #6017 to v6.3.0, the newest release outside the window on
  // 2026-12-19. The Java template passes only `distribution:`/`java-version:`.
  // Issue #1822: the native check resolves "latest" from
  // `github_actions_catalogue.ts` (`latestMajor: 4`); refreshing that is separate.
  "actions/setup-java": {
    sha: "d1374f8ac74474200d16ef8ecee22c7ae7a51880",
    version: "v6.3.0",
  },
  "actions/dependency-review-action": {
    sha: "bbc44d14a204704ccc493733616cd1e93a0321ec",
    version: "v5.0.1",
  },
  // The ref no longer names the toolchain once pinned, so consumers must
  // pass an explicit `toolchain:` input (see the Rust templates).
  //
  // `"catalogue"`: upstream publishes exactly one release, the rolling `v1`
  // tag (published 2022-07-15) — no `MAJOR.MINOR.PATCH` release has ever been
  // cut, so the resolver has nothing to select and would log a fallback on
  // every sync. Verified against `gh api repos/dtolnay/rust-toolchain/releases`
  // (Issue #1823); revisit if upstream ever starts cutting semver releases.
  // The SHA is the current `v1` tag head, refreshed for Issue #6017.
  "dtolnay/rust-toolchain": {
    sha: "d915a31d3cb64096b97269d1c7dd6373c82e7d31",
    version: "v1",
    resolution: "catalogue",
  },
  // The ref no longer names the tool once pinned, so consumers must pass
  // an explicit `tool:` input (see the Rust quality template).
  "taiki-e/install-action": {
    sha: "cb21635faa06ceaf680d847699fdb2eecaf38b39",
    version: "v2.91.6",
  },
  "codecov/codecov-action": {
    sha: "303a32d7a59b442fa8d48b6a1cc6825c09c847a5",
    version: "v7.1.1",
  },
  "peter-evans/create-pull-request": {
    sha: "197560e40247a4a511e4a792e6dbcfbcabd37b03",
    version: "v8.1.4",
  },
  // Branch HEAD: upstream's newest release (1.1.0, 2021) predates years of
  // fixes on the default branch that the previous `@main` ref picked up.
  "dependency-check/Dependency-Check_Action": {
    sha: "1e54355a8b4c8abaa8cc7d0b70aa655a3bb15a6c",
    version: "main HEAD 2025-12-10",
    resolution: "catalogue",
  },
  "ludeeus/action-shellcheck": {
    sha: "00b27aa7cb85167568cb48a3838b75f4265f2bca",
    version: "master HEAD 2024-06-20",
    resolution: "catalogue",
  },
};

/**
 * Semgrep container image digest.
 *
 * Kept identical to `.github/workflows/semgrep.yml` in this repository so a
 * hijacked `latest` tag cannot run in CI. No secret is passed to the Semgrep
 * job (Issue #4341). A test asserts the two references stay in lock-step.
 */
export const SEMGREP_IMAGE_DIGEST =
  "sha256:7addb2e70ff1a67e571b3b5ace219c6148b3cb0ba533008a6e1cf5d6ef164402";

/**
 * Release tag the digest was captured from (Issue #4403): a bare digest is
 * immutable but nothing can resolve a bump against it, so the reference
 * carries the tag too — `semgrep/semgrep:<tag>@<digest>` stays byte-for-byte
 * pinned AND trackable by an updater.
 */
export const SEMGREP_IMAGE_TAG = "1.190.0";

/** Fully-qualified, tag+digest-pinned Semgrep container image reference. */
export const SEMGREP_IMAGE =
  `semgrep/semgrep:${SEMGREP_IMAGE_TAG}@${SEMGREP_IMAGE_DIGEST}`;

/**
 * Checkov container image digest: the multi-arch OCI index (manifest-list)
 * digest of `bridgecrew/checkov:3.4.15`, resolved from the Docker Hub registry
 * on 2026-12-21. The tag was pushed 2026-12-13, so it is past the 24h
 * supply-chain quarantine (Issue #1613).
 */
export const CHECKOV_IMAGE_DIGEST =
  "sha256:acd111fb24e3d81856817aa2fbd113f39f0d40fcc895fb7670e5421731a053bc";

/** Release tag the Checkov digest was resolved from. */
export const CHECKOV_IMAGE_TAG = "3.4.15";

/**
 * Fully-qualified, tag+digest-pinned Checkov container image reference. This
 * is the image the CI Checkov job and the local quality-gate stage run; the
 * scan args and pass/fail judge live in `checkov_report.ts`.
 */
export const CHECKOV_IMAGE =
  `bridgecrew/checkov:${CHECKOV_IMAGE_TAG}@${CHECKOV_IMAGE_DIGEST}`;

/**
 * Render a `uses:` value pinned to an immutable commit SHA, with the
 * human-readable version as a trailing YAML comment.
 *
 * Throws when the action has no pin, so a template can never silently fall
 * back to a mutable tag (fail loud — a missing pin is a defect, not a
 * default).
 */
export function pinnedAction(name: string): string {
  const pin = PINNED_ACTIONS[name];
  if (!pin) {
    throw new Error(
      `No supply-chain pin recorded for "${name}". Add a 40-character ` +
        `commit SHA to PINNED_ACTIONS in worker/deno/lib/pinned_actions.ts ` +
        `(Issue #3645) — emitted workflows must never use a mutable ref.`,
    );
  }
  return `${name}@${pin.sha} # ${pin.version}`;
}
