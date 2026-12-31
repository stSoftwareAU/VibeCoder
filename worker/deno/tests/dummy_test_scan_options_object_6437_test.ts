/**
 * Issue #6437: a registration helper that takes its test as an options object
 * (`test.fn(subject)`), or destructures it (`{ name, fn }`), is judged at each
 * call of the helper by the callback that call passes, as a bare callback
 * parameter is (Issue #5233). Each case runs through `scanDummyTests` on a new
 * file and on an edited one.
 */

import { assertEquals } from "@std/assert";
import { added } from "./support/new_file_diff.ts";
import { type DummyTestScan, scanDummyTests } from "../lib/dummy_test_scan.ts";

const FILE = "tests/contract_test.ts";

/** The same lines as an edit of an existing file (hunk not at line 1). */
function edited(file: string, text: string): string {
  const lines = text.replace(/\n$/, "").split("\n");
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -40,0 +41,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join("\n") + "\n";
}

/** Scan the text as a new file and as an edited one. */
function both(text: string): Array<[string, DummyTestScan]> {
  return [
    ["new", scanDummyTests(added(FILE, text))],
    ["edited", scanDummyTests(edited(FILE, text))],
  ];
}

/** New-side line of a line counted from 1 in the text, for each form. */
function at(form: string, line: number): number {
  return form === "new" ? line : 40 + line;
}

// Non-async callbacks throughout: in an edited file an `async (` in a body is
// itself an out-of-view callee, which would turn a verdict into a note.
const OPTIONS_HELPER =
  `function contractTest(test: { name: string; fn(s: number): void }) {
  Deno.test({ name: test.name, fn: () => test.fn(subject) });
}
`;

const DESTRUCTURED_HELPER =
  `function contractTest({ name, fn }: { name: string; fn(s: number): void }) {
  Deno.test({ name, fn: () => fn(subject) });
}
`;

const RENAMED_HELPER =
  `function contractTest({ name, fn: run }: { name: string; fn(s: number): void }) {
  Deno.test({ name, fn: () => run(subject) });
}
`;

const HELPERS: Array<[string, string]> = [
  ["an options object", OPTIONS_HELPER],
  ["a destructured parameter", DESTRUCTURED_HELPER],
  ["a renamed destructured property", RENAMED_HELPER],
];

for (const [label, helper] of HELPERS) {
  Deno.test(`${label}: an asserting callback is accepted (Issue #6437)`, () => {
    for (
      const [form, scan] of both(`${helper}contractTest({
  name: "a",
  fn: (s) => {
    assertEquals(s, 1);
  },
});
contractTest({ name: "b", fn(s) { assertEquals(s, 2); } });
`)
    ) {
      assertEquals(scan.findings, [], form);
      assertEquals(scan.notes, [], form);
    }
  });

  Deno.test(`${label}: a callback that asserts nothing is refused on its helper call's line (Issue #6437)`, () => {
    for (
      const [form, scan] of both(`${helper}contractTest({
  name: "a",
  fn: (s) => {
    assertEquals(s, 1);
  },
});
contractTest({
  name: "b",
  fn: (s) => {
    console.log(s);
  },
});
`)
    ) {
      assertEquals(
        scan.findings.map((f) => [f.rule, f.line]),
        [["no-assertion", at(form, 10)]],
        form,
      );
    }
  });

  Deno.test(`${label}: no call of the helper in view is a note on the Deno.test line (Issue #6437)`, () => {
    for (const [form, scan] of both(helper)) {
      assertEquals(scan.findings, [], form);
      assertEquals(
        scan.notes,
        [{ file: FILE, line: at(form, 2), kind: "unseen" }],
        form,
      );
    }
  });
}

Deno.test("an options object whose callback is named in view is judged by that function (Issue #6437)", () => {
  for (
    const [form, scan] of both(`${OPTIONS_HELPER}function good(s: number) {
  assertEquals(s, 1);
}
function idle(s: number) {
  console.log(s);
}
contractTest({ name: "a", fn: good });
contractTest({ name: "b", fn: idle });
`)
  ) {
    assertEquals(
      scan.findings.map((f) => [f.rule, f.line]),
      [["no-assertion", at(form, 11)]],
      form,
    );
  }
});

Deno.test("an options object the diff cannot resolve is a note on the helper call, never a finding (Issue #6437)", () => {
  for (
    const [form, scan] of both(`${OPTIONS_HELPER}contractTest(shared);
contractTest({ name: "b", ...rest });
`)
  ) {
    assertEquals(scan.findings, [], form);
    assertEquals(
      scan.notes,
      [
        { file: FILE, line: at(form, 4), kind: "unseen" },
        { file: FILE, line: at(form, 5), kind: "unseen" },
      ],
      form,
    );
  }
});

