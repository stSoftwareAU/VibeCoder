#!/bin/bash
# Write the image's sudo rule and validate it (Issue #6069).
#
# The rule lets `vibe` run commands as `agent`, and grants `agent` nothing. It
# is a DE-escalation: `agent` holds strictly fewer privileges than `vibe` and
# owns no credentials, so the direction of the grant is what makes it safe.
# The command is deliberately not pinned to a path — the thing being run is
# the repository's own `quality.sh`, repository-controlled by definition,
# which is precisely why it must not run as the worker.
#
# The one env_keep grant preserves CARGO_BUILD_JOBS (the guest's cargo job
# cap, Issue #4225) across the drop. The worker's own dropped commands carry
# the cap through sudo in argv (`sudoCarriedEnv`, Issue #5626), but the
# agent's own typed `sudo -u agent` commands cannot be wrapped: without the
# grant `env_reset` strips the cap, a `sudo -u agent cargo test` runs one job
# per vCPU, and a full-workspace build exhausts the guest until the memory
# floor stops every active run (Issue #4815). The grant preserves nothing the
# caller does not already hold — the agent runs as `vibe` and controls its own
# environment — and it carries no SETENV tag. The scope is `Defaults>agent`,
# the account the command runs AS: `Defaults>vibe` parses but matches nothing on
# this drop, so the cap would still be stripped. The last line proves the cap
# survives the drop, and fails the image build if it does not.
#
# Kept as a script rather than a printf in the Containerfile so these comments
# stay out of the stripped Containerfile the image builds from (Issue #4393).
set -euo pipefail

printf 'vibe ALL=(agent) NOPASSWD: ALL\n' > /etc/sudoers.d/vibe-agent
printf 'Defaults>agent env_keep += "CARGO_BUILD_JOBS"\n' >> /etc/sudoers.d/vibe-agent
chmod 0440 /etc/sudoers.d/vibe-agent
visudo -cf /etc/sudoers.d/vibe-agent
test "$(runuser -u vibe -- env CARGO_BUILD_JOBS=2 sudo -n -H -u agent printenv CARGO_BUILD_JOBS)" = 2
