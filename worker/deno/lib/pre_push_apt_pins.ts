/**
 * The pre-push gate's container apt pin stage (Issue #6279).
 *
 * A push that changes a Containerfile or Dockerfile has its exact apt pins
 * dry-run against the Debian mirror before the PR is raised, instead of
 * `container-build` finding a vanished pin in CI. The dry run uses the
 * running image's own apt (see `container_apt_pins.ts`), so it checks only a
 * pin whose stage is built from the running image's own base (same image name
 * and tag; the digest may differ, as when the PR refreshes it). Every other
 * pin, and every run outside the image, is a `[PRE_PUSH_WARNING]` line saying
 * it was not checked here; the scheduled CI check and `container-build` still
 * cover it.
 *
 * Outcomes: a pin the mirror no longer carries blocks the push. Lists that
 * could not be fetched (an offline host, a mirror outage, an operator proxy
 * that refuses `deb.debian.org`, which the built-in egress allowlist holds)
 * or any other apt failure is a warning, not a
 * verdict on the push: on those hosts it would otherwise block every
 * container change.
 *
 * Whether a repository pins its apt packages at all is its own policy, so
 * unpinned packages are skipped here (`allowUnpinned`).
 *
 * Australian English spelling throughout (behaviour, recognise).
 */

import {
  type AptPin,
  type AptPinOutcome,
  type AptScriptRunner,
  checkAptPins,
  describePin,
  isContainerDefinition,
  localAptRunner,
  parseContainerAptPins,
} from "./container_apt_pins.ts";
import { runningInContainerImage } from "./container_stamp.ts";
import { readRepoFile } from "./repo_file_read.ts";

/**
 * The image's copy of `container/tools.json` (the Containerfile copies it to
 * this path for the browser bundle check). Its `images` entry whose `arg` is
 * `BASE_IMAGE` names the base the running image was built from.
 */
export const IMAGE_MANIFEST_PATH = "/opt/playwright-bundle.json";

/** `name:tag` of an image reference, with any `@digest` dropped. */
export function imageNameTag(reference: string): string {
  return (reference.split("@")[0] ?? "").replace(/^docker\.io\/library\//, "")
    .replace(/^docker\.io\//, "");
}

/** The running image's base as `name:tag`, or null when it cannot be read. */
export async function runningImageBase(
  readTextFile: (path: string) => Promise<string> = Deno.readTextFile,
): Promise<string | null> {
  try {
    const manifest = JSON.parse(await readTextFile(IMAGE_MANIFEST_PATH));
    const images: unknown = manifest?.images;
    if (!Array.isArray(images)) return null;
    const base = images.find((i) => i?.arg === "BASE_IMAGE");
    if (typeof base?.name !== "string" || typeof base?.tag !== "string") {
      return null;
    }
    return imageNameTag(`${base.name}:${base.tag}`);
  } catch {
    return null;
  }
}

/** Seams for tests; production reads the image and runs apt. */
export interface PushedAptPinDeps {
  /** True inside the worker image. */
  inImage: () => boolean;
  /** The running image's base as `name:tag`, or null. */
  imageBase: () => Promise<string | null>;
  run: AptScriptRunner;
  warn: (message: string) => void;
}

const defaultDeps: PushedAptPinDeps = {
  inImage: () => runningInContainerImage(),
  imageBase: () => runningImageBase(),
  run: localAptRunner,
  warn: (message) => console.warn(message),
};

/**
 * Check the apt pins of every pushed, tracked container definition.
 * Resolves to the names of the checks run, or an error message that blocks
 * the push.
 */
export async function runPushedAptPinChecks(
  cwd: string,
  pushed: readonly string[],
  tracked: ReadonlySet<string>,
  deps: Partial<PushedAptPinDeps> = {},
): Promise<{ ok: true; checksRun: string[] } | { ok: false; error: string }> {
  const d = { ...defaultDeps, ...deps };
  const warn = (m: string) => d.warn(`[PRE_PUSH_WARNING] apt pins: ${m}`);
  const files = [...new Set(pushed)].filter((p) =>
    tracked.has(p) && isContainerDefinition(p)
  );
  const pins: { file: string; pin: AptPin }[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = await readRepoFile(cwd, file);
    } catch (error) {
      warn(`${file} could not be read, so its pins were not checked: ${error}`);
      continue;
    }
    const parsed = parseContainerAptPins(text, { allowUnpinned: true });
    if (!parsed.ok) {
      warn(`${file}: ${parsed.error}; its pins were not checked`);
      continue;
    }
    pins.push(...parsed.pins.map((pin) => ({ file, pin })));
  }
  if (pins.length === 0) return { ok: true, checksRun: [] };

  if (!d.inImage()) {
    warn(
      `not in the worker image, so ${pins.length} pin(s) were not checked ` +
        "here; CI's container-build checks them",
    );
    return { ok: true, checksRun: [] };
  }
  const base = await d.imageBase();
  const local = pins.filter((p) =>
    base !== null && imageNameTag(p.pin.image) === base
  );
  for (const p of pins.filter((p) => !local.includes(p))) {
    warn(
      `${p.file}: ${describePin(p.pin)} installs into ${p.pin.image}, not ` +
        "this image's base, so it was not checked here",
    );
  }
  if (local.length === 0) return { ok: true, checksRun: [] };

  const outcome: AptPinOutcome = await checkAptPins(
    local.map((p) => p.pin),
    d.run,
  );
  const files_ = [...new Set(local.map((p) => p.file))].join(", ");
  if (outcome.kind === "ok") {
    return { ok: true, checksRun: [`apt pins (${files_})`] };
  }
  if (outcome.kind === "missing") {
    return {
      ok: false,
      error:
        `apt pins: the Debian mirror no longer carries ${
          outcome.missing.map(describePin).join(", ")
        } in ${files_}, so the image build would fail. Update the pin to the ` +
        "exact version the mirror carries now (`apt-cache policy <package>` " +
        "after `apt-get update` in the base image); keep it an exact pin " +
        `(Issue #6279).\n${outcome.detail}`,
    };
  }
  warn(
    `${
      outcome.kind === "unreachable"
        ? "the package lists could not be fetched"
        : "apt could not run the dry run"
    }, so the pins in ${files_} were not checked here; CI's container-build ` +
      `checks them:\n${outcome.detail}`,
  );
  return { ok: true, checksRun: [] };
}