Deno.test("only the property the helper's test calls is judged, not the object's other callbacks (Issue #6437)", () => {
  for (
    const [form, scan] of both(`${OPTIONS_HELPER}contractTest({
  name: "a",
  setup: () => {
    assertEquals(1, 1);
  },
  fn: (s) => {
    console.log(s);
  },
});
`)
  ) {
    assertEquals(
      scan.findings.map((f) => [f.rule, f.line]),
      [["no-assertion", at(form, 4)]],
      form,
    );
  }
});

Deno.test("a callback passed through as the options object's property is judged at each call (Issue #6437)", () => {
  for (
    const [form, scan] of both(
      `function contractTest(test: { name: string; fn(): void }) {
  Deno.test({ name: test.name, fn: test.fn });
}
contractTest({ name: "a", fn: () => { assertEquals(1, 1); } });
contractTest({ name: "b", fn: () => { console.log(1); } });
`,
    )
  ) {
    assertEquals(
      scan.findings.map((f) => [f.rule, f.line]),
      [["no-assertion", at(form, 5)]],
      form,
    );
    assertEquals(scan.notes, [], form);
  }
});

Deno.test("a helper whose own test asserts is judged as before, whatever the options object holds (Issue #6437)", () => {
  for (
    const [form, scan] of both(
      `function contractTest(test: { name: string; fn(s: number): number }) {
  Deno.test({ name: test.name, fn: () => { assertEquals(test.fn(subject), 1); } });
}
contractTest({ name: "a", fn: (s) => s });
`,
    )
  ) {
    assertEquals(scan.findings, [], form);
    assertEquals(scan.notes, [], form);
  }
});

for (const name of ["fn", "check"]) {
  Deno.test(`a method shorthand ${name}(s) that asserts nothing is refused on the helper call's line (Issue #6437 review)`, () => {
    for (
      const [form, scan] of both(
        `function reg(test: { name: string; ${name}(s: number): void }) {
  Deno.test(test.name, () => test.${name}(1));
}
reg({ name: "a", ${name}(s) { assertEquals(s, 1); } });
reg({ name: "b", ${name}(s) { console.log(s); } });
`,
      )
    ) {
      assertEquals(
        scan.findings.map((f) => [f.rule, f.line]),
        [["no-assertion", at(form, 5)]],
        form,
      );
      assertEquals(scan.notes, [], form);
    }
  });
}

// A value method of a parameter beside a bare callback parameter: the bare
// callback is judged as before (Issue #5233), typed or untyped.
for (
  const params of [
    "input: string[], fn: (s: string) => void",
    "input, fn",
  ]
) {
  Deno.test(`fn(input.join()) with (${params}) is judged by the callback each call passes (Issue #6437 review)`, () => {
    for (
      const [form, scan] of both(`function reg(${params}) {
  Deno.test("x", () => {
    fn(input.join());
  });
}
reg([a], (s) => {
  assertEquals(s, "a");
});
reg([b], (s) => {
  console.log(s);
});
`)
    ) {
      assertEquals(
        scan.findings.map((f) => [f.rule, f.line]),
        [["no-assertion", at(form, 9)]],
        form,
      );
      assertEquals(scan.notes, [], form);
    }
  });
}

for (const params of ["name: string", "name"]) {
  Deno.test(`a test that only calls a string parameter's method is refused (${params}) (Issue #6437 review)`, () => {
    const helper = `function reg(${params}) {
  Deno.test(name, () => {
    console.log(name.trim());
  });
}
`;
    for (const [form, scan] of both(`${helper}reg("a");\n`)) {
      // Untyped, the parameter could hold a callback, so the scan judges it
      // at the call: a string literal has only built-in methods.
      const line = params === "name" ? 6 : 2;
      assertEquals(
        scan.findings.map((f) => [f.rule, f.line]),
        [["no-assertion", at(form, line)]],
        form,
      );
      assertEquals(scan.notes, [], form);
    }
  });
}

// --- Unresolved arguments stay notes (Issue #6437 second review) ---

Deno.test("an options-object call cut by the end of the hunk is a note on its line (Issue #6437 review)", () => {
  const scan = scanDummyTests(edited(
    FILE,
    `${OPTIONS_HELPER}contractTest({
  name: "a",
  fn: (s) => {
    console.log(s);
`,
  ));
  assertEquals(scan.findings, []);
  assertEquals(scan.notes, [{
    file: FILE,
    line: at("edited", 4),
    kind: "unseen",
  }]);
});

for (
  const [label, helper, call] of [
    [
      "a call-level spread",
      `function reg(name: string, test: Case) {
  Deno.test(name, () => test.fn(1));
}
`,
      "reg(...pair);",
    ],
    [
      "an omitted argument with a default",
      `function reg(name: string, test: Case = shared) {
  Deno.test(name, () => test.fn(1));
}
`,
      "reg(1);",
    ],
    [
      "an omitted destructured argument with a default",
      `function reg(name: string, { fn }: Case = shared) {
  Deno.test(name, () => fn(1));
}
`,
      "reg(1);",
    ],
  ]
) {
  Deno.test(`${label} is a note on the helper call's line (Issue #6437 review)`, () => {
    for (const [form, scan] of both(`${helper}${call}\n`)) {
      assertEquals(scan.findings, [], form);
      assertEquals(
        scan.notes,
        [{ file: FILE, line: at(form, 4), kind: "unseen" }],
        form,
      );
    }
  });
}

