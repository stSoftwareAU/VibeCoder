/**
 * Tests for the pre-push gate's `test:unit` task scope (Issue #5897).
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals } from "@std/assert";
import {
  inUnitTaskScope,
  unitTestTaskScope,
} from "../lib/deno_unit_task_scope.ts";

const TRACKED = ["tests/unit/a_test.ts", "tests/integration/b_test.ts"];

Deno.test("directory path scopes the task and excludes files outside it", () => {
  const scope = unitTestTaskScope(
    "deno test --allow-read tests/unit/",
    TRACKED,
  );
  assertEquals(scope, ["tests/unit"]);
  assert(scope !== null);
  assertEquals(inUnitTaskScope("tests/integration/b_test.ts", scope), false);
  assertEquals(inUnitTaskScope("tests/unit/a_test.ts", scope), true);
  assertEquals(inUnitTaskScope("./tests/unit/a_test.ts", scope), true);
  assertEquals(inUnitTaskScope("tests/unitx/c_test.ts", scope), false);
});

Deno.test("surrounding whitespace preserves scope while embedded line breaks fail closed", () => {
  for (
    const command of [
      "deno test tests/unit\n",
      "\ndeno test tests/unit",
      "\r\n deno test tests/unit \r\n",
      "\nCACHE=x deno test tests/unit/**/*.ts\n",
    ]
  ) {
    assertEquals(unitTestTaskScope(command, TRACKED), ["tests/unit"]);
    assertEquals(unitTestTaskScope({ command }, TRACKED), ["tests/unit"]);
  }
  for (const separator of ["\n", "\r", "\r\n"]) {
    assertEquals(
      unitTestTaskScope(
        "CACHE=x" + separator + "deno test tests/unit",
        TRACKED,
      ),
      null,
    );
  }
});

Deno.test("object task form with a string command is read", () => {
  assertEquals(
    unitTestTaskScope(
      { command: "deno test -R tests/unit", description: "x" },
      TRACKED,
    ),
    ["tests/unit"],
  );
});

Deno.test("deno run task is not a deno test command", () => {
  assertEquals(
    unitTestTaskScope("deno run --allow-read unit_test_runner.ts", TRACKED),
    null,
  );
});

Deno.test("deno test with no path names nothing trustworthy", () => {
  assertEquals(unitTestTaskScope("deno test --allow-read", TRACKED), null);
});

Deno.test("a valued flag consumes its value so it is not read as a path", () => {
  assertEquals(
    unitTestTaskScope("deno test --reporter dot tests/unit", TRACKED),
    ["tests/unit"],
  );
});

Deno.test("an unknown flag value that is not tracked fails closed", () => {
  assertEquals(
    unitTestTaskScope("deno test --frobnicate dot tests/unit", TRACKED),
    null,
  );
});

Deno.test("--lock with an optional separate value is ambiguous and fails closed", () => {
  assertEquals(
    unitTestTaskScope("deno test --lock deno.lock tests/unit", TRACKED),
    null,
  );
});

Deno.test("--lock=value is a self-contained flag and is skipped", () => {
  assertEquals(
    unitTestTaskScope("deno test --lock=deno.lock tests/unit", TRACKED),
    ["tests/unit"],
  );
});

Deno.test("tokens after -- are script arguments, not paths", () => {
  assertEquals(
    unitTestTaskScope("deno test tests/unit -- tests/other", TRACKED),
    ["tests/unit"],
  );
});

Deno.test("directory-prefixed glob scopes to its literal directory", () => {
  assertEquals(
    unitTestTaskScope("deno test tests/unit/**/*_test.ts", TRACKED),
    ["tests/unit"],
  );
});

Deno.test("chained commands fail closed", () => {
  assertEquals(
    unitTestTaskScope(
      "deno test tests/unit && deno test tests/e2e",
      TRACKED,
    ),
    null,
  );
});

Deno.test("a path climbing out of the root fails closed", () => {
  assertEquals(unitTestTaskScope("deno test ../x", TRACKED), null);
});

Deno.test("dot scopes the whole tree", () => {
  const scope = unitTestTaskScope("deno test .", TRACKED);
  assertEquals(scope, ["."]);
  assert(scope !== null);
  assertEquals(inUnitTaskScope("tests/integration/b_test.ts", scope), true);
  assertEquals(inUnitTaskScope("tests/unit/a_test.ts", scope), true);
  assertEquals(inUnitTaskScope("anything/else.ts", scope), true);
});

