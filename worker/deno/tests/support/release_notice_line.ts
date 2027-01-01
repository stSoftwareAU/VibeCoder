/**
 * The release notice's wording, for tests (Issue #6369).
 *
 * The notice is rendered by the host Rust program
 * (container/vibecoder/src/release_notice.rs), whose own tests assert this
 * same sentence word for word. The docs and launcher tests check against it
 * here, so a change to the wording fails on both sides until they agree.
 */

/** The notice a host on `current` gets when `latest` is out. */
export function releaseNoticeLine(current: string, latest: string): string {
  return `A new release of Vibe Coder is available: ${current} → ${latest}. ` +
    "Run ./run.sh upgrade to install it.";
}
