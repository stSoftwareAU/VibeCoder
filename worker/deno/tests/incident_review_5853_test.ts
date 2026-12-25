import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  type FailureEvent,
  parseFailureEvents,
  reviewGaps,
  routeFailures,
} from "../lib/incident_review.ts";
import { runIncidentReviewCli } from "../lib/incident_review_cli.ts";

const event = (over: Partial<FailureEvent> = {}): FailureEvent => ({
  ref: "example/shop#1",
  kind: "isolated-bug",
  reach: "local",
  cause: "stale-price",
  requested: false,
  oldPath: null,
  oldPathNeededBy: null,
  ...over,
});

Deno.test("significant failures are routed to a review as deep as their reach (Issue #5853)", () => {
  for (
    const [kind, reach, depth] of [
      ["production-failure", "direct", "full"],
      ["near-miss", "direct", "full"],
      ["corrupted-data", "shared", "full"],
      ["near-miss", "shared", "short"],
      ["lost-work", "local", "short"],
    ] as const
  ) {
    const [route] = routeFailures([event({ kind, reach })]);
    assertEquals([route!.action, route!.depth], ["review", depth]);
  }
});

Deno.test("routine noise is never escalated, however often it repeats (Issue #5853)", () => {
  const noise = Array.from({ length: 20 }, (_, i) =>
    event({
      ref: `example/shop#${i + 1}`,
      kind: i % 2 ? "ci-failure" : "transient-retry",
      reach: "direct",
      cause: "flaky-network",
    }));
  const routes = routeFailures([
    ...noise,
    // A routine event that happens to touch old code: fixed, nothing deleted.
    event({ cause: "typo", oldPath: "src/old.ts" }),
  ]);
  assertEquals(
    routes.map((r) => [r.action, r.depth, r.next]),
    [["ordinary-fix", null, "fix-and-test"], [
      "ordinary-fix",
      null,
      "fix-and-test",
    ]],
  );
  const [asked] = routeFailures([
    event({ kind: "ci-failure", requested: true }),
  ]);
  assertEquals(asked!.action, "review");
});

Deno.test("an old implementation that keeps misleading is removed; one a contract needs is kept (Issue #5853)", () => {
  const twice = (over: Partial<FailureEvent>) =>
    routeFailures([event(over), event({ ...over, ref: "example/shop#2" })]);
  const [old] = twice({ oldPath: "src/legacy_price.ts" });
  assertEquals([old!.action, old!.next], ["review", "remove-old-path"]);
  const [needed] = twice({
    oldPath: "src/legacy_price.ts",
    oldPathNeededBy: "the v1 export, until March",
  });
  assertEquals(needed!.next, "keep-supported-path");
  const [none] = twice({});
  assertEquals(none!.next, "prevent-class");
  // The same fix reported twice is not a repeat.
  assertEquals(routeFailures([event(), event()])[0]!.action, "ordinary-fix");
});

const page = await Deno.readTextFile(
  new URL("../../../docs/INCIDENT-REVIEW.md", import.meta.url),
);
/** The template people copy, taken from the page. */
const template = /^````markdown\n([\s\S]*?)\n````$/m.exec(page)![1]!;

Deno.test("the published template is a complete open review (Issue #5853)", () => {
  assertEquals(reviewGaps(template), []);
});

Deno.test("a review is not closed by a document, a merge or a reminder (Issue #5853)", () => {
  const closed = template.replace('"status": "open"', '"status": "closed"');
  assertEquals(reviewGaps(closed), [
    "closed without proof of recovery",
    "closed but action 1 has no evidence",
  ]);
  assertEquals(
    reviewGaps(
      closed.replace('"recovery": null', '"recovery": "run 7 priced live"')
        .replace('"evidence": null', '"evidence": "run 8 refused it"'),
    ),
    [],
  );
  assertEquals(
    reviewGaps(template.replace('"kind": "remove"', '"kind": "instruction"')),
    ["an instruction alone does not prevent this class of failure"],
  );
});

Deno.test("missing evidence, links and sections are named, not assumed (Issue #5853)", () => {
  assertEquals(
    reviewGaps(
      template.replace(/(## What is not known\n)[\s\S]*?(\n## )/, "$1$2"),
    ),
    ['"What is not known" is missing or empty'],
  );
  assertEquals(
    reviewGaps(
      template.replace('"issue": "owner/repo#124"', '"issue": "later"'),
    ),
    ["action 1 links no issue"],
  );
  assertEquals(
    reviewGaps(template.replace(/"actions": \[[\s\S]*\]/, '"actions": []')),
    ["no preventive action"],
  );
  assertEquals(reviewGaps("# Nothing\n").length, 6);
});

Deno.test("an event that would route on a guess is refused (Issue #5853)", () => {
  assertEquals(parseFailureEvents(JSON.stringify([event()])).length, 1);
  for (
    const bad of [
      { ref: "#1" },
      { kind: "bad-day" },
      { reach: "galaxy" },
      { cause: "Not a slug" },
      { requested: undefined },
      { oldPath: undefined },
    ]
  ) {
    assertThrows(() =>
      parseFailureEvents(JSON.stringify([{ ...event(), ...bad }]))
    );
  }
});

Deno.test("a second occurrence updates the review already written, and the command only reads (Issue #5853)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/incidents`);
    const review = `${dir}/incidents/2026-12-21-stale-price-fallback.md`;
    await Deno.writeTextFile(review, template);
    await Deno.writeTextFile(`${dir}/incidents/README.md`, "# Reviews\n");
    await Deno.writeTextFile(
      `${dir}/events.json`,
      JSON.stringify([
        event({ kind: "production-failure", cause: "stale-price-fallback" }),
        event({ kind: "lost-work", cause: "new-cause" }),
      ]),
    );
    const lines: string[] = [];
    const run = (...args: string[]) =>
      runIncidentReviewCli(args, (line) => lines.push(line));
    const args = [
      "--events",
      `${dir}/events.json`,
      "--reviews",
      `${dir}/incidents`,
    ];
    assertEquals(await run(...args), 0);
    const routes = JSON.parse(lines.join("\n"));
    assertEquals(
      routes.map((r: { action: string; review: string | null }) => [
        r.action,
        r.review,
      ]),
      [["update-review", review], ["review", null]],
    );
    assertEquals(await run("--check", review), 0);
    assertEquals(await run("--check", `${dir}/incidents/README.md`), 1);
    assertEquals(await Deno.readTextFile(review), template);
    assertEquals((await Array.fromAsync(Deno.readDir(dir))).length, 2);

    // A broken review would hide a duplicate, so it stops the run.
    await Deno.writeTextFile(review, template.replace('"open"', '"done"'));
    await assertRejects(() => run(...args), Error, "unknown status");
    await assertRejects(() => run());
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
