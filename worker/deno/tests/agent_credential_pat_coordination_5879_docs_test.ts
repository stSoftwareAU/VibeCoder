/**
 * Issue #5879 — docs/AGENT-ACCOUNTABILITY.md, in its identity-delegation theme,
 * promises that the coding agent's own GitHub credential is separate from the
 * shared worker PAT, says what still reaches that PAT (coordination with
 * #5861), and says CI secrets are separate from the agent credential.
 *
 * Only prose holds that promise: no module holds the coordination with #5861 or
 * the separation of CI secrets from the agent credential as a value. The pins
 * below fail if the bullet is dropped or reworded; the live checks fail if the
 * module the bullet links is moved, or the SECURITY.md section it cites for the
 * PAT fallback is renamed or stops stating the fallback.
 */

import { assert } from "@std/assert";
import {
  assertPins,
  flat,
  readRepoDoc,
  section,
  withoutSection,
} from "./support/markdown_docs.ts";

const THEME = "Theme 2 — Identity delegation";

Deno.test("the identity section records that the agent's per-run credential is separate from the worker PAT and from CI secrets, and names what still reaches the PAT (Issue #5879)", async () => {
  const doc = await readRepoDoc("docs/AGENT-ACCOUNTABILITY.md");
  const body = section(doc, THEME);

  assertPins(body, [
    "The coding agent's own GitHub credential is separate from that PAT",
    "Coordination with #5861",
    "What still reaches the PAT",
    "CI credentials are separate from agent credentials",
    "never handed to the agent by this path",
    "Not yet retired: the PAT stays live until the owner revokes it",
  ]);

  // The linked implementing module is computed from the live module, not retyped.
  const modulePath = new URL("../lib/agent_run_credential.ts", import.meta.url);
  assert((await Deno.stat(modulePath)).isFile);
  const marker = "worker/deno/lib/";
  const at = modulePath.pathname.lastIndexOf(marker);
  assert(at !== -1, `${modulePath.pathname} is not under ${marker}`);
  const repoRelative = modulePath.pathname.slice(at);
  assert(
    flat(body).includes(repoRelative),
    `the identity section does not link ${repoRelative}`,
  );

  // Negative control: the coordination bullet lives only in this section.
  assert(
    !flat(withoutSection(doc, THEME)).includes("Coordination with #5861"),
    "the coordination bullet appears outside the identity section",
  );
});

Deno.test("the PAT fallback the identity section cites is the SECURITY.md section that states it (Issue #5879)", async () => {
  const body = section(
    await readRepoDoc("docs/AGENT-ACCOUNTABILITY.md"),
    THEME,
  );
  assert(flat(body).includes("GitHub App Auth Fallback"));

  const security = section(
    await readRepoDoc("SECURITY.md"),
    "GitHub App Auth Fallback",
  );
  assertPins(security, [
    "falls back to the ambient",
    "an agent launch does not fall back",
  ]);
});
