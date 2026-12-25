/**
 * Route failures to an incident review, or check a written one (Issue #5853).
 * Read-only and offline: it files, labels, blocks and deploys nothing.
 */
import { installConsoleRedaction } from "./console_redaction.ts";
import { parseArgs } from "node:util";
import {
  type IncidentReview,
  parseFailureEvents,
  parseIncidentReview,
  reviewGaps,
  routeFailures,
} from "./incident_review.ts";

const USAGE =
  "usage: incident-review --events events.json [--reviews dir] | --check review.md";

/** Every review in a directory. A file that cannot be read stops the run. */
async function readReviews(
  dir: string,
): Promise<{ path: string; review: IncidentReview }[]> {
  const found = [];
  for await (const entry of Deno.readDir(dir)) {
    if (!entry.isFile || !entry.name.endsWith(".md")) continue;
    const path = `${dir}/${entry.name}`;
    const text = await Deno.readTextFile(path);
    if (!/^## Record\s*$/m.test(text)) continue;
    try {
      found.push({ path, review: parseIncidentReview(text) });
    } catch (error) {
      throw new Error(
        `${path}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

/** Returns the exit code: 1 when a checked review has gaps. */
export async function runIncidentReviewCli(
  args: string[],
  print: (line: string) => void = console.log,
): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      events: { type: "string" },
      reviews: { type: "string" },
      check: { type: "string" },
    },
  });
  if (values.check !== undefined && values.events === undefined) {
    const gaps = reviewGaps(await Deno.readTextFile(values.check));
    for (const gap of gaps) print(`- ${gap}`);
    print(gaps.length === 0 ? "complete" : `${gaps.length} gap(s)`);
    return gaps.length === 0 ? 0 : 1;
  }
  if (values.events === undefined || values.check !== undefined) {
    throw new Error(USAGE);
  }
  const events = parseFailureEvents(await Deno.readTextFile(values.events));
  const reviews = values.reviews === undefined
    ? []
    : await readReviews(values.reviews);
  print(JSON.stringify(routeFailures(events, reviews), null, 2));
  return 0;
}

if (import.meta.main) {
  installConsoleRedaction();
  Deno.exit(await runIncidentReviewCli(Deno.args));
}
