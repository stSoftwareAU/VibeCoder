/**
 * Tests for the guest silence watch (Issue #5161).
 *
 * Australian English spelling throughout (behaviour, colour, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import type {
  EvidenceInvocation,
  EvidenceSeams,
} from "../lib/hard_kill_evidence.ts";
import {
  checkGuestSilence,
  DEFAULT_GUEST_SILENCE_SECONDS,
  GUEST_EXITED_REASON,
  GUEST_SILENCE_SECONDS_ENV,
  guestSilenceReason,
  resolveGuestSilenceSeconds,
} from "../lib/guest_silence_watch.ts";

const NOW = 1_800_000_000_000;

function fakeSeams(options: {
  files?: { name: string; mtimeMs: number }[];
  probes?: (call: number) => EvidenceInvocation | Promise<EvidenceInvocation>;
  listThrows?: boolean;
}): { seams: EvidenceSeams; runs: string[][]; lists: string[] } {
  const runs: string[][] = [];
  const lists: string[] = [];
  const seams: EvidenceSeams = {
    runRuntime: (args) => {
      runs.push([...args]);
      return Promise.resolve(
        options.probes?.(runs.length) ??
          { code: 0, stdout: "", stderr: "" },
      );
    },
    listLogFiles: (dir) => {
      lists.push(dir);
      if (options.listThrows) return Promise.reject(new Error("no such dir"));
      return Promise.resolve(options.files ?? []);
    },
    readTail: () => Promise.resolve(""),
    writeFile: () => Promise.resolve(),
    diskReading: () => Promise.resolve(null),
    memoryReading: () => Promise.resolve({ level: "unknown" }),
    hostname: () => "test-host",
    timeout: () => ({
      promise: new Promise<void>(() => {}),
      cancel: () => {},
    }),
  };
  return { seams, runs, lists };
}

const SILENT_LOG = [{ name: "worker.log", mtimeMs: NOW - 1200_000 }];
const base = {
  containerName: "vibe-coder-1",
  evidenceDir: "/logs",
  silenceSeconds: 900,
  nowMs: NOW,
  now: () => NOW,
};

Deno.test("checkGuestSilence - silent log and both probes failing is wedged", async () => {
  const { seams } = fakeSeams({
    files: SILENT_LOG,
    probes: (call) => ({ code: 1, stdout: "", stderr: `down ${call}` }),
  });
  const verdict = await checkGuestSilence(seams, base);
  assertEquals(verdict.wedged, true);
  assertEquals(verdict.silentSeconds, 1200);
  assertStringIncludes(verdict.detail, "exit 1");
  assertEquals(
    guestSilenceReason(verdict.silentSeconds!),
    "the launcher's watchdog found the guest silent for 1200s and not answering",
  );
});

Deno.test("checkGuestSilence - a probe that throws counts as failed", async () => {
  const { seams } = fakeSeams({
    files: SILENT_LOG,
    probes: () => {
      throw new Error("exec hung up");
    },
  });
  const verdict = await checkGuestSilence(seams, base);
  assertEquals(verdict.wedged, true);
  assertStringIncludes(verdict.detail, "exec hung up");
});

Deno.test("checkGuestSilence - the second probe answering is not wedged", async () => {
  const { seams } = fakeSeams({
    files: SILENT_LOG,
    probes: (call) => ({ code: call === 1 ? 1 : 0, stdout: "", stderr: "" }),
  });
  const verdict = await checkGuestSilence(seams, base);
  assertEquals(verdict.wedged, false);
  assertStringIncludes(verdict.detail, "answered");
});

Deno.test("checkGuestSilence - a log younger than the threshold runs no probe", async () => {
  const { seams } = fakeSeams({
    files: [{ name: "worker.log", mtimeMs: NOW - 60_000 }],
  });
  const verdict = await checkGuestSilence(seams, base);
  assertEquals(verdict.wedged, false);
  assertEquals(verdict.silentSeconds, 60);
});

Deno.test("checkGuestSilence - no worker log is not wedged", async () => {
  const { seams } = fakeSeams({
    files: [{ name: "other.log", mtimeMs: 0 }],
  });
  const verdict = await checkGuestSilence(seams, base);
  assertEquals(verdict.wedged, false);
});

Deno.test("checkGuestSilence - a listing failure is not wedged and names the cause", async () => {
  const { seams } = fakeSeams({ listThrows: true });
  const verdict = await checkGuestSilence(seams, base);
  assertEquals(verdict.wedged, false);
  assertStringIncludes(verdict.detail, "no such dir");
});

Deno.test("checkGuestSilence - a threshold of 0 disables the check without listing", async () => {
  const { seams } = fakeSeams({ files: SILENT_LOG });
  const verdict = await checkGuestSilence(seams, {
    ...base,
    silenceSeconds: 0,
  });
  assertEquals(verdict.wedged, false);
  assertStringIncludes(verdict.detail, "disabled");
});

Deno.test("resolveGuestSilenceSeconds - default, disabled, set and invalid values", () => {
  const env = (value: string | undefined) => (name: string) =>
    name === GUEST_SILENCE_SECONDS_ENV ? value : undefined;
  assertEquals(
    resolveGuestSilenceSeconds(env(undefined)),
    DEFAULT_GUEST_SILENCE_SECONDS,
  );
  assertEquals(
    resolveGuestSilenceSeconds(env("")),
    DEFAULT_GUEST_SILENCE_SECONDS,
  );
  assertEquals(resolveGuestSilenceSeconds(env("0")), 0);
  assertEquals(resolveGuestSilenceSeconds(env("1200")), 1200);
  assertEquals(
    resolveGuestSilenceSeconds(env("abc")),
    DEFAULT_GUEST_SILENCE_SECONDS,
  );
  assertEquals(
    resolveGuestSilenceSeconds(env("-5")),
    DEFAULT_GUEST_SILENCE_SECONDS,
  );
});

Deno.test("checkGuestSilence - logging resumed during failed probes prevents reap", async () => {
  const files = [{ name: "worker.log", mtimeMs: NOW - 1200_000 }];
  const { seams } = fakeSeams({
    files,
    probes: () => {
      files[0]!.mtimeMs = NOW;
      return { code: 1, stdout: "", stderr: "exec unavailable" };
    },
  });
  assertEquals((await checkGuestSilence(seams, base)).wedged, false);
});

Deno.test("checkGuestSilence - unavailable fresh evidence prevents reap", async () => {
  const options = {
    files: SILENT_LOG,
    listThrows: false,
    probes: () => {
      options.listThrows = true;
      return { code: 1, stdout: "", stderr: "unavailable" };
    },
  };
  const { seams } = fakeSeams(options);
  assertEquals((await checkGuestSilence(seams, base)).wedged, false);
});

Deno.test("successful guest exit shortens recovery only with fresh Apple lifecycle evidence (Issue #6197)", async (t) => {
  const name = base.containerName;
  const exit = `${
    new Date(NOW - 120_000).toISOString()
  } info vminitd: id: ${name}, status: 0 managed process exit\r\n`;
  const closing = `${
    new Date(NOW - 119_000).toISOString()
  } info vminitd: id: ${name} closing relay for StandardIO stdout\r\n`;
  const start = `${
    new Date(NOW - 118_000).toISOString()
  } info vminitd: id: ${name} starting managed process\r\n`;
  const cases = [
    { label: "exit and relay close", boot: exit + closing, expected: true },
    { label: "no exit", boot: closing, expected: false },
    {
      label: "failed exit recheck below ordinary threshold",
      boot: exit,
      recheckFails: true,
      expected: false,
    },
    {
      label: "failed exit recheck at ordinary threshold",
      boot: exit,
      recheckFails: true,
      logAge: 900_000,
      expected: true,
    },
    {
      label: "failed exit recheck above ordinary threshold",
      boot: exit,
      recheckFails: true,
      logAge: 1200_000,
      expected: true,
    },
    {
      label: "logging resumes despite ordinary silence and failed exit recheck",
      boot: exit,
      recheckFails: true,
      logAge: 1200_000,
      bootResumes: true,
      expected: false,
    },
    {
      label: "nonzero exit",
      boot: exit.replace("status: 0", "status: 1"),
      expected: false,
    },
    {
      label: "another container",
      boot: exit.replace(name, name + "2"),
      expected: false,
    },
    { label: "quoted exit", boot: "quoted: " + exit, expected: false },
    {
      label: "old exit",
      boot: exit.replace(
        new Date(NOW - 120_000).toISOString(),
        new Date(NOW - 240_000).toISOString(),
      ),
      expected: false,
    },
    {
      label: "future exit",
      boot: exit.replace(
        new Date(NOW - 120_000).toISOString(),
        new Date(NOW + 120_000).toISOString(),
      ),
      expected: false,
    },
    { label: "restart", boot: exit + start, expected: false },
    {
      label: "Docker application quotes lifecycle output",
      boot: exit,
      runtime: "docker",
      expected: false,
    },
    { label: "boot command fails", boot: exit, code: 1, expected: false },
    { label: "boot command throws", boot: exit, throws: true, expected: false },
    {
      label: "oversized boot log",
      boot: "x".repeat(1_000_001) + exit,
      expected: false,
    },
    { label: "disabled", boot: exit, silence: 0, expected: false },
    { label: "responsive guest", boot: exit, answers: true, expected: false },
    {
      label: "second probe answers",
      boot: exit,
      secondAnswers: true,
      expected: false,
    },
    { label: "logging resumes", boot: exit, resumes: true, expected: false },
    {
      label: "restart during probes",
      boot: exit,
      restarts: true,
      expected: false,
    },
    {
      label: "logging resumes during boot recheck",
      boot: exit,
      bootResumes: true,
      expected: false,
    },
    {
      label: "unavailable fresh listing",
      boot: exit,
      listFails: true,
      expected: false,
    },
    {
      label: "exit grace not elapsed",
      boot: exit.replace(
        new Date(NOW - 120_000).toISOString(),
        new Date(NOW - 59_000).toISOString(),
      ),
      expected: false,
    },
    {
      label: "exit grace boundary",
      boot: exit.replace(
        new Date(NOW - 120_000).toISOString(),
        new Date(NOW - 60_000).toISOString(),
      ),
      expected: true,
    },
  ];
  for (const c of cases) {
    await t.step(c.label, async () => {
      const files = [{
        name: "worker.log",
        mtimeMs: NOW - (c.logAge ?? 121_000),
      }];
      const { seams } = fakeSeams({ files });
      let probes = 0;
      seams.listLogFiles = () =>
        c.listFails && probes > 0
          ? Promise.reject(new Error("listing unavailable"))
          : Promise.resolve(files);
      seams.runRuntime = (args) => {
        if (args[0] === "logs") {
          if (c.bootResumes && probes > 0) files[0]!.mtimeMs = NOW;
          if (c.throws || (c.recheckFails && probes > 0)) {
            throw new Error("boot unavailable");
          }
          return Promise.resolve({
            code: c.code ?? 0,
            stdout: c.boot + (c.restarts && probes > 0 ? start : ""),
            stderr: "",
          });
        }
        probes++;
        if (c.resumes) files[0]!.mtimeMs = NOW;
        return Promise.resolve({
          code: c.answers || (c.secondAnswers && probes === 2) ? 0 : 1,
          stdout: "",
          stderr: "no answer",
        });
      };
      const verdict = await checkGuestSilence(seams, {
        ...base,
        runtimeExecutable: c.runtime ?? "container",
        silenceSeconds: c.silence ?? 900,
      });
      assertEquals(verdict.wedged, c.expected);
      if (c.expected) {
        assertEquals(
          verdict.wedged && verdict.reason,
          c.recheckFails
            ? guestSilenceReason((c.logAge ?? 121_000) / 1000)
            : GUEST_EXITED_REASON,
        );
        assertStringIncludes(verdict.detail, "2 exec probes failed");
      }
    });
  }
});