Deno.test("a path that is not tracked fails closed", () => {
  assertEquals(unitTestTaskScope("deno test tests/missing", TRACKED), null);
});

Deno.test("non-string, non-object and array tasks fail closed", () => {
  assertEquals(unitTestTaskScope(5, TRACKED), null);
  assertEquals(unitTestTaskScope(["deno test tests/unit"], TRACKED), null);
  assertEquals(unitTestTaskScope(null, TRACKED), null);
});

Deno.test("a single tracked file is its own scope", () => {
  const tracked = ["tests/one_test.ts", "tests/other_test.ts"];
  const scope = unitTestTaskScope("deno test tests/one_test.ts", tracked);
  assertEquals(scope, ["tests/one_test.ts"]);
  assert(scope !== null);
  assertEquals(inUnitTaskScope("tests/one_test.ts", scope), true);
  assertEquals(inUnitTaskScope("tests/other_test.ts", scope), false);
});

Deno.test("leading assignments do not change the tested paths", () => {
  for (
    const prefix of [
      "MODE=unit EMPTY= ",
      'CACHE="$HOME/cache dir" MODE=unit ',
      "CACHE='$HOME/cache dir' ",
      'CACHE=prefix" with spaces" ',
    ]
  ) {
    assertEquals(unitTestTaskScope(prefix + "deno test tests/unit", TRACKED), [
      "tests/unit",
    ]);
    assertEquals(
      unitTestTaskScope(prefix + "deno test tests/unit/**/*.ts", TRACKED),
      ["tests/unit"],
    );
  }
});

Deno.test("glob scope covers literal directory prefixes, not partial segments", () => {
  for (
    const path of [
      "tests/unit/a*.ts",
      "./tests/unit/**/a?.ts",
      "tests/unit/[ab]*.ts",
    ]
  ) {
    assertEquals(unitTestTaskScope("deno test " + path, TRACKED), [
      "tests/unit",
    ]);
  }
  assertEquals(unitTestTaskScope("deno test tests/unit*/**/*.ts", TRACKED), [
    "tests",
  ]);
  assertEquals(
    unitTestTaskScope(
      "deno test tests/unit/*.ts tests/integration/*.ts",
      TRACKED,
    ),
    ["tests/unit", "tests/integration"],
  );
});

Deno.test("unsupported assignment and glob syntax retains the whole selection", () => {
  for (
    const command of [
      'CACHE="unterminated deno test tests/unit',
      "CACHE='unterminated deno test tests/unit",
      'CACHE="$(echo x)" deno test tests/unit',
      'CACHE="${HOME}" deno test tests/unit',
      "CACHE=`echo x` deno test tests/unit",
      'CACHE="x\\y" deno test tests/unit',
      "CACHE=x; deno test tests/unit",
      "CACHE=x\ndeno test tests/unit",
      'CACHE=x deno test "$HOME/tests/unit"',
      'deno test "tests/unit"',
      "deno test tests/unit/*.ts | cat",
      "deno test tests/unit/*.ts > out",
      "deno test *.ts",
      "deno test unit*/**/*.ts",
      "deno test tests/missing/**/*.ts",
      "deno test tests/unit/**/../*.ts",
      "deno test /tests/unit/**/*.ts",
      "deno test --lock tests/unit/**/*.ts",
      "deno test tests/unit/{a,b}.ts",
    ]
  ) {
    assertEquals(unitTestTaskScope(command, TRACKED), null, command);
  }
  assertEquals(
    unitTestTaskScope(
      'CACHE="$HOME/cache dir" deno test tests/unit/**/*.ts',
      TRACKED,
    ),
    ["tests/unit"],
  );
});

Deno.test("long unsupported text falls back without interpreting it", () => {
  const long = "a".repeat(100_000);
  assertEquals(
    unitTestTaskScope(long + " deno test tests/unit", TRACKED),
    null,
  );
  assertEquals(
    unitTestTaskScope("CACHE=$" + long + " deno test tests/unit", TRACKED),
    ["tests/unit"],
  );
  assertEquals(unitTestTaskScope('CACHE="' + long, TRACKED), null);
  assertEquals(
    unitTestTaskScope("deno test tests/unit/" + long + "*.ts", TRACKED),
    ["tests/unit"],
  );
  assertEquals(
    unitTestTaskScope("CACHE=x deno test " + long + "$", TRACKED),
    null,
  );
});