for (
  const [label, helper] of [
    [
      "destructured",
      `function reg({ name, setup, fn }: Case) {
  Deno.test(name, () => { setup(); fn(1); });
}
`,
    ],
    [
      "an options object",
      `function reg(test: Case) {
  Deno.test(test.name, () => { test.setup(); test.fn(1); });
}
`,
    ],
  ]
) {
  Deno.test(`${label}: a resolved setup beside a spread that may hold fn is a note (Issue #6437 review)`, () => {
    for (
      const [form, scan] of both(
        `${helper}reg({ name: "a", setup: () => { db.seed(); }, ...shared });\n`,
      )
    ) {
      assertEquals(scan.findings, [], form);
      assertEquals(
        scan.notes,
        [{ file: FILE, line: at(form, 4), kind: "unseen" }],
        form,
      );
    }
  });
}

Deno.test("an absent optional setup beside an asserting fn is accepted (Issue #6437 review)", () => {
  for (
    const [form, scan] of both(`function reg(test: Case) {
  Deno.test(test.name, () => { test.setup?.(); test.fn(1); });
}
reg({ name: "a", fn: (s) => { assertEquals(s, 1); } });
reg({ name: "b", fn: (s) => { console.log(s); } });
`)
  ) {
    assertEquals(
      scan.findings.map((f) => [f.rule, f.line]),
      [["no-assertion", at(form, 5)]],
      form,
    );
    assertEquals(scan.notes, [], form);
  }
});

// --- Comments and unnamed entries in the options object (Issue #6437 third review) ---

const COMMENTED_CALLS: Array<[string, (body: string) => string]> = [
  [
    "a line comment above fn",
    (body) =>
      `reg({
  name: "a",
  // the value is passed through
  fn: (s) => { ${body} },
});`,
  ],
  [
    "a trailing comment on the entry before fn",
    (body) =>
      `reg({
  name: "a", // short
  fn: (s) => { ${body} },
});`,
  ],
  [
    "a doc comment above a method",
    (body) =>
      `reg({
  name: "a",
  /** the test */
  fn(s) { ${body} },
});`,
  ],
];

const REG_HELPER = `function reg(test: Case) {
  Deno.test(test.name, () => test.fn(1));
}
`;

for (const [label, call] of COMMENTED_CALLS) {
  Deno.test(`${label}: the callback is judged (Issue #6437 review)`, () => {
    for (
      const [form, scan] of both(
        `${REG_HELPER}${call("assertEquals(s, 1);")}\n`,
      )
    ) {
      assertEquals(scan.findings, [], form);
      assertEquals(scan.notes, [], form);
    }
    for (
      const [form, scan] of both(`${REG_HELPER}${call("console.log(s);")}\n`)
    ) {
      assertEquals(
        scan.findings.map((f) => [f.rule, f.line]),
        [["no-assertion", at(form, 4)]],
        form,
      );
    }
  });
}

for (
  const [label, call] of [
    ["a quoted key", `reg({ name: "a", "fn": (s) => { console.log(s); } });`],
    [
      "a computed key",
      `reg({ name: "a", [key]: (s) => { console.log(s); } });`,
    ],
    [
      "a generic method",
      `reg({ name: "a", fn<T>(s: T) { console.log(s); } });`,
    ],
    [
      "a commented spread",
      `reg({
  name: "a",
  // the rest
  ...shared,
});`,
    ],
  ]
) {
  Deno.test(`${label} is never a finding (Issue #6437 review)`, () => {
    for (const [form, scan] of both(`${REG_HELPER}${call}\n`)) {
      assertEquals(scan.findings, [], form);
      assertEquals(
        scan.notes,
        [{ file: FILE, line: at(form, 4), kind: "unseen" }],
        form,
      );
    }
  });
}

for (
  const helper of [
    `function reg(fn: (s: string) => void, input = []) {
  Deno.test("x", () => { fn(input.join()); });
}
`,
    `function reg(name: string, fn: (s: number) => void, opts: Opts = {}) {
  Deno.test(name, () => { opts.setup?.(); fn(1); });
}
`,
  ]
) {
  const args = helper.includes("input") ? "" : '"a", ';
  Deno.test(
    `an omitted argument beside a bare callback is judged by the callback (${
      helper.slice(0, helper.indexOf(")"))
    }) (Issue #6437 review)`,
    () => {
      for (
        const [form, scan] of both(`${helper}reg(${args}(s) => {
  assertEquals(s, 1);
});
reg(${args}(s) => {
  console.log(s);
});
`)
      ) {
        assertEquals(
          scan.findings.map((f) => [f.rule, f.line]),
          [["no-assertion", at(form, 7)]],
          form,
        );
        assertEquals(scan.notes, [], form);
      }
    },
  );
}
