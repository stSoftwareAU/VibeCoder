/** Per-repository qualification: distribute a snapshot, never a central runtime gate. */
import type { WorkflowSpec } from "./workflow_definitions.ts";
import { pinnedAction } from "./pinned_actions.ts";
import {
  assessFleetAdvisoryWorkflow,
  FLEET_ADVISORY_GROUPS,
} from "./fleet_advisory_workflow.ts";
import tools from "../../../container/tools.json" with { type: "json" };

const deno = tools.images.find((image) => image.provides.includes("deno"))!.tag
  .replace("bin-", "");
const rust = tools.toolchains.find((tool) => tool.id === "rust")!.version;
const setup = `      - uses: ${pinnedAction("denoland/setup-deno")}
        with:
          deno-version: ${deno}
      - uses: ${pinnedAction("dtolnay/rust-toolchain")}
        with:
          toolchain: ${rust}`;
const checkout = `      - uses: ${pinnedAction("actions/checkout")}
        with:
          persist-credentials: false`;
const base = `      - uses: ${pinnedAction("actions/checkout")}
        with:
          ref: \${{ github.event.pull_request.base.sha }}
          path: base
          persist-credentials: false`;

export const fleetAdvisorySpec: WorkflowSpec = {
  id: "dependency-qualification",
  name: "Fix-aware dependency qualification",
  appliesTo: ["Deno", "Rust"],
  rootProjectMarkers: ["deno.lock", "Cargo.lock"],
  triggers: ["pull_request", "schedule", "workflow_dispatch"],
  detectionPatternGroups: FLEET_ADVISORY_GROUPS,
  assessWorkflow: assessFleetAdvisoryWorkflow,
  suggestedFilename: "dependency-qualification.yml",
  category: "security",
  requiredCheckJobs: ["qualification"],
  supportingFiles: [{
    path: "quality/fleet-advisory.js",
    source:
      "https://api.github.com/repos/stSoftwareAU/VibeCoder/git/blobs/12bd8c0f1f92407e15077185231a3dd828d81e31",
    sha256: "38ef87e8f36f52d5c713a696f19addd0c6e69e503c87a9de2b2ead6321477c15",
  }],
  implementationNotes:
    'Download the content-addressed blob with `gh api -H "Accept: application/vnd.github.raw+json" repos/stSoftwareAU/VibeCoder/git/blobs/12bd8c0f1f92407e15077185231a3dd828d81e31 > quality/fleet-advisory.js`, verify the published SHA-256, and commit the gate snapshot in this repository. It runs without remote module imports. Configure `quality/dependency-audit.json` with the repository\'s `cargoMinimumAgeHours` when Cargo is present, any exact inventory exclusions, and `trustedAuthors` when adopting legacy issues from another fleet account. Deno reads its own adjacent deno.json/deno.jsonc minimum age. Preserve every deliberate dependency edit. Replace unconditional PR vulnerability-only audit gates with this qualification check; retain scanner-only reporting on a schedule if required. Require the qualification matrix checks under branch protection or the existing required Quality job, including unchanged lockfiles. A registry or scan failure remains a failure. This workflow does not replace native build/test checks.',
  template: `name: Dependency qualification
on:
  pull_request:
    branches: [Develop, main, milestone/*]
    types: [opened, synchronize, reopened, ready_for_review]
  schedule:
    - cron: '23 6 * * *'
  workflow_dispatch:

permissions:
  contents: read
concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}

jobs:
  inventory:
    if: github.event_name == 'pull_request' && !github.event.pull_request.draft
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    outputs:
      inventories: \${{ steps.discover.outputs.inventories }}
    steps:
${checkout}
${base}
${setup}
      - id: discover
        run: |
          set -euo pipefail
          deno run --no-config --no-lock --allow-read --allow-run --allow-env quality/fleet-advisory.js inventory --base-root base > "$RUNNER_TEMP/advisory-inventories.json"
          inventories=$(jq -ce '.inventories' "$RUNNER_TEMP/advisory-inventories.json")
          printf 'inventories=%s\\n' "$inventories" >> "$GITHUB_OUTPUT"

  qualify:
    if: github.event_name == 'pull_request' && !github.event.pull_request.draft
    needs: inventory
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    strategy:
      fail-fast: false
      matrix:
        inventory: \${{ fromJSON(needs.inventory.outputs.inventories) }}
    steps:
${checkout}
${base}
${setup}
      - name: Qualify exact merge candidate
        env:
          INVENTORY: \${{ matrix.inventory }}
        run: |
          set -euo pipefail
          deno run --no-config --no-lock --allow-read --allow-write --allow-run --allow-env --allow-net quality/fleet-advisory.js qualify --inventory "$INVENTORY" --base-root base

  qualification:
    if: always() && github.event_name == 'pull_request' && !github.event.pull_request.draft
    needs: [inventory, qualify]
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    steps:
      - name: Require complete qualification
        env:
          INVENTORY_RESULT: \${{ needs.inventory.result }}
          QUALIFY_RESULT: \${{ needs.qualify.result }}
        run: |
          set -euo pipefail
          test "$INVENTORY_RESULT" = success
          test "$QUALIFY_RESULT" = success

  track:
    if: github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch))
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
      issues: write
    concurrency:
      group: dependency-advisory-tracking
      cancel-in-progress: false
    env:
      ADVISORY_DEFAULT_BRANCH: \${{ github.event.repository.default_branch }}
      GH_TOKEN: \${{ github.token }}
    steps:
${checkout}
${setup}
      - name: Reconcile default-branch findings
        run: |
          set -euo pipefail
          deno run --no-config --no-lock --allow-read --allow-write --allow-run --allow-env --allow-net quality/fleet-advisory.js track
`,
};
