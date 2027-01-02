#!/bin/bash
set -euo pipefail

# Cron entrypoint - thin, trusted, host-side launcher.
#
# The worker runs inside a container by default (Issue #4060). This script is
# the containment boundary, so it is deliberately small enough to audit: it
# asks the Deno "container-launch-plan" command what to run, then runs exactly
# that. Every decision - which runtime, which image, which mounts, which
# privilege flags - is made in worker/deno/lib/container_launch.ts, so code
# running inside the container cannot broaden its own mounts or capabilities
# by editing shell here.
#
# Containment is mandatory (Issue #4): container is the only run mode. The
# host program's "run-mode" command (Issues #4146, #6367) is still consulted
# once up front, so a
# .config.json (or VIBE_RUN_MODE) naming a removed mode - the former native
# and macOS seatbelt opt-ins - fails loud with the removal explained, rather
# than being silently run in a container the operator did not know they were
# getting. An absent container runtime is a loud failure, never a fallback to
# the host (Issue #3234): there is no host path to fall back to.
#
# Steps:
#   1. Locate Deno and install the matching host Rust executable.
#   2. Update the worker checkout - origin's default branch, or the pinned
#      ref when update_mode is frozen (Issues #512, #624).
#      Recheck the host Rust executable after the checkout update.
#   3. Notify a pinned host when a newer release exists (Issue #690).
#   4. Build the launch plan (runtime detection, image reference, mounts).
#   5. Build the image when the content-derived reference is absent.
#   6. Launch the container, propagate SIGTERM/SIGINT, and exit with the
#      container's exit status so loop.sh / launchd / cron / systemd see real
#      failures.
#
# Issue #919:  Simplified from inline bash to a thin Deno launcher.
# Issue #3504: Dropped the run_core.sh shadow-copy.
# Issue #4065: Cut over to a containerised launch - no supported runtime is a
#              loud non-zero exit, never a fallback to running on the host.
# Issue #4072: Record the phase reached, so the supervisor's self-heal backoff
#              can tell a host that cannot rebuild its environment from a
#              worker that crashed inside a perfectly good container.
# Issue #4148: Restored the host-native path from before #4065 behind the #4146
#              opt-in; Issue #4 removed it again (and the #4300 seatbelt mode)
#              - containment is mandatory.
# Issue #4173: Outer kill-and-reap watchdog. A wedged container VM leaves the
#              host-side `container run` client waiting for ever, which blocked
#              this launcher - and loop.sh behind it - for three hours on
#              host-23. The wait now runs under the plan's `watchdog` deadline,
#              and a stale worker container is reaped before the launch.
# Issue #5161: An early check beside that deadline: a guest whose worker log
#              has gone silent and whose `container exec` no longer answers is
#              reaped well before the deadline (VIBE_GUEST_SILENCE_CHECK_SECONDS).
# Issue #512:  The worker checkout is updated here, on the host, before the
#              launch plan is built - the prerequisite for mounting it
#              read-only (Issue #509). A failed update is a warning, never a
#              refused launch, and VIBE_SKIP_CHECKOUT_UPDATE turns it off for
#              a development checkout or a CI tree.
# Issue #1072: A run stopped by a signal declares it, so the supervisor counts
#              a deliberate stop as a stop. This launcher exits with the
#              runtime client's own status, which is 255 when the container is
#              stopped under it - indistinguishable from a crash, and three of
#              them escalated a host that was working (Issues #879, #1072).
# Issue #690:  A frozen host behind the newest release is told so at launch -
#              one line naming both versions and the upgrade command. The
#              check never blocks the launch: a failure is a warning.

BASE_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
cd "${BASE_DIR}"

# Phase marker for the supervisor (loop.sh / loop.ps1 read this alongside the
# exit status). Best-effort by design: an unwritable marker degrades the
# supervisor's attribution, it must not stop the worker from launching - but it
# says so on stderr rather than failing quietly (Issue #3234).
VIBE_STATE_DIR="${VIBE_STATE_DIR:-${HOME:-/tmp}/.vibe-coder}"
LAUNCH_PHASE_FILE="${VIBE_LAUNCH_PHASE_FILE:-${VIBE_STATE_DIR}/last-launch-phase}"
record_phase() {
  if ! { mkdir -p "$(dirname "${LAUNCH_PHASE_FILE}")" &&
    printf '%s\n' "$1" >"${LAUNCH_PHASE_FILE}"; } 2>/dev/null; then
    echo "[run.sh] warning: cannot record launch phase to ${LAUNCH_PHASE_FILE}" >&2
  fi
}

# Where a run stopped from outside says so (Issue #1072).
#
# This launcher forwards a termination signal to the runtime client and exits
# with THAT client's status - 255 on the fleet's macOS hosts when its container
# is stopped under it - so the status cannot tell a deliberate stop from a
# crash. Issue #879 counted an operator's own `kill` towards the escalation
# streak and then pointed the reader at the container runtime; #1072 is the
# same report from the same host. The signal trap writes what it knows, and the
# outcome recorder consumes it.
LAUNCH_TERMINATION_FILE="${VIBE_LAUNCH_TERMINATION_FILE:-${VIBE_STATE_DIR}/last-launch-termination}"
record_termination() {
  local declared_ms
  declared_ms="$(( $(date +%s) * 1000 ))"
  if ! { mkdir -p "$(dirname "${LAUNCH_TERMINATION_FILE}")" &&
    printf '{"signal":"%s","declaredAtMs":%s}\n' "$1" "${declared_ms}" \
      >"${LAUNCH_TERMINATION_FILE}"; } 2>/dev/null; then
    echo "[run.sh] warning: cannot record the termination signal to" \
      "${LAUNCH_TERMINATION_FILE} - this stop will be counted as a failure" >&2
  fi
}

record_phase runtime_detection
# Cleared before anything else: the marker describes the run that writes it, so
# a leftover from a run whose outcome was never recorded must never explain
# this one. The recorder consumes it as well, and refuses a stale one - three
# ways for one file, because believing it wrongly silences a real failure.
rm -f "${LAUNCH_TERMINATION_FILE}" 2>/dev/null || true

# PATH bootstrap for cron/launchd environments. The caller's PATH stays
# authoritative and the usual install locations are appended, so an operator
# who installed Deno or the container runtime somewhere unusual still wins.
FALLBACK_PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
if [[ -n "${PATH:-}" ]]; then
  export PATH="${PATH}:${FALLBACK_PATH}"
else
  export PATH="${FALLBACK_PATH}"
fi

# Locate Deno
DENO_CMD=""
for candidate in deno "${HOME}/.deno/bin/deno" /opt/homebrew/bin/deno /usr/local/bin/deno; do
  if command -v "${candidate}" >/dev/null 2>&1; then
    DENO_CMD="${candidate}"
    break
  fi
done

if [[ -z "${DENO_CMD}" ]]; then
  echo "Error: Deno not found" >&2
  exit 1
fi

# Bootstrap before log-dir/run-mode, which the host program answers (Issue
# #6365). Returns the installer's status rather than relying on set -e, so a
# caller can treat the pre-update attempt as non-fatal (PR #6321 review).
VIBECODER_CMD=""
ensure_host_vibecoder() {
  local installed
  installed=$(bash "${BASE_DIR}/infra/host/ensure-vibecoder.sh" "${BASE_DIR}" "${VIBE_STATE_DIR}/bin") || return $?
  use_host_vibecoder "${installed}"
}
use_host_vibecoder() {
  VIBECODER_CMD=$1
  PATH="$(dirname "$VIBECODER_CMD"):$PATH"
  export PATH
}

CONTAINER_NAME="vibe-coder-$$"
# Set once the launch plan is built, so the EXIT trap can clean it up.
PLAN_FILE=""
# Marker the watchdog writes before it reaps, so the exit status can name the
# reason (Issue #4173). Set only once the container path starts the container.
WEDGE_MARKER=""
# Where the image build's output is captured, so a failed build can be
# classified by container-build-heal (Issue #4441). Set only when a build runs.
BUILD_LOG=""
# Where container-build-heal's own output is captured (Issue #1019). When the
# heal is what failed, this is the only account of why: the host log used to
# record the status it exited with and discard everything it said.
HEAL_LOG=""
# Where the pre-build egress probe writes its hop table and routing evidence
# (Issue #997). Set once the probe runs, and removed by the EXIT trap after the
# outcome record has quoted it.
EGRESS_LOG=""
# Where the container run client's stderr is captured, so a start the runtime
# refused can be quoted (Issue #711), and the FIFO it streams through. Both are
# set together, immediately before the container is started.
RUN_LOG=""
RUN_ERR_FIFO=""
# The log the outcome recorder quotes as evidence in its escalation (Issue
# #709). Set only on a path that is about to fail - a successful build's
# output is not what a later failure was caused by, and an alert that quoted
# it would point the reader at the wrong thing.
EVIDENCE_LOG=""

# Exit status container-build-heal reports for a build failure it does not
# cover, as opposed to 0 (healed - retry) or any other status (the heal itself
# failed). Kept in step with BUILD_NOT_HEALABLE_EXIT in
# worker/deno/commands/container_build_heal.ts by the launcher tests.
BUILD_NOT_HEALABLE_EXIT=3

# Exit status container-reap reports when another worker is already running on
# this host (Issue #26) - one worker per host, so this launch stops before it
# builds or launches anything, saying so plainly. Kept in step with
# ANOTHER_WORKER_RUNNING_EXIT in worker/deno/commands/container_reap.ts by the
# launcher tests.
ANOTHER_WORKER_RUNNING_EXIT=4

# Exit statuses container-egress-probe reports (Issue #997), as opposed to 0
# (a container reaches the network, or the probe could not run - carry on).
# Kept in step with EGRESS_BLOCKED_EXIT and NETWORK_DOWN_EXIT in
# worker/deno/commands/container_egress_probe.ts by the launcher tests.
EGRESS_BLOCKED_EXIT=3
EGRESS_NETWORK_DOWN_EXIT=4

# Exit status this launcher reports when it parks a host whose containers
# cannot reach the network while the host itself can. Kept in step with
# HOST_EGRESS_BLOCKED_EXIT_STATUS in
# worker/deno/lib/container_egress_probe.ts by the launcher tests.
HOST_EGRESS_BLOCKED_EXIT_STATUS=88

# A wedged helper must never wedge this launcher: the helpers below run under
# a time bound where the host has one (gtimeout on macOS, timeout on Linux).
TIMEOUT_CMD=""
for candidate in timeout gtimeout; do
  if command -v "${candidate}" >/dev/null 2>&1; then
    TIMEOUT_CMD="${candidate}"
    break
  fi
done

# Run a command under a time bound, where the host has one.
# Usage: bounded <seconds> <command> [args...]
bounded() {
  local seconds="$1"
  shift
  if [[ -n "${TIMEOUT_CMD}" ]]; then
    "${TIMEOUT_CMD}" "${seconds}" "$@"
  else
    "$@"
  fi
}

# Whether a `bounded` status means the BOUND ended the command, rather than
# the command ending itself (Issue #1020). `timeout` reports 124 when its
# SIGTERM expired the run and 137 when the SIGKILL that follows was what
# stopped it - the same pair SUPERVISOR_DEADLINE_EXIT_CODES names in
# worker/deno/lib/container_restart_backoff.ts. A command that ran to
# completion and failed has something to say about why; one the bound killed
# never got to say it, and reporting the two the same way sends the reader
# looking for words that were never written.
#
# Only ever true where a bound was actually applied: with no `timeout` on the
# host, 124 is the command's own status and means whatever it means.
# Usage: bounded_timed_out <status>
bounded_timed_out() {
  [[ -n "${TIMEOUT_CMD}" ]] || return 1
  (($1 == 124 || $1 == 137))
}

# ./run.sh upgrade - move this host onto the latest release (Issue #691).
#
# One .config.json rewrite: pinned_ref and all three pinned_tool_versions, and
# nothing else. It installs nothing, moves no checkout and starts no container
# - the next launch installs exactly what the pins name. Every decision lives
# in the Deno "upgrade" command, so this shell keeps no upgrade logic of its
# own, the same split worker-checkout-update uses below.
#
# Handled here, before the EXIT trap is installed: an upgrade is not a launch,
# so it must not be counted as a launch outcome by the self-heal backoff.
if [[ "${1:-}" == "upgrade" ]]; then
  upgrade_status=0
  bounded 300 "${DENO_CMD}" run \
    --frozen --lock="${BASE_DIR}/worker/deno/deno.lock" \
    --allow-env --allow-read --allow-write --allow-run \
    "${BASE_DIR}/worker/deno/mod.ts" upgrade \
    --base-dir "${BASE_DIR}" </dev/null || upgrade_status=$?
  exit "${upgrade_status}"
fi

# Keep the host awake for this launch, and only this launch (Issue #5738).
# GRQ-23 slept through its hourly runs: macOS idle sleep suspended the
# container mid-run, every timer fired late by the length of the sleep, and
# each run reached its deadline before the issue scan. `caffeinate -i -w $$`
# prevents idle system sleep until this shell exits, then exits by itself; a
# closed lid or the power button still sleeps the machine. Best-effort: its
# status is never collected (no `wait` here names it), so a caffeinate that
# fails changes nothing. Linux has no caffeinate and is left alone.
if command -v caffeinate >/dev/null 2>&1; then
  caffeinate -i -w "$$" </dev/null >/dev/null 2>&1 &
  echo "[run.sh] holding an idle-sleep assertion for this launch (caffeinate, PID $!)" >&2
elif [[ "$(uname -s)" == "Darwin" ]]; then
  echo "[run.sh] warning: caffeinate not found - this launch holds no idle-sleep assertion" >&2
fi

# Self-heal accounting (Issue #4072). Under cron / launchd / systemd / Task
# Scheduler there is no supervising process between runs, so the launcher
# records its own outcome: consecutive failures grow the backoff and, past the
# phase's threshold, escalate through the host's own `callbacks.host_failure`
# hook - never GitHub (Issue #2108). loop.sh and loop.ps1 set
# VIBE_SUPERVISOR_RECORDS_OUTCOME because they record the same outcome
# themselves - one failure must be counted once, not twice. Best-effort: a
# recorder that cannot run says so on stderr and never changes this launcher's
# exit status.
# Invoked from the EXIT trap below; shellcheck cannot see that call and reports
# it as never-invoked (SC2317 on older versions, SC2329 on newer ones).
#
# --allow-sys=hostname: the escalation this recorder sends names the machine it
# is about (Issues #633, #710). Without it `Deno.hostname()` is refused and
# every host reports as `unknown-host`, which is close to useless in a fleet
# whose hook receives them all. loop.sh has carried the flag since #633; the
# scheduler path through this launcher had not.
# shellcheck disable=SC2317,SC2329
record_outcome() {
  local status="$1"
  if [[ -n "${VIBE_SUPERVISOR_RECORDS_OUTCOME:-}" ]]; then
    return 0
  fi
  # --allow-sys=hostname: this record is what escalates, and the escalation is
  # titled for the host. Without the permission Deno.hostname() throws, the
  # report is filed as "unknown-host" - and the title is also its dedup key,
  # so every host in the fleet collapses onto one issue per phase and no
  # report can be traced to a machine. Issues #709, #710 and #711 arrived
  # exactly that way. loop.sh has carried the flag since Issue #633.
  #
  # --launch-log: the failing step's own output - the build's, when a build is
  # what failed (Issue #709), or the container capture, for every launch that
  # started one and did not exit 0 (Issues #711, #1029): the runtime client's
  # refusal when the container never started, and the worker's own error lines
  # when it started and the worker stopped itself. An escalation without it
  # names the phase and the status and nothing at all about why, which is the
  # difference between a report an operator can act on and one they cannot.
  if ! bounded 120 "${DENO_CMD}" run \
    --frozen --lock="${BASE_DIR}/worker/deno/deno.lock" \
    --allow-env --allow-read --allow-write --allow-run --allow-net \
    --allow-sys=hostname \
    "${BASE_DIR}/worker/deno/mod.ts" container-restart-backoff \
    --exit-status "${status}" \
    --termination-file "${LAUNCH_TERMINATION_FILE}" \
    ${EVIDENCE_LOG:+--launch-log "${EVIDENCE_LOG}"} </dev/null >/dev/null; then
    echo "[run.sh] warning: could not record launcher outcome ${status}" >&2
  fi
}

# shellcheck disable=SC2317,SC2329
# Remove a same-named network left by a crashed launch, create the internal
# network, start the proxy, and connect it. Any failure exits non-zero. The
# worker is never started on the runtime's open network (Issue #4047).
start_egress_sidecar() {
  if [[ ${#network_create_args[@]} -eq 0 || ${#network_remove_args[@]} -eq 0 ||
    ${#network_connect_args[@]} -eq 0 || ${#proxy_run_args[@]} -eq 0 ||
    ${#proxy_stop_args[@]} -eq 0 || -z "${PROXY_NAME}" || -z "${PROXY_BUNDLE}" ]]; then
    echo "Error: launch plan declares egress enforcement but is missing a network or proxy key - refusing to launch" >&2
    exit 1
  fi
  # A crashed launch leaves the name behind. Ignore a remove of a network
  # that is not there; a create that fails is fatal.
  "${RUNTIME}" "${network_remove_args[@]}" >/dev/null 2>&1 || true
  if ! "${RUNTIME}" "${network_create_args[@]}"; then
    echo "Error: could not create the egress network - refusing to launch" >&2
    exit 1
  fi
  EGRESS_NETWORK_CREATED=1
  "${RUNTIME}" "${proxy_stop_args[@]}" >/dev/null 2>&1 || true
  # Trailing X's: macOS mktemp only randomises a template that ends in X,
  # and a fixed name collides with a crashed launch's leftover archive.
  EGRESS_PROXY_BUNDLE_FILE="$(mktemp "${TMPDIR:-/tmp}/vibe-egress.XXXXXX")" || {
    echo "Error: could not create the egress proxy archive - refusing to launch" >&2
    exit 1
  }
  if ! tar -C "${PROXY_BUNDLE}" --no-xattrs --exclude=worker/deno/tests --exclude=._* -cf "${EGRESS_PROXY_BUNDLE_FILE}" worker/deno; then
    echo "Error: could not pack the egress proxy source - refusing to launch" >&2
    exit 1
  fi
  "${RUNTIME}" "${proxy_run_args[@]}" <"${EGRESS_PROXY_BUNDLE_FILE}" &
  EGRESS_PROXY_PID=$!
  EGRESS_PROXY_STARTED=1
  local ready=0
  local _
  for _ in {1..450}; do
    local logs
    logs="$("${RUNTIME}" logs "${PROXY_NAME}" 2>&1 || true)"
    if [[ "${logs}" == *"[EGRESS_PROXY] listening"* ]]; then
      ready=1
      break
    fi
    if ! kill -0 "${EGRESS_PROXY_PID}" 2>/dev/null; then
      break
    fi
    sleep 0.2
  done
  if [[ "${ready}" -ne 1 ]]; then
    echo "Error: egress proxy did not start listening - refusing to launch" >&2
    exit 1
  fi
  if ! "${RUNTIME}" "${network_connect_args[@]}"; then
    echo "Error: could not connect the egress proxy to the internal network" \
      "- refusing to launch" >&2
    exit 1
  fi
}

# Append the proxy log, then remove the proxy and the network. Safe to call
# when neither was created, including from the EXIT trap before the plan parse.
# Only reached through on_exit (the EXIT trap), so shellcheck sees no caller.
# shellcheck disable=SC2317,SC2329
cleanup_egress_sidecar() {
  if [[ -n "${APPLE_EGRESS_PID:-}" ]]; then
    kill -TERM "${APPLE_EGRESS_PID}" 2>/dev/null || true
    wait "${APPLE_EGRESS_PID}" || true
    rm -f "${PLAN_FILE}.apple-ready"
  fi
  if [[ "${EGRESS_PROXY_STARTED:-}" == "1" && -n "${RUNTIME:-}" &&
    -n "${PROXY_NAME:-}" ]]; then
    if [[ -n "${RUN_CORE_LOG_DIR:-}" ]]; then
      mkdir -p "${RUN_CORE_LOG_DIR}" 2>/dev/null || true
      "${RUNTIME}" logs "${PROXY_NAME}" \
        >>"${RUN_CORE_LOG_DIR}/egress-proxy.log" 2>&1 || true
    fi
    if [[ -n "${proxy_stop_args+x}" ]]; then
      "${RUNTIME}" "${proxy_stop_args[@]}" >/dev/null 2>&1 || true
    fi
  fi
  if [[ -n "${EGRESS_PROXY_PID:-}" ]]; then
    kill "${EGRESS_PROXY_PID}" 2>/dev/null || true
    wait "${EGRESS_PROXY_PID}" 2>/dev/null || true
  fi
  if [[ "${EGRESS_NETWORK_CREATED:-}" == "1" && -n "${RUNTIME:-}" &&
    -n "${network_remove_args+x}" ]]; then
    "${RUNTIME}" "${network_remove_args[@]}" >/dev/null 2>&1 || true
  fi
  if [[ -n "${EGRESS_PROXY_BUNDLE_FILE:-}" ]]; then
    rm -f "${EGRESS_PROXY_BUNDLE_FILE}"
  fi
}

# shellcheck disable=SC2317,SC2329
on_exit() {
  local status=$?
  # Never from a background subshell. Bash runs this trap in an asynchronous
  # subshell too - when the watchdog returns, and when the drain guard below is
  # killed - and a second run records a second launcher outcome and deletes the
  # evidence the launcher itself is about to quote. Each background job clears
  # the trap for its own subshell (`trap - EXIT`); this is the guard that says
  # so where the damage would be done (Issue #711).
  if [[ "${BASH_SUBSHELL}" != "0" ]]; then
    return 0
  fi
  # An early refusal exits before the worker opens the capture FIFO. tee is
  # blocked in open() until a writer appears, and this shell will not finish
  # exiting while that job is alive (Issue #4047).
  if [[ -n "${RUN_TEE_PID:-}" ]]; then
    kill "${RUN_TEE_PID}" 2>/dev/null || true
    wait "${RUN_TEE_PID}" 2>/dev/null || true
  fi
  cleanup_egress_sidecar
  if [[ -n "${PLAN_FILE}" ]]; then
    rm -f "${PLAN_FILE}" "${PLAN_FILE}.Containerfile"
  fi
  # Removes only this launcher's own staged provider token (the container name
  # is vibe-coder-$$), never another concurrent launch's (Issue #5973).
  if [[ -n "${CREDENTIAL_STAGE_DIR:-}" && -n "${CONTAINER_NAME:-}" &&
    "${CONTAINER_NAME}" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ &&
    "${CONTAINER_NAME}" != "." && "${CONTAINER_NAME}" != ".." ]]; then
    rm -rf "${CREDENTIAL_STAGE_DIR:?}/${CONTAINER_NAME:?}" ||
      echo "[run.sh] warning: could not remove the staged provider credentials at ${CREDENTIAL_STAGE_DIR}/${CONTAINER_NAME} (Issue #5973)" >&2
  fi
  if [[ -n "${WEDGE_MARKER}" ]]; then
    rm -f "${WEDGE_MARKER}"
  fi
  record_outcome "${status}"
  # Removed after the record, never before it: the recorder quotes this log as
  # the image-build evidence, and deleting it first is what left Issue #709
  # reporting a failed build it could say nothing about.
  if [[ -n "${BUILD_LOG}" ]]; then
    rm -f "${BUILD_LOG}"
  fi
  # Same ordering, same reason (Issue #1019): a failed heal's own output is
  # what the escalation quotes when the heal is what failed. The excerpt and
  # the preserved copy under the log directory outlive both.
  if [[ -n "${HEAL_LOG}" ]]; then
    rm -f "${HEAL_LOG}"
  fi
  # Same ordering, same reason (Issue #997): a parked host's escalation IS the
  # hop table, so the evidence outlives the record and nothing else.
  if [[ -n "${EGRESS_LOG}" ]]; then
    rm -f "${EGRESS_LOG}"
  fi
  # Same ordering, same reason (Issue #711): the refused start's evidence is
  # this capture, so it outlives the record and nothing else. The FIFO beside
  # it goes here too. A SIGKILLed launcher runs no trap and leaves both behind,
  # exactly as it already does for the plan file and the wedge marker.
  if [[ -n "${RUN_LOG}" ]]; then
    rm -f "${RUN_LOG}" "${RUN_ERR_FIFO}"
  fi
}
trap on_exit EXIT

# A failed install here is only a warning: the checkout update below may bring
# the version that builds on this host, and a fatal exit here would stop the
# host from ever fetching it. The recheck after the update warns too.
# Until then the program already installed answers, so a host whose new
# version does not build can still receive the fix through the update.
if ! ensure_host_vibecoder; then
  echo "[run.sh] warning: could not install the host vibecoder executable before the checkout update - retrying after it" >&2
  if [[ -x "${VIBE_STATE_DIR}/bin/vibecoder" ]]; then
    use_host_vibecoder "${VIBE_STATE_DIR}/bin/vibecoder"
  fi
fi

# Both branches run their child in the background rather than exec-ing, so this
# shell survives to forward termination to it: the Deno driver's
# graceful-shutdown handling only runs if it gets the signal, and an exec'd
# shell would take the EXIT trap - and with it the outcome record above - away.
CHILD_PID=""
RUNTIME=""
# Set around the background launch below, because bash runs a trap at a command
# boundary and CHILD_PID is assigned on the line after the launch: a signal
# landing in that window has a child to forward to but no PID to forward with
# (Issue #668). While this is set the signal is held rather than re-raised, and
# delivered by deliver_pending_signal as soon as the PID is known.
LAUNCH_IN_FLIGHT=""
PENDING_SIGNAL=""
# Invoked indirectly by the traps below; shellcheck cannot see that call, and
# reports it as unreachable/never-invoked (SC2317 on older versions, SC2329 on
# newer ones).
# shellcheck disable=SC2317,SC2329
forward_signal() {
  local signal="$1"
  # Recorded before anything is forwarded, and on every branch below: whatever
  # this launcher exits with from here on, it was stopped rather than failing
  # (Issue #1072). A signal that arrives during the image build stops the run
  # just as surely as one that arrives mid-worker.
  record_termination "${signal}"
  if [[ -z "${CHILD_PID}" && -n "${LAUNCH_IN_FLIGHT}" ]]; then
    # The child exists (or is a fork away) and only its PID is missing, so
    # hold the signal here. Held, never dropped: the launch site delivers it
    # the moment CHILD_PID is assigned.
    PENDING_SIGNAL="${signal}"
    return
  fi
  if [[ -z "${CHILD_PID}" ]]; then
    # Nothing has been launched yet, so there is nothing to forward to. Take
    # the signal's default disposition rather than swallowing it: a launcher
    # that ignored a shutdown request while building an image would look hung.
    trap - "${signal}"
    kill -s "${signal}" $$
    return
  fi
  kill -s "${signal}" "${CHILD_PID}" 2>/dev/null || true
  # Belt and braces: the runtime CLI proxies signals to the container, and
  # this covers one that does not. Best-effort by design - the container may
  # not have started yet, and RUNTIME is empty until the plan resolved it.
  if [[ -n "${RUNTIME}" ]]; then
    "${RUNTIME}" stop "${CONTAINER_NAME}" >/dev/null 2>&1 || true
  fi
}
trap 'forward_signal TERM' TERM
trap 'forward_signal INT' INT

# Deliver a signal held while the launch was in flight (Issue #668). Called
# once, immediately after CHILD_PID is assigned, so the shutdown request
# reaches the container instead of being lost with the window that held it.
deliver_pending_signal() {
  local signal="${PENDING_SIGNAL}"
  PENDING_SIGNAL=""
  [[ -n "${signal}" ]] || return 0
  forward_signal "${signal}"
}

# wait returns 128+signum when a trap interrupts it without reaping the child,
# so keep waiting until the child process is really gone.
# shellcheck disable=SC2317,SC2329
wait_for_child() {
  local status=0
  while true; do
    set +e
    wait "${CHILD_PID}"
    status=$?
    set -e
    kill -0 "${CHILD_PID}" 2>/dev/null || break
  done
  return "${status}"
}

# One line per launcher decision in the worker's own host log, so a fleet host
# that keeps failing a step is visible without reading stderr. Best-effort: an
# unwritable log must never fail a launch.
#
# Issue #872: a log-directory variable was honoured by loop.sh and ignored
# here, so setting it split the logs across two directories with no warning.
# Issue #873: the default moved off `$HOME/logs` and onto the platform's own
# location, so the resolution is asked for rather than spelled here — one
# default, in the host program's `log-dir` (container/vibecoder/src/log_dir.rs,
# Issue #6365), shared with loop.sh, run.ps1 and the container mount. Issue #1388: the `.config.json` `log_dir` key is the only
# way to move it; LAUNCH_LOG_DIR and LOG_DIR are ignored, and the command says
# so on stderr beside the one-off legacy-location notice. Only the last stdout
# line is taken: warnings a loaded config emits go to stderr, and this stays
# correct if one ever does not.
if [[ -z "${VIBECODER_CMD}" ]]; then
  echo "Error: cannot resolve the log directory: log-dir needs the host vibecoder executable, and none is installed (see above) - refusing to launch" >&2
  exit 1
fi
if ! RUN_CORE_LOG_DIR="$("${VIBECODER_CMD}" log-dir </dev/null)"; then
  echo "Error: cannot resolve the log directory: ${VIBECODER_CMD} log-dir failed (see above) - refusing to launch" >&2
  exit 1
fi
RUN_CORE_LOG_DIR="${RUN_CORE_LOG_DIR##*$'\n'}"
if [[ -z "${RUN_CORE_LOG_DIR// }" ]]; then
  echo "Error: the log directory resolved empty - refusing to launch" >&2
  exit 1
fi

log_run_core() {
  # The log directory is created by the launch plan later in the run, so it
  # may not exist yet at the first line written (Issue #512).
  mkdir -p "${RUN_CORE_LOG_DIR}" 2>/dev/null || true
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" \
    >>"${RUN_CORE_LOG_DIR}/run_core.log" 2>/dev/null || true
}

# A failed build's own output, kept where a later reader can find it (Issue
# #1019). The captures the heal classifies are mktemp files the EXIT trap
# reaps, so run_core.log recorded that a build had failed - seven times in
# four hours on GRQ-23 - and nothing whatsoever about why. These are the
# bounded, named copies the log line points at, in their own sub-directory so
# the size-based rotation of run_core.log and friends leaves them alone.
BUILD_FAILURE_LOG_DIR="${RUN_CORE_LOG_DIR}/build-failures"
# Diagnostics, not an archive: an unbounded directory on a host already
# fighting for disk would be a regression, not a fix (Issues #478, #633).
BUILD_FAILURE_LOG_KEEP=20
# How much of the output goes into run_core.log itself, so the answer to "why"
# is in the log an operator already reads.
BUILD_FAILURE_EXCERPT_LINES=40

# Drop all but the newest BUILD_FAILURE_LOG_KEEP preserved logs.
prune_build_failure_logs() {
  local logs=() candidate excess i
  # The UTC stamp leads the filename, so the glob's own lexical order IS
  # chronological order - no `ls` parsing and no reliance on mtime.
  for candidate in "${BUILD_FAILURE_LOG_DIR}"/*.log; do
    [[ -f "${candidate}" ]] && logs+=("${candidate}")
  done
  excess=$(( ${#logs[@]} - BUILD_FAILURE_LOG_KEEP ))
  ((excess > 0)) || return 0
  for ((i = 0; i < excess; i++)); do
    rm -f "${logs[i]}" 2>/dev/null || true
  done
}

# Copy a failed step's captured output to a stable, timestamped path and prune
# the directory back to its bound. Prints the preserved path; fails when there
# was nothing to preserve or the copy could not be made, so the caller says so
# rather than naming a path that does not exist. A failure to preserve names
# its own cause on stderr - a change made to stop discarding the account of
# why must not discard the account of why *it* could not keep one.
# Usage: preserve_build_failure_log <source> <slug>
preserve_build_failure_log() {
  local source="$1" slug="$2" preserved reason
  if [[ ! -s "${source}" ]]; then
    return 1
  fi
  if ! reason="$(mkdir -p "${BUILD_FAILURE_LOG_DIR}" 2>&1)"; then
    echo "[run.sh] warning: cannot create ${BUILD_FAILURE_LOG_DIR}:" \
      "${reason}" >&2
    return 1
  fi
  # The PID keeps two launches that failed in the same second apart.
  preserved="${BUILD_FAILURE_LOG_DIR}/$(date -u +%Y%m%dT%H%M%SZ)-${slug}-$$.log"
  if ! reason="$(cp "${source}" "${preserved}" 2>&1)"; then
    echo "[run.sh] warning: cannot preserve ${source} at ${preserved}:" \
      "${reason}" >&2
    return 1
  fi
  prune_build_failure_logs
  printf '%s' "${preserved}"
}

# One line of a captured stderr file, for a message an operator reads.
#
# Empty output becomes an explicit "no explanation given" rather than a
# message that trails off - a failure with no words is still a failure. That
# fallback only means something where the stderr really was captured: it used
# to be the release check's every answer, because the check's stderr went
# nowhere (Issue #1020).
#
# Defined here, above every caller, so the launch steps and the volume
# recreation share one rendering of "what the failing command said".
runtime_error_detail() {
  local text
  text="$(tr '\n' ' ' <"$1" 2>/dev/null | sed 's/  */ /g; s/^ //; s/ $//')"
  printf '%s' "${text:-no explanation given}"
}

# Append a bounded excerpt of a captured log to run_core.log (Issue #1019).
# Usage: log_run_core_excerpt <label> <source>
log_run_core_excerpt() {
  local label="$1" source="$2" stamp
  mkdir -p "${RUN_CORE_LOG_DIR}" 2>/dev/null || true
  stamp="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  {
    if [[ -s "${source}" ]]; then
      printf '%s %s (last %s lines):\n' "${stamp}" "${label}" \
        "${BUILD_FAILURE_EXCERPT_LINES}"
      tail -n "${BUILD_FAILURE_EXCERPT_LINES}" "${source}" | sed 's/^/  | /'
    else
      # Emptiness is evidence too: a step that wrote nothing died before it
      # reached anything that reports, which is a different fault from one
      # that explained itself (Issue #633).
      printf '%s %s: no output was captured\n' "${stamp}" "${label}"
    fi
  } >>"${RUN_CORE_LOG_DIR}/run_core.log" 2>/dev/null || true
}

# One host-log record of a failed build step that carries the step's own
# words: the decision, where the full output was kept, and an excerpt of it.
# Usage: record_build_failure_evidence <message> <source> <label>
record_build_failure_evidence() {
  local message="$1" source="$2" label="$3" preserved=""
  preserved="$(preserve_build_failure_log "${source}" "${label// /-}")" ||
    preserved=""
  if [[ -n "${preserved}" ]]; then
    log_run_core "${message} - full output preserved at ${preserved}"
  else
    # Why it could not be is on stderr, from preserve_build_failure_log
    # itself, unless there was simply nothing to keep.
    log_run_core "${message} - no output could be preserved"
  fi
  log_run_core_excerpt "${label}" "${source}"
}

# The run mode - container, the only one (Issue #4). Still resolved rather
# than parsed here, by the host program's run-mode (Issue #6367), so a
# .config.json (or VIBE_RUN_MODE) that names a removed mode fails loud in one
# place with the removal explained, and never silently becomes a container run
# the operator did not know they were getting (Issue #3234).
if [[ -z "${VIBECODER_CMD}" ]]; then
  echo "Error: cannot resolve the run mode: run-mode needs the host vibecoder executable, and none is installed (see above)" >&2
  exit 1
fi
if ! RUN_MODE="$("${VIBECODER_CMD}" run-mode </dev/null)"; then
  echo "Error: cannot resolve the run mode: ${VIBECODER_CMD} run-mode failed (see above)" >&2
  exit 1
fi
# Container is the only run mode (Issue #4): a removed or unrecognised value
# has already failed loud above, so this is the contract check, not a branch -
# the plan, the build and the launch below are the whole launcher.
if [[ "${RUN_MODE}" != "container" ]]; then
  echo "Error: unrecognised run mode: ${RUN_MODE}" >&2
  exit 1
fi

# Update the worker checkout on the host, before the container is launched
# (Issue #512). This is the only update of that checkout since Issue #513
# retired the in-container reset: nothing inside the container writes to
# /workspace, which is what lets that mount be read-only (Issue #509) - and it
# has to be, because the fleet self-update rewrites this very script, code the
# host executes.
#
# Failure is not fatal: a host that cannot reach GitHub still launches the
# worker on the checkout it already has. It says so loudly on stderr and in
# the run-core log rather than passing quietly (Issue #3234), and three
# consecutive failures spanning at least fifteen minutes fire the operator's
# callbacks.host_failure hook once, naming this host (Issues #4204, #2110).
# Nothing is filed on GitHub: a host-level fault goes to whoever runs the host.
#
# --allow-sys=hostname: that report names the host id, so each host reports as
# itself instead of every host sharing one identity.
#
# --allow-net=api.github.com: on a github_app_required host the command's git
# fetch first mints an App token inside this process (Issue #6566).
#
# The command reads update_mode and pinned_ref from .config.json itself, since
# it runs before the configuration load: a frozen host is held at its pinned
# ref rather than reset to the tip, and says so in the run-core log
# (Issue #624).
checkout_update_status=0
bounded 300 "${DENO_CMD}" run \
  --frozen --lock="${BASE_DIR}/worker/deno/deno.lock" \
  --allow-env --allow-read --allow-write --allow-run --allow-sys=hostname \
  --allow-net=api.github.com \
  "${BASE_DIR}/worker/deno/mod.ts" worker-checkout-update \
  --base-dir "${BASE_DIR}" </dev/null >&2 || checkout_update_status=$?
if ((checkout_update_status != 0)); then
  echo "[run.sh] warning: could not update the worker checkout (status ${checkout_update_status}) - launching on the existing checkout" >&2
  log_run_core "worker-checkout-update: failed (status ${checkout_update_status}) - launching on the existing checkout"
fi

# Recheck after checkout update, which may require a different package
# version. The launcher's own commands run the program from here on (Issue
# #6365), and setup installs what it needs to build (Issue #6364), so a
# program that is not the checkout's version stops the launch.
if ! ensure_host_vibecoder; then
  echo "Error: the host vibecoder executable is not this checkout's version and could not be installed (see above) - refusing to launch" >&2
  log_run_core "host-vibecoder: install failed after the checkout update - refusing to launch"
  exit 1
fi

# Restart a review runner on this host whose passes keep failing (Issue
# #6556). It is a service of its own, and one stuck on an old copy of its
# script cannot correct itself; this launcher is always a fresh copy. The
# script decides, and does nothing on a host without the service. Never stops
# the launch.
runner_heal=""
if ! runner_heal="$(bounded 60 bash \
  "${BASE_DIR}/.claude/skills/review-fleet-prs/scripts/run.sh" \
  --heal "${RUN_CORE_LOG_DIR}/review-fleet-prs" </dev/null)"; then
  runner_heal="warning: could not restart the failing review-fleet-prs runner (see above)"
fi
if [[ -n "${runner_heal}" ]]; then
  echo "[run.sh] ${runner_heal}" >&2
  log_run_core "review-runner: ${runner_heal}"
fi

# Tell a pinned host when a newer release exists (Issue #690, part of #674).
# One line naming both versions and the command that installs the new one,
# once per launch, on stderr and in the run-core log so a non-interactive
# host's notice is not lost.
#
# All the logic lives in the host program's release-notice (Issue #6369): this
# shell captures what it said and prints it, nothing more. The program bounds
# each `git` and `gh` call itself. Stdout is the notice or empty - a dynamic host, a host already on the
# newest release, a commit-SHA pin and a repository with no releases all
# print nothing.
#
# Notifying only: nothing here changes a pin or moves the checkout, and a
# failed or timed-out check is a warning, never a refused launch. The bound is
# short because an unreachable GitHub must cost seconds, not a hung launch.
#
# Stdout is the notice and stderr is the account of a failure - a
# configuration error, a `gh` that could not resolve GitHub - so BOTH are captured, separately (Issue #1020). Capturing stdout
# alone made "no explanation given" the only answer this warning could ever
# give: the reason existed, on a stream nothing was reading, so three failed
# checks during a DNS outage on GRQ-23 were logged as mysteries.
RELEASE_NOTICE_TIMEOUT_SECONDS=120
release_notice=""
release_notice_status=0
release_notice_err="$(mktemp -t vibe-release-notice.XXXXXX)"
release_notice="$(bounded "${RELEASE_NOTICE_TIMEOUT_SECONDS}" "${VIBECODER_CMD}" \
  release-notice --base-dir "${BASE_DIR}" </dev/null 2>"${release_notice_err}")" ||
  release_notice_status=$?
if ((release_notice_status != 0)); then
  # A check the bound killed is a different fact from a check that ran and
  # failed, and the log says which: the first never reached the point where
  # it would have explained itself, so its silence is expected rather than a
  # missing explanation.
  if bounded_timed_out "${release_notice_status}"; then
    release_notice_detail="timed out after ${RELEASE_NOTICE_TIMEOUT_SECONDS}s"
  else
    release_notice_detail="$(runtime_error_detail "${release_notice_err}")"
  fi
  echo "[run.sh] warning: could not check for a newer release (status ${release_notice_status}) - ${release_notice_detail}" >&2
  log_run_core "release-notice: failed (status ${release_notice_status}) - ${release_notice_detail}"
elif [[ -n "${release_notice}" ]]; then
  echo "[run.sh] WARNING: ${release_notice}" >&2
  log_run_core "WARNING: ${release_notice}"
fi
rm -f "${release_notice_err}"
# The plan resolves and validates the container runtime, computes the
# content-derived image reference, and constructs the fixed least-privilege
# mount set. A missing runtime, config file or credential directory exits
# non-zero here with an actionable message (Issue #3234).
#
# --frozen + --lock fail closed on dependency drift (Issue #2896).
#
# The plan is written to a file rather than stdout because the worker's
# console secret redaction (Issue #3661) would mangle a mount value that
# looks like a credential; --allow-write is scoped to that file plus the
# read-only config staging directory the plan mounts (Apple container cannot
# mount a single file, so the command stages a copy there) plus the credential
# staging directory, where it stages the selected provider token (Issue #5973).
# --allow-net=api.anthropic.com: the plan probes the Claude pool's budgets to
# pick the one token it stages (Issue #5973); the grant names only that host.
PLAN_FILE="$(mktemp "${TMPDIR:-/tmp}/vibe-launch-plan.XXXXXX")"
CONFIG_STAGE_DIR="${HOME}/.vibe-coder/run-config"
CREDENTIAL_STAGE_DIR="${HOME}/.vibe-coder/run-credentials"
# --allow-sys=hostname: the plan resolves the host identity it passes into
# the container as VIBE_HOST_ID (fleet telemetry). Without it Deno.hostname()
# throws and heartbeats silently report the ephemeral container name.
if ! "${DENO_CMD}" run \
  --frozen --lock="${BASE_DIR}/worker/deno/deno.lock" \
  --allow-env --allow-read --allow-run --allow-sys=hostname,systemMemoryInfo \
  --allow-write="${PLAN_FILE},${PLAN_FILE}.Containerfile,${CONFIG_STAGE_DIR},${CREDENTIAL_STAGE_DIR}" \
  --allow-net=api.anthropic.com \
  "${BASE_DIR}/worker/deno/mod.ts" container-launch-plan \
  --base-dir "${BASE_DIR}" \
  --container-name "${CONTAINER_NAME}" \
  --out "${PLAN_FILE}" </dev/null >&2; then
  echo "Error: cannot launch the Vibe Coder container (see above)" >&2
  exit 1
fi

# Read the NUL-delimited "key=value" plan into the argument lists it names.
IMAGE=""
KEEP_IMAGES=""
WATCHDOG_SECONDS=""
ensure_dirs=()
volume_names=()
# The volumes a disk reset may destroy (Issue #2216) - role, not size.
resettable_volume_names=()
init_args=()
volume_remove_args=()
image_remove_args=()
claim_floor_gb=""
claim_floor_percent=""
claim_floor_origin=""
exists_args=()
build_args=()
# The operator's private layer, built after the standard image (Issue #980).
# Empty for every deployment that configures no container_extension.
extension_build_args=()
builder_stop_args=()
builder_absent_patterns=()
run_args=()
# Egress sidecar (Issue #4047). Empty unless the plan says this runtime
# enforces it. A missing piece on an enforcing plan is a refusal, never a
# launch onto the runtime's open network.
EGRESS_ENFORCED=""
network_create_args=()
network_remove_args=()
network_connect_args=()
proxy_run_args=()
proxy_stop_args=()
PROXY_NAME=""
PROXY_BUNDLE=""
EGRESS_NETWORK_CREATED=""
EGRESS_PROXY_STARTED=""
EGRESS_PROXY_PID=""
EGRESS_PROXY_BUNDLE_FILE=""

while IFS= read -r -d '' token; do
  key="${token%%=*}"
  value="${token#*=}"
  case "${key}" in
    runtime) RUNTIME="${value}" ;;
    image) IMAGE="${value}" ;;
    keep) KEEP_IMAGES="${value}" ;;
    name) CONTAINER_NAME="${value}" ;;
    watchdog) WATCHDOG_SECONDS="${value}" ;;
    ensure) ensure_dirs+=("${value}") ;;
    volume) volume_names+=("${value}") ;;
    volume-resettable) resettable_volume_names+=("${value}") ;;
    init) init_args+=("${value}") ;;
    volume-remove) volume_remove_args+=("${value}") ;;
    image-remove) image_remove_args+=("${value}") ;;
    claim-floor-gb) claim_floor_gb="${value}" ;;
    claim-floor-percent) claim_floor_percent="${value}" ;;
    claim-floor-origin) claim_floor_origin="${value}" ;;
    exists) exists_args+=("${value}") ;;
    build) build_args+=("${value}") ;;
    extension-build) extension_build_args+=("${value}") ;;
    builder-stop) builder_stop_args+=("${value}") ;;
    builder-absent) builder_absent_patterns+=("${value}") ;;
    egress-enforced) EGRESS_ENFORCED="${value}" ;;
    network-create) network_create_args+=("${value}") ;;
    network-remove) network_remove_args+=("${value}") ;;
    network-connect) network_connect_args+=("${value}") ;;
    proxy-run) proxy_run_args+=("${value}") ;;
    proxy-stop) proxy_stop_args+=("${value}") ;;
    proxy-name) PROXY_NAME="${value}" ;;
    proxy-bundle) PROXY_BUNDLE="${value}" ;;
    run) run_args+=("${value}") ;;
    *)
      echo "Error: unrecognised launch-plan key: ${key}" >&2
      exit 1
      ;;
  esac
done <"${PLAN_FILE}"

if [[ -z "${RUNTIME}" || -z "${IMAGE}" || -z "${KEEP_IMAGES}" ]] ||
  [[ ${#run_args[@]} -eq 0 ]] ||
  [[ ${#build_args[@]} -eq 0 ]] || [[ ${#exists_args[@]} -eq 0 ]] ||
  [[ ${#volume_names[@]} -eq 0 ]] || [[ ${#init_args[@]} -eq 0 ]] ||
  [[ ${#resettable_volume_names[@]} -eq 0 ]] ||
  [[ ${#volume_remove_args[@]} -eq 0 ]] ||
  [[ ${#image_remove_args[@]} -eq 0 ]] ||
  [[ -z "${claim_floor_gb}" ]] || [[ -z "${claim_floor_percent}" ]]; then
  echo "Error: incomplete container launch plan - refusing to launch" >&2
  exit 1
fi

# The watchdog deadline is what stops a wedged container VM blocking this
# launcher for ever (Issue #4173), so a plan without a usable one is a loud
# failure rather than a launch with no deadline at all.
if ! [[ "${WATCHDOG_SECONDS}" =~ ^[1-9][0-9]*$ ]]; then
  echo "Error: launch plan carries no usable watchdog deadline" \
    "(got \"${WATCHDOG_SECONDS}\") - refusing to launch" >&2
  exit 1
fi

# Only the read/write mounts are created here; a missing config file or
# credential directory already failed the plan above.
for dir in ${ensure_dirs[@]+"${ensure_dirs[@]}"}; do
  mkdir -p "${dir}"
done

# Pre-launch reaper (Issue #4173), before the image build so a leaked 1 GB VM
# is not still holding the host's memory through it. Any `vibe-coder-*`
# container older than the watchdog deadline - or with no live launcher process
# behind it, which is how a wedge that outlived a host reboot is caught - is
# killed here. Best-effort by design: a reaper that cannot run says so and the
# launch continues, because a leaked container from a previous cycle must not
# stop this one.
#
# What does stop this one is a worker container somebody else is legitimately
# running (Issue #26): the work volumes are per-host singletons, so a second
# worker would only fail on its storage attachment with a VM-internals error
# that names nothing. --refuse-live has the reaper say "already running"
# instead, and this launcher exits on that status alone.
# The host's free space, measured now and handed to the running worker
# (Issue #1550). The worker's own view is a baseline taken once, at launch,
# less the growth of its work volume since - a figure that can only fall, and
# that cannot see space another account frees or consumes. This launcher runs
# every few minutes whether or not a worker is up, and already knows how to
# measure the host; on the ticks where it does not launch, that measurement
# used to be thrown away. It is written instead to the worker log directory,
# the one host path the container mounts read-write, as
# `${RUN_CORE_LOG_DIR}/host-disk.json` — guest-side `${HOME}/logs/host-disk.json`
# (worker/deno/lib/host_disk.ts reads it and re-bases its estimate on a reading
# newer than the one it holds). Written whole-file-then-rename so the worker
# never reads a torn value; a failure to write is a warning, never a reason
# not to launch or not to exit.
#
# Called from three places: at launch, on a tick that found a worker already
# running, and — Issue #1691 — every HOST_DISK_REFRESH_SECONDS from the
# attached launcher while its container runs. The tick path alone was not
# enough: this launcher stays attached for the whole run, so a scheduler that
# never overlaps a still-running job (launchd's StartInterval) delivers no tick
# until the worker exits. On GRQ-25 the file stayed at its launch value for a
# whole run while the host freed 23 GB, and the worker refused claims 12 GB
# above its floor on the strength of a reading it could not refresh.
# Declared here so the first reading below can consult it under `set -u`; the
# volume init later resets and fills it (Issue #478).
trim_refused_volumes=()
# Whether this launch declined to recreate a work volume because the host is
# still short after the recreate would clear nothing (Issue #4498). Set by
# report_unrecovered only when its caller passes --declined: the shortfall
# gate, the repeat-reading gate and no resettable volume. A recreate that was
# tried and failed, or that left the host short, is not a decline (#4500
# review). Written into the reading so the worker can see it.
work_volume_recreate_declined=false
# Whether this launch recreated a work volume and the host was still below its
# floor afterwards, with that reading recorded so the next launch will not
# recreate again against an unchanged reading (Issue #4498, #4500 review).
# Distinct from the declined flag: the recreate ran. Written into the reading
# so the worker's stop reason does not promise another recreate.
work_volume_recreate_unrecovered=false
# The host's largest directories, as reported by reclaim-host-caches when the
# host is still below its claiming floor after the cache reclaim (Issue #4498).
# Empty until a reclaim reports one.
host_largest_dirs=""
# What the container store held when this host last read below its floor, as the
# JSON object the worker reads (Issue #6114). Empty until a reading is taken.
container_store_json=""

# JSON string content: backslash and double quote escaped, control characters
# dropped. The directory names come from the host filesystem, so they are not
# trusted to be JSON-safe (Issue #4498).
json_escape_string() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr -d '[:cntrl:]'
}

write_host_disk_reading() {
  local gate="${HOME}" store="${HOME:-}/Library/Application Support/com.apple.container"
  [[ -d "${store}" ]] && gate="${store}"
  local avail_kb total_kb
  avail_kb="$(df -kP "${gate}" 2>/dev/null | awk 'NR>1 {v=$(NF-2)} END {print v}')"
  total_kb="$(df -kP "${gate}" 2>/dev/null | awk 'NR>1 {v=$(NF-4)} END {print v}')"
  if ! [[ "${avail_kb}" =~ ^[0-9]+$ && "${total_kb}" =~ ^[1-9][0-9]*$ ]]; then
    echo "[run.sh] warning: could not measure ${gate} for the worker's host-disk reading (Issue #1550)" >&2
    return 0
  fi
  [[ -n "${RUN_CORE_LOG_DIR:-}" ]] || return 0
  mkdir -p "${RUN_CORE_LOG_DIR}" 2>/dev/null || return 0
  local file="${RUN_CORE_LOG_DIR}/host-disk.json" tmp
  tmp="${file}.tmp.$$"
  # Issue #2080: whether the runtime refused to trim the work volume this
  # launch. When it did, nothing the guest frees returns to the host, so the
  # worker's disk-low pass must not delete build artefacts it will only
  # rebuild — that rebuild is the ratchet.
  local trim_refused=false
  ((${#trim_refused_volumes[@]})) && trim_refused=true
  # Issue #4498: whether a work volume recreate was declined this launch, and
  # the host's largest directories when a cache reclaim left the host short.
  # The list is present only when there is one, and workVolumeRecreateUnrecovered
  # only after a recreate step that left the host short, so the worker's strict
  # parser sees the same shape as before on a launch with neither.
  local declined=false largest_field="" unrecovered_field=""
  [[ "${work_volume_recreate_declined}" == true ]] && declined=true
  if [[ "${work_volume_recreate_unrecovered}" == true ]]; then
    unrecovered_field=',"workVolumeRecreateUnrecovered":true'
  fi
  if [[ -n "${host_largest_dirs}" ]]; then
    largest_field=",\"largestHostDirectories\":\"$(json_escape_string "${host_largest_dirs}")\""
  fi
  # Issue #6114: present only once the store has been measured.
  local store_field=""
  if [[ -n "${container_store_json}" ]]; then
    store_field=",\"containerStore\":${container_store_json}"
  fi
  if printf '{"availableBytes":%s,"totalBytes":%s,"measuredAt":%s,"path":"%s","workVolumeTrimRefused":%s,"workVolumeRecreateDeclined":%s%s%s%s}\n' \
    "$((avail_kb * 1024))" "$((total_kb * 1024))" "$(date +%s)" "${gate}" "${trim_refused}" "${declined}" "${unrecovered_field}" "${largest_field}" "${store_field}" >"${tmp}" 2>/dev/null &&
    mv -f "${tmp}" "${file}" 2>/dev/null; then
    return 0
  fi
  rm -f "${tmp}" 2>/dev/null || true
  echo "[run.sh] warning: could not write ${file} (Issue #1550)" >&2
  return 0
}

reap_status=0
bounded 300 "${DENO_CMD}" run \
  --frozen --lock="${BASE_DIR}/worker/deno/deno.lock" \
  --allow-env --allow-read --allow-write --allow-run \
  "${BASE_DIR}/worker/deno/mod.ts" container-reap \
  --runtime "${RUNTIME}" \
  --stale \
  --max-age-seconds "${WATCHDOG_SECONDS}" \
  --exclude "${CONTAINER_NAME}" \
  --refuse-live </dev/null >&2 || reap_status=$?
if ((reap_status == ANOTHER_WORKER_RUNNING_EXIT)); then
  echo "[run.sh] another worker is already running on this host - one worker per host; not launching (Issue #26)" >&2
  # The one thing this tick can still do for the running worker (Issue #1550).
  write_host_disk_reading
  # The reaper's own status leaves this launcher unchanged (Issue #1056). It
  # used to collapse to 1, which the outcome recorder reads as "a bootstrap,
  # config or loop failure the worker reported itself" - a healthy host
  # describing itself as a crashed one, and climbing the escalation ladder
  # for behaving exactly as designed. Under cron or launchd, where the
  # scheduler's fixed interval is the retry, that is the normal case rather
  # than an edge one.
  exit "${ANOTHER_WORKER_RUNNING_EXIT}"
elif ((reap_status != 0)); then
  echo "[run.sh] warning: the pre-launch container reaper did not complete" >&2
fi

# Container egress probe (Issue #997), before the build and before the launch.
#
# GRQ-23 spent hours reporting `image_build` for a fault in its own routing:
# the build was simply the first thing to notice, 135 seconds into a `curl`,
# and the report sent every reader to an image that was never broken. Runs
# hours earlier had reached the container and died at `GITHUB-USER-FAILED` -
# the worker was running and blind.
#
# One short container run answers it in seconds, against a literal address
# (never a name: the host bridge IS a resolver, so DNS succeeds while every
# packet past the gateway is dropped). The host is probed too, because that is
# what separates the three conditions:
#
#   container reaches it            -> carry on
#   container blocked, host reaches -> this host cannot route out of a
#                                      container: park, and tell a person once
#   both blocked                    -> the link is down: wait, escalate nothing
#
# A probe that cannot run (no image in the store yet, a runtime that refuses)
# never blocks a launch - it says so and the launch continues exactly as
# before.
EGRESS_LOG="$(mktemp "${TMPDIR:-/tmp}/vibe-egress.XXXXXX")"
egress_status=0
bounded 180 "${DENO_CMD}" run \
  --frozen --lock="${BASE_DIR}/worker/deno/deno.lock" \
  --allow-env --allow-read --allow-run --allow-net \
  --allow-write="${EGRESS_LOG}" \
  "${BASE_DIR}/worker/deno/mod.ts" container-egress-probe \
  --runtime "${RUNTIME}" \
  --base-dir "${BASE_DIR}" \
  --image "${IMAGE}" \
  --name "${CONTAINER_NAME}-egress" \
  --out "${EGRESS_LOG}" </dev/null >&2 || egress_status=$?

# Print what the probe found, on the launcher's own stderr.
#
# The evidence has two readers and only one of them reads the file. On a
# supervised host loop.sh sets VIBE_SUPERVISOR_RECORDS_OUTCOME, record_outcome
# below returns immediately, and the supervisor records the outcome from the
# launch log it tees this launcher's output into - so anything written only to
# EGRESS_LOG never reaches the escalation, and the network-unavailable marker
# never reaches the classifier that keeps a link outage off the failure ladder
# (Issue #949). Printing it here puts it in front of both readers.
print_egress_evidence() {
  if [[ -s "${EGRESS_LOG}" ]]; then
    cat "${EGRESS_LOG}" >&2
  else
    echo "[run.sh] warning: the egress probe wrote no evidence to" \
      "${EGRESS_LOG} - the report will name the fault with no cause attached" >&2
  fi
}

if ((egress_status == EGRESS_BLOCKED_EXIT)); then
  # Parked, not retried: the reject route is host networking state a non-root
  # process cannot change, so rebuilding an image that is fine would burn
  # minutes per cycle for ever. The phase marker is what stops the outcome
  # recorder attributing this to the build.
  record_phase container_egress
  print_egress_evidence
  echo "[run.sh] parking this host: a container cannot reach the network" \
    "while the host itself can - this is host networking, not the image" \
    "build (Issue #997); see the hop table above" >&2
  log_run_core "container-egress-probe: parked - container_egress_blocked; a container cannot reach the network while the host can (Issue #997)"
  EVIDENCE_LOG="${EGRESS_LOG}"
  exit "${HOST_EGRESS_BLOCKED_EXIT_STATUS}"
elif ((egress_status == EGRESS_NETWORK_DOWN_EXIT)); then
  # The host cannot reach it either, so there is nothing here for a person to
  # fix. The probe's evidence carries the network-unavailable marker, which is
  # what keeps this off the failure ladder (Issue #949).
  print_egress_evidence
  echo "[run.sh] the network is unreachable from this host as well as from a" \
    "container - not building; the next cycle retries (Issue #997)" >&2
  log_run_core "container-egress-probe: the network is unreachable from the host too - waiting at the base cadence, escalating nothing (Issues #949, #997)"
  EVIDENCE_LOG="${EGRESS_LOG}"
  exit 1
elif ((egress_status != 0)); then
  echo "[run.sh] warning: the container egress probe did not complete" \
    "(status ${egress_status}) - launching anyway" >&2
  log_run_core "container-egress-probe: did not complete (status ${egress_status}) - launching anyway"
fi

# The container store, the disk floor and the volume helpers are defined
# here, ahead of the build, because the pre-build reset (Issue #2092) and
# the post-init heal (Issue #478) share them.
container_store="${HOME:-}/Library/Application Support/com.apple.container"

# Recreate one named volume, loudly (Issues #229, #478, #731).
#
# The removal verb comes from the plan — Docker and Podman spell it
# `volume rm`, Apple `container` spells it `volume delete` — because this
# script used to hardcode one of them and swallow the result. On Podman that
# meant `volume delete` was not a command at all: the error went to
# /dev/null, the volume survived, and the very next line failed with
# `volume with name vibe-work already exists`, which describes neither the
# fault nor its cause.
#
# A failed removal is judged by the volume, not by the exit code: one that is
# gone was nothing to remove and the create proceeds; one that is still there
# is reported in the runtime's own words, and the create that would certainly
# fail is not attempted.
#
# Arguments: the volume name. Returns non-zero when it could not be recreated.
recreate_volume() {
  local volume="$1" err detail
  err="$(mktemp)"

  if ! "${RUNTIME}" "${volume_remove_args[@]}" "${volume}" \
    </dev/null >/dev/null 2>"${err}"; then
    if "${RUNTIME}" volume inspect "${volume}" >/dev/null 2>&1; then
      detail="$(runtime_error_detail "${err}")"
      rm -f "${err}"
      echo "[run.sh] could not remove volume ${volume}: ${detail}" >&2
      log_run_core "volume: removing ${volume} failed: ${detail}"
      return 1
    fi
  fi

  if ! "${RUNTIME}" volume create "${volume}" </dev/null >/dev/null 2>"${err}"; then
    detail="$(runtime_error_detail "${err}")"
    rm -f "${err}"
    echo "[run.sh] could not create volume ${volume}: ${detail}" >&2
    log_run_core "volume: creating ${volume} failed: ${detail}"
    return 1
  fi

  rm -f "${err}"
  return 0
}

disk_gate_path="${HOME}"
if [[ -d "${container_store}" ]]; then
  disk_gate_path="${container_store}"
fi

# Self-heal a volume the runtime will not trim (Issue #478).
#
# #384 made the launch-time `fstrim` the supported compaction path, but the
# Apple container runtime refuses FITRIM outright — as root, on a device that
# advertises discard — so it has never returned a byte on this fleet and the
# thin-provisioned image only grows. GRQ-23 held ~14 GB of dead space, sat
# below its floor for three days claiming nothing, and the only remedy on
# offer (a hand-run `volume rm vibe-work`, or `volume delete` on Apple
# `container`) was addressed to a human who
# was not there. An unattended host has no human, so the launcher takes it.
#
# When the init reports the trim refused AND the host is below the floor the
# worker stops claiming at, the volume is recreated here — before any
# container runs, so no work is in flight; the clones re-clone and the
# approval snapshots re-baseline, exactly as #384 documents.
#
# Never held back and never silent (Issue #2077): the work volume is
# disposable and the host is not, so a host below the floor resets the volume
# on every launch it is below it — however recent the last reset — except for
# volumes too small to hold the host's missing space, which are left alone
# because resetting them gains nothing. A recreate that leaves the host below
# the floor is reported as `[WORK_VOLUME_UNRECOVERED]` rather than as a fix.
# The launch continues either way: a host that cannot claim must still run and
# report (Issue #477), and the hard floor below is what stops it.
#
# Order (Issue #4498): the first thing either path does on a host below its
# floor is reclaim regenerable build caches (reclaim_host_caches). Only then
# does any decision here weigh recreating a volume, and a reclaim that brings
# the host back above its floor means no volume is destroyed at all.
HEAL_STATE_FILE="${VIBE_WORK_VOLUME_HEAL_STATE:-${HOME}/.vibe-coder/work-volume-heal}"

# Whether the previous launch recorded that this runtime refused to trim the
# work volume (Issue #2253). Read from the reading the launcher itself wrote
# (Issue #2077): the pre-build reset runs before this launch's volume init,
# so the last launch's verdict is the freshest one there is.
host_disk_trim_refused() {
  local file="${RUN_CORE_LOG_DIR:-}/host-disk.json"
  [[ -n "${RUN_CORE_LOG_DIR:-}" && -f "${file}" ]] || return 1
  grep -q '"workVolumeTrimRefused":true' "${file}"
}

# Free (field 2) or total (field 4) kilobytes of the gate's filesystem.
host_disk_field_kb() {
  df -kP "${disk_gate_path}" 2>/dev/null |
    awk -v f="$1" 'NR>1 {v=$(NF-f)} END {print v}'
}

# What the container store holds, in one bounded reading (Issue #6114). The
# launch samples it once, so growth during a cycle was never recorded. The
# command bounds itself; `bounded` is the second bound where `timeout` exists.
# Logs one line, and keeps the sizes for the worker's host-disk reading. A part
# not measured in time is logged as unknown and left out of the reading, never
# written as 0. Best-effort: always returns 0.
# Usage: sample_container_store <why>
sample_container_store() {
  local out="" kind fields=""
  out="$(bounded 45 "${DENO_CMD}" run \
    --frozen --lock="${BASE_DIR}/worker/deno/deno.lock" \
    --allow-env --allow-read --allow-run \
    "${BASE_DIR}/worker/deno/mod.ts" container-store-usage \
    --runtime "${RUNTIME}" \
    --store-path "${container_store}" </dev/null 2>/dev/null)" || out=""
  if ! [[ "${out}" =~ ^images=([0-9]+|unknown)\ containers=([0-9]+|unknown)\ volumes=([0-9]+|unknown)$ ]]; then
    out="images=unknown containers=unknown volumes=unknown"
  fi
  log_run_core "container-store at $1: ${out} (bytes)"
  for kind in images containers volumes; do
    if [[ "${out}" =~ ${kind}=([0-9]+) ]]; then
      fields+="\"${kind}\":${BASH_REMATCH[1]},"
    fi
  done
  container_store_json="{${fields}\"measuredAt\":$(date +%s)}"
  return 0
}

# The floor the worker stops claiming at, in kilobytes: the larger of the two
# terms the plan carries. The terms are resolved by `resolveDiskFloors` in
# worker/deno/lib/host_disk.ts — `.config.json` first, then
# VIBE_HOST_DISK_LOW_FLOOR_GB / VIBE_HOST_DISK_LOW_FLOOR_PERCENT, then the
# defaults (Issues #289, #732) — so the launcher heals at exactly the floor
# the worker claims at, and a floor stated in the configuration is not
# silently ignored by the launcher because it only ever read the environment.
claim_floor_kb() {
  local total_kb="$1" gb="${claim_floor_gb}" pct="${claim_floor_percent}"
  local by_gb by_pct
  [[ "${gb}" =~ ^[0-9]+$ ]] || gb=20
  [[ "${pct}" =~ ^[0-9]+$ && "${pct}" -le 100 ]] || pct=10
  by_gb=$((gb * 1024 * 1024))
  by_pct=$((total_kb * pct / 100))
  if ((by_gb > by_pct)); then printf '%s' "${by_gb}"; else printf '%s' "${by_pct}"; fi
}

# The floor, and where it came from, for a message an operator can act on.
# A refused claim that names only a number leaves the reader to guess which
# knob would move it (Issue #732).
claim_floor_detail() {
  local total_kb="$1" floor_kb
  floor_kb="$(claim_floor_kb "${total_kb}")"
  printf 'floor %s MB (larger of %s GB and %s%% of %s MB; %s)' \
    "$((floor_kb / 1024))" "${claim_floor_gb}" "${claim_floor_percent}" \
    "$((total_kb / 1024))" "${claim_floor_origin:-unknown}"
}

# True when the plan marks this volume as one a disk reset may destroy and
# recreate (Issue #2216).
#
# The launcher used to decide that by size alone, and it can only measure a
# volume whose store it can see: Docker and Podman keep theirs elsewhere, so
# `volume_store_kb` fails there by construction. An unmeasurable
# content-approval store therefore skipped the minimum-size guard
# (Issue #2117) entirely and was recreated for disk - and a recreated
# approval store reads as a genuine first encounter, so every tracked issue
# is re-baselined against its body as it stands now and content edited after
# approval verifies as unchanged. Role is a fact the plan knows; size is a
# measurement that can be absent.
#
# Arguments: the volume name. Returns non-zero when the volume must be kept.
volume_may_reset() {
  local candidate
  for candidate in ${resettable_volume_names[@]+"${resettable_volume_names[@]}"}; do
    [[ "${candidate}" == "$1" ]] && return 0
  done
  return 1
}

volume_not_resettable_detail() {
  printf 'work-volume: leaving %s alone - the launch plan does not list it as a volume a disk reset may destroy; the content-approval store is the tamper baseline for every issue the worker may claim, and wiping it re-baselines them all against their current bodies (Issue #2216)' "$1"
}

# Kilobytes the runtime's store holds for a named volume; non-zero when the
# store layout is one this launcher cannot measure.
volume_store_kb() {
  local path="${container_store}/volumes/$1"
  [[ -d "${path}" ]] || return 1
  du -sk "${path}" 2>/dev/null | awk 'END {print $1}'
}

# Host build-cache reclaim (Issue #4498). A developer host below its claiming
# floor is mostly regenerable build caches - stale cargo `target` directories
# and their kind - and nothing ever removed them, so the launcher went on
# recreating work volumes it could not make room with. Before any decision
# that destroys a work volume, the launch asks reclaim-host-caches to remove
# the caches that are old, unused and tagged CACHEDIR.TAG, oldest first, until
# the floor and its headroom are met. Every decision lives in that command;
# this shell runs it once per launch, logs what it says, and carries on
# whatever it finds.
#
# Issue #5744: it runs on every launch, not only on a host already short. A
# host with room gets the command's routine sweep, which removes only caches
# idle past host_cache_reclaim_routine_age_hours (a week by default), so the
# caches never pile up into the next disk-floor wedge.
#
# Its stdout lines are prefixed [HOST_CACHE_RECLAIM]. The last one, present
# only when the host is still below the floor, names the largest host
# directories; the text after `largest host directories: ` is kept in
# host_largest_dirs for the unrecovered message and the host-disk reading.
# Exit 0 whenever the command ran. Any other status means the reclaim itself
# failed: that is said loudly and never fatal, because a launch that cannot
# reclaim must still run and report (Issue #477).
host_cache_reclaim_done=""

# Logs a failed reclaim on stderr and in run_core.log. Never fatal.
host_cache_reclaim_failed() {
  local detail="[HOST_CACHE_RECLAIM] failed - $1; the launch carries on without the host cache reclaim (Issue #4498)"
  echo "[run.sh] ${detail}" >&2
  log_run_core "${detail}"
}

# Arguments: the claiming floor, in kilobytes. Runs the reclaim at most once per
# launch: the pre-build reset and the post-init heal both reach it, and the
# second call must not reclaim again. Always returns 0.
reclaim_host_caches() {
  local floor_kb="$1" avail_kb out line status=0
  [[ -z "${host_cache_reclaim_done}" ]] || return 0
  host_cache_reclaim_done=1
  avail_kb="$(host_disk_field_kb 2)"
  if ! [[ "${avail_kb}" =~ ^[0-9]+$ ]]; then
    host_cache_reclaim_failed "the host's free space could not be measured, so reclaim-host-caches was not run"
    return 0
  fi
  if [[ -z "${DENO_CMD}" ]]; then
    host_cache_reclaim_failed "there is no Deno runtime to run reclaim-host-caches"
    return 0
  fi
  if ((avail_kb < floor_kb + CARGO_BUILD_HEADROOM_KB)); then
    log_run_core "host-cache-reclaim: $((avail_kb / 1024)) MB free on ${disk_gate_path} is short of the claiming floor of $((floor_kb / 1024)) MB plus the $((CARGO_BUILD_HEADROOM_KB / 1024)) MB cargo build headroom - reclaiming regenerable build caches before any work volume is touched (Issues #4498, #4540)"
  else
    log_run_core "host-cache-reclaim: $((avail_kb / 1024)) MB free on ${disk_gate_path} clears the claiming floor of $((floor_kb / 1024)) MB plus the $((CARGO_BUILD_HEADROOM_KB / 1024)) MB cargo build headroom - routine sweep of build caches idle past the routine age (Issue #5744)"
  fi
  out="$(bounded 600 "${DENO_CMD}" run \
    --frozen --lock="${BASE_DIR}/worker/deno/deno.lock" \
    --allow-env --allow-read --allow-write --allow-run \
    "${BASE_DIR}/worker/deno/mod.ts" reclaim-host-caches \
    --base-dir "${BASE_DIR}" \
    --free-kb "${avail_kb}" \
    --floor-kb "${floor_kb}" \
    --disk-path "${disk_gate_path}" \
    --protect "${BASE_DIR}" </dev/null)" || status=$?
  while IFS= read -r line; do
    [[ -n "${line}" ]] || continue
    echo "${line}" >&2
    log_run_core "${line}"
    case "${line}" in
      "[HOST_CACHE_RECLAIM] largest host directories: "*)
        host_largest_dirs="${line#*largest host directories: }" ;;
    esac
  done <<<"${out}"
  if ((status != 0)); then
    host_cache_reclaim_failed "reclaim-host-caches exited ${status}"
  fi
  return 0
}

# The free space a cargo build needs above the claiming floor, in kilobytes:
# EPHEMERAL_CARGO_HEADROOM_BYTES (25 GiB) in worker/deno/lib/heavy_build_gate.ts.
# Short of it, the worker claims nothing it can build in a cargo repository
# (Issue #4540), so the command reclaims there and not only below the floor.
# Here it only words the log line: the command applies the headroom itself.
CARGO_BUILD_HEADROOM_KB=26214400

# Runs the reclaim on every launch (Issue #5744): short of the claiming floor
# plus the cargo build headroom (Issue #4540) the command reclaims toward that
# target, and with room to spare it runs only its routine sweep. Called before
# the heal decides anything, so a launch whose pre-build reset was never
# reached (the image already exists) still reclaims first. Volume recreation
# keeps its own floor-only test. Always returns 0.
reclaim_host_caches_each_launch() {
  local avail_kb total_kb
  avail_kb="$(host_disk_field_kb 2)"
  total_kb="$(host_disk_field_kb 4)"
  [[ "${avail_kb}" =~ ^[0-9]+$ && "${total_kb}" =~ ^[1-9][0-9]*$ ]] || return 0
  reclaim_host_caches "$(claim_floor_kb "${total_kb}")"
}

# The host is above its floor, so no unrecovered report is outstanding and the
# last one's list is no longer the one to deduplicate against (Issue #4498).
forget_host_largest_dirs() {
  rm -f "${HEAL_STATE_FILE}-largest" 2>/dev/null || true
}

# A heal that did not clear the floor reports what is still wrong. Never a
# silent retry, and never dressed up as a fix.
#
# Issue #4498: the message names the host's largest directories when the cache
# reclaim reported them, and a launch that reports the same paths as the last
# one is shown briefly on stderr - the full message stays in run_core.log. The
# digest covers the paths only, not their sizes, so a directory that is merely
# growing does not reopen the alert.
#
# Usage: report_unrecovered [--declined] <message>
report_unrecovered() {
  if [[ "${1:-}" == --declined ]]; then
    work_volume_recreate_declined=true
    shift
  fi
  local message="$1" full digest last_digest=""
  local stored="${HEAL_STATE_FILE}-largest"
  if [[ -n "${host_largest_dirs}" ]]; then
    message="${message} - largest host directories: ${host_largest_dirs}"
  fi
  full="[WORK_VOLUME_UNRECOVERED] ${message} (Issues #478, #226)"
  if [[ -z "${host_largest_dirs}" ]]; then
    rm -f "${stored}" 2>/dev/null || true
    echo "[run.sh] ${full}" >&2
    log_run_core "${full}"
    return 0
  fi
  digest="$(printf '%s' "${host_largest_dirs}" | sed -e 's/ ([0-9.]* GB)//g' -e 's/ (unmeasured)//g' | cksum)"
  last_digest="$(cat "${stored}" 2>/dev/null || true)"
  mkdir -p "$(dirname "${stored}")" 2>/dev/null || true
  printf '%s\n' "${digest}" >"${stored}" 2>/dev/null || true
  if [[ "${digest}" == "${last_digest}" ]]; then
    echo "[run.sh] [WORK_VOLUME_UNRECOVERED] unchanged since the last launch (details in the run log)" >&2
    log_run_core "${full}"
    return 0
  fi
  echo "[run.sh] ${full}" >&2
  log_run_core "${full}"
}

# The size below which a volume is never reset (Issue #2117). Resetting a
# small volume returns nothing worth having to the host, and one of them —
# the content-approval store, ~70 MB — is the tamper baseline for every issue
# the worker may claim; wiping it for disk cost GRQ-23 a whole run. GB from
# the operator knob; VIBE_WORK_VOLUME_HEAL_MIN_KB is the fine-grained form
# the launcher tests use.
volume_reset_min_kb() {
  local kb="${VIBE_WORK_VOLUME_HEAL_MIN_KB:-}" gb="${VIBE_WORK_VOLUME_HEAL_MIN_GB:-1}"
  if [[ "${kb}" =~ ^[0-9]+$ ]]; then
    printf '%s' "${kb}"
    return 0
  fi
  [[ "${gb}" =~ ^[0-9]+$ ]] || gb=1
  printf '%s' "$((gb * 1024 * 1024))"
}

volume_too_small_detail() {
  printf 'work-volume: leaving %s alone - it holds %s MB, below the %s MB reset minimum; resetting it would return nothing to the host and, for the content-approval store, would discard the tamper baseline (Issue #2117)' \
    "$1" "$(($2 / 1024))" "$(($3 / 1024))"
}

# The share of the host's shortfall a reset must return before destroying the
# clones is worth it (Issue #2313). 100 - the default - means the reset must
# be able to clear the claiming floor on its own; 0 disables the gate.
volume_reset_shortfall_percent() {
  local pct="${VIBE_WORK_VOLUME_HEAL_SHORTFALL_PERCENT:-100}"
  [[ "${pct}" =~ ^[0-9]+$ ]] || pct=100
  printf '%s' "${pct}"
}

# Kilobytes the resettable volumes must hold before a recreate is worth it:
# the operator's share of the shortfall (floor - free), never less than the
# Issue #2117 minimum. GRQ-23 was 10-20 GB short of its floor while the work
# volume held 364 MB - 12.1 GB at its largest - so six recreates in 30 hours
# destroyed every clone, worktree and Graft graph and cleared the floor not
# once. A volume that cannot cover the missing space is not where it went.
#
# Arguments: free kilobytes, floor kilobytes.
volume_reset_required_kb() {
  local avail_kb="$1" floor_kb="$2" min_kb pct shortfall=0 cover
  min_kb="$(volume_reset_min_kb)"
  pct="$(volume_reset_shortfall_percent)"
  if ((floor_kb > avail_kb)); then
    shortfall=$((floor_kb - avail_kb))
  fi
  cover=$((shortfall * pct / 100))
  if ((cover > min_kb)); then printf '%s' "${cover}"; else printf '%s' "${min_kb}"; fi
}

# Kilobytes the named volumes the plan allows a reset to destroy hold in the
# runtime's store, on stdout; non-zero when none of them could be measured.
# An absent measurement is never read as "they hold nothing" - Docker and
# Podman keep their volumes where this launcher cannot look, and a guess must
# not decide a destruction (Issues #2216, #2313).
resettable_held_kb() {
  local volume kb total=0 status=1
  for volume in "$@"; do
    volume_may_reset "${volume}" || continue
    kb="$(volume_store_kb "${volume}" || true)"
    [[ "${kb}" =~ ^[0-9]+$ ]] || continue
    total=$((total + kb))
    status=0
  done
  printf '%s' "${total}"
  return "${status}"
}

volume_cannot_cover_detail() {
  printf '%s hold only %s MB in %s against a %s MB shortfall, and a reset must return %s MB - the host'"'"'s missing space is somewhere else, so recreating them would destroy the clones for nothing (Issue #2313)' \
    "$1" "$(($2 / 1024))" "${container_store}" "$(($3 / 1024))" "$(($4 / 1024))"
}

# Free kilobytes measured after a recreate that did not clear the floor
# (Issue #2313) - the reading that already proved these volumes are not where
# this host's space went. Kept beside the last-reset stamp, not inside it, so
# the stamp's format is unchanged.
UNRECOVERED_STATE_FILE="${VIBE_WORK_VOLUME_UNRECOVERED_STATE:-${HEAL_STATE_FILE}-unrecovered}"

record_unrecovered_free_kb() {
  mkdir -p "$(dirname "${UNRECOVERED_STATE_FILE}")" 2>/dev/null || true
  printf '%s\n' "$1" >"${UNRECOVERED_STATE_FILE}" 2>/dev/null || true
}

forget_unrecovered_free_kb() {
  rm -f "${UNRECOVERED_STATE_FILE}" 2>/dev/null || true
}

# The recorded reading on stdout when a previous recreate already failed to
# clear the floor AND this host's free space has not moved since by more than
# the reset minimum; non-zero otherwise. Destroying the clones a second time
# against an unchanged reading is the six-recreates-in-30-hours loop of
# Issue #2313.
unrecovered_free_kb() {
  local avail_kb="$1" last delta tolerance
  last="$(cat "${UNRECOVERED_STATE_FILE}" 2>/dev/null || true)"
  [[ "${last}" =~ ^[0-9]+$ ]] || return 1
  delta=$((avail_kb - last))
  if ((delta < 0)); then delta=$((-delta)); fi
  tolerance="$(volume_reset_min_kb)"
  ((delta <= tolerance)) || return 1
  printf '%s' "${last}"
}

unrecovered_repeat_detail() {
  printf 'a previous recreate already left %s with %s MB free, still below the claiming floor, and it is now %s MB - the host'"'"'s missing space is somewhere else, so %s are left alone until that reading moves (Issue #2313)' \
    "${disk_gate_path}" "$(($1 / 1024))" "$(($2 / 1024))" "$3"
}

# Issue #4498: a host below its claiming floor first reclaims its regenerable
# build caches (reclaim_host_caches, once per launch), and only a host still
# short after that is weighed against the volumes below. A reclaim that brings
# the host back above the floor returns here with no volume destroyed.
#
# Issue #2092: a host below its claiming floor resets any work volume big
# enough to matter BEFORE the image build. The reset the volume init drives
# (below) needs an image — the init runs inside it — so a host whose build is
# failing could never reclaim its disk: GRQ-23 fell from 24 GB free to 11 GB
# in under an hour while loop.sh retried a broken builder, and a human deleted
# the volume by hand. The measurement is the same one heal_untrimmable_volumes
# makes; only the order changes. A recreated volume is root-owned, and the
# init that follows the build re-owns it exactly as it does after that heal.
#
# Headroom (Issue #2253): on a runtime that refuses to trim, what a volume
# holds now is what the next cycle allocates again — GRQ-23 launched 430 MB
# above the floor with a 22 GB image over 6 GB of live data, drained the pool
# minutes later, and lost the cycle. So a trim-refused volume is reset when
# the free space is within its own allocation of the floor, not only below it.
reset_work_volumes_before_launch() {
  local reset_phase="$1"
  local avail_kb total_kb floor_kb floor_detail volume kb trim_refused=false
  avail_kb="$(host_disk_field_kb 2)"
  total_kb="$(host_disk_field_kb 4)"
  [[ "${avail_kb}" =~ ^[0-9]+$ && "${total_kb}" =~ ^[1-9][0-9]*$ ]] || return 0
  floor_kb="$(claim_floor_kb "${total_kb}")"
  host_disk_trim_refused && trim_refused=true

  # With an existing image, the volume init can try a fresh trim and the
  # post-init heal handles a host already below the floor. The early check
  # covers the headroom above the floor that the post-init heal leaves alone.
  if [[ "${reset_phase}" == "pre-launch" ]] &&
    { [[ "${trim_refused}" != true ]] || ((avail_kb < floor_kb)); }; then
    return 0
  fi

  # Issue #4498: reclaim regenerable build caches first. Nothing below may
  # destroy a work volume until the host has been given the chance to recover
  # from its own caches, and a reclaim that recovers it is the whole fix.
  if ((avail_kb < floor_kb)); then
    reclaim_host_caches "${floor_kb}"
    local reclaimed_kb
    reclaimed_kb="$(host_disk_field_kb 2)"
    if [[ "${reclaimed_kb}" =~ ^[0-9]+$ ]]; then
      avail_kb="${reclaimed_kb}"
    fi
  fi
  if [[ "${trim_refused}" != true ]] && ((avail_kb >= floor_kb)); then
    forget_host_largest_dirs
    return 0
  fi
  floor_detail="$(claim_floor_detail "${total_kb}")"
  local min_kb need_kb
  min_kb="$(volume_reset_min_kb)"

  # Cover the shortfall or destroy nothing (Issue #2313). A host below its
  # floor because its own data grew is not healed by wiping clones the reset
  # cannot make up the difference with; it is told where its space went.
  if ((avail_kb < floor_kb)); then
    local recorded_kb held_kb required_kb
    if recorded_kb="$(unrecovered_free_kb "${avail_kb}")"; then
      report_unrecovered --declined "$(unrecovered_repeat_detail "${recorded_kb}" "${avail_kb}" "the work volumes")"
      return 0
    fi
    required_kb="$(volume_reset_required_kb "${avail_kb}" "${floor_kb}")"
    if held_kb="$(resettable_held_kb ${volume_names[@]+"${volume_names[@]}"})" &&
      ((held_kb < required_kb)); then
      report_unrecovered --declined "$(volume_cannot_cover_detail "the resettable volumes" "${held_kb}" "$((floor_kb - avail_kb))" "${required_kb}")"
      return 0
    fi
  fi

  for volume in ${volume_names[@]+"${volume_names[@]}"}; do
    # Role before size (Issue #2216): a volume the plan does not list is kept
    # whatever it holds, and whether or not its store can be measured.
    if ! volume_may_reset "${volume}"; then
      log_run_core "$(volume_not_resettable_detail "${volume}")"
      continue
    fi
    kb="$(volume_store_kb "${volume}" || true)"
    [[ "${kb}" =~ ^[0-9]+$ ]] || continue
    need_kb="${floor_kb}"
    [[ "${trim_refused}" == true ]] && need_kb=$((floor_kb + kb))
    ((avail_kb >= need_kb)) && continue
    if ((kb < min_kb)); then
      log_run_core "$(volume_too_small_detail "${volume}" "${kb}" "${min_kb}")"
      continue
    fi
    if ((avail_kb >= floor_kb)); then
      echo "[run.sh] ${reset_phase} reset of volume ${volume}: $((avail_kb / 1024)) MB free is within the $((kb / 1024)) MB it holds of the claiming ${floor_detail}, and this runtime returns no trimmed blocks (Issue #2253)" >&2
      log_run_core "work-volume: ${reset_phase} reset of ${volume} - $((avail_kb / 1024)) MB free is within $((kb / 1024)) MB of the claiming ${floor_detail}; what ${volume} holds now is what a trim-refused cycle allocates again, so the host would drain mid-cycle (Issue #2253)"
    else
      echo "[run.sh] resetting volume ${volume} before the build: $((avail_kb / 1024)) MB free is below the claiming ${floor_detail} and it holds $((kb / 1024)) MB (Issue #2092)" >&2
      log_run_core "work-volume: pre-build reset of ${volume} - $((avail_kb / 1024)) MB free is below the claiming ${floor_detail} and ${volume} holds $((kb / 1024)) MB in ${container_store}; the build comes first, and a host that cannot build must still reclaim its disk (Issue #2092)"
    fi
    if recreate_volume "${volume}"; then
      mkdir -p "$(dirname "${HEAL_STATE_FILE}")" 2>/dev/null || true
      printf '%s\n' "$(date +%s)" >"${HEAL_STATE_FILE}" 2>/dev/null || true
    else
      log_run_core "work-volume: ${reset_phase} reset of ${volume} failed - see the runtime error above"
    fi
  done
}

# Longest one image build may take. A build takes minutes; this bound is for one
# that never returns. On GRQ-3 a build froze on "sending tarball" and, because
# launchd starts nothing while a launcher is running, the host stayed dead for
# 22 hours until a person noticed.
IMAGE_BUILD_TIMEOUT_SECONDS="${VIBE_IMAGE_BUILD_TIMEOUT_SECONDS:-3600}"
if ! [[ "${IMAGE_BUILD_TIMEOUT_SECONDS}" =~ ^[1-9][0-9]*$ ]]; then
  IMAGE_BUILD_TIMEOUT_SECONDS=3600
fi

# Build an image, streaming the output and capturing it for the heal.
# Returns the build's own exit status, not tee's, and sets BUILD_TIMED_OUT when
# the bound ended it. --foreground keeps the build in this process group, so
# Ctrl-C and launchd still reach it.
# Usage: run_build <runtime build args...>
BUILD_TIMED_OUT=false
run_build() {
  local status=0
  local -a bound=()
  if [[ -n "${TIMEOUT_CMD}" ]]; then
    bound=("${TIMEOUT_CMD}" --foreground -k 30 "${IMAGE_BUILD_TIMEOUT_SECONDS}")
  fi
  BUILD_TIMED_OUT=false
  set +e
  ${bound[@]+"${bound[@]}"} "${RUNTIME}" "$@" </dev/null 2>&1 |
    tee "${BUILD_LOG}" >&2
  status="${PIPESTATUS[0]}"
  set -e
  if bounded_timed_out "${status}"; then
    BUILD_TIMED_OUT=true
    echo "[run.sh] the image build did not finish within" \
      "${IMAGE_BUILD_TIMEOUT_SECONDS}s and was stopped" | tee -a "${BUILD_LOG}" >&2
    log_run_core "container-build: ${IMAGE} build stopped after ${IMAGE_BUILD_TIMEOUT_SECONDS}s without finishing"
  fi
  return "${status}"
}

# Ask container-build-heal to classify the captured build failure and, when the
# builder's storage is what failed, restart it (Issue #4441). Exit 0 = healed,
# 3 = not a healable failure, anything else = the heal itself failed.
heal_builder() {
  local attempt="$1" status=0
  local -a timed_out=()
  [[ "${BUILD_TIMED_OUT}" == true ]] && timed_out=(--timed-out)
  # Captured as well as streamed (Issue #1019): when the heal itself fails,
  # what it said is the whole account of why, and the launcher used to keep
  # only the status it exited with.
  HEAL_LOG="${HEAL_LOG:-$(mktemp "${TMPDIR:-/tmp}/vibe-heal.XXXXXX")}"
  set +e
  bounded 900 "${DENO_CMD}" run \
    --frozen --lock="${BASE_DIR}/worker/deno/deno.lock" \
    --allow-env --allow-read --allow-run \
    "${BASE_DIR}/worker/deno/mod.ts" container-build-heal \
    --runtime "${RUNTIME}" \
    --log "${BUILD_LOG}" \
    --attempt "${attempt}" ${timed_out[@]+"${timed_out[@]}"} </dev/null 2>&1 | tee "${HEAL_LOG}" >&2
  status="${PIPESTATUS[0]}"
  set -e
  return "${status}"
}

# Content-derived identity: a changed container definition is a different
# reference, so an absent reference is exactly the rebuild signal (#4062).
reused_worker_image=true
if ! "${RUNTIME}" "${exists_args[@]}" >/dev/null 2>&1; then
  reused_worker_image=false
  echo "[run.sh] building ${IMAGE}" >&2
  record_phase image_build
  reset_work_volumes_before_launch pre-build
  BUILD_LOG="$(mktemp "${TMPDIR:-/tmp}/vibe-build.XXXXXX")"

  build_status=0
  run_build "${build_args[@]}" || build_status=$?

  # Builder self-heal (Issue #4441). An ENOSPC mid-export leaves Apple
  # container's BuildKit VM with a read-only filesystem, and every later
  # launch then dies with "read-only file system" before it builds anything -
  # on host-23 loop.sh backed off to 960 s and would have retried for ever.
  # Exactly one heal and one retry per launch: a build that failed for its own
  # reasons still fails here, exactly as it always has.
  if ((build_status != 0)); then
    heal_status=0
    # Set once the build's own output has reached run_core.log, so the failing
    # exit below records it exactly once (Issue #1019).
    build_output_recorded=""
    heal_builder 1 || heal_status=$?

    if ((heal_status == 0)); then
      echo "[run.sh] retrying the build of ${IMAGE} after a builder" \
        "restart (Issue #4441)" >&2
      log_run_core "container-build-heal: builder restarted after a builder failure - retrying ${IMAGE}"
      build_status=0
      run_build "${build_args[@]}" || build_status=$?
      if ((build_status == 0)); then
        log_run_core "container-build-heal: retry of ${IMAGE} succeeded"
      else
        # A second failure in the same launch escalates to a builder recreate,
        # so the next launch starts from a clean builder rather than the
        # damaged one. This launch still fails - it never loops.
        log_run_core "container-build-heal: retry of ${IMAGE} failed (status ${build_status}) - recreating the builder"
        heal_builder 2 || echo "[run.sh] warning: could not recreate the" \
          "${RUNTIME} builder" >&2
      fi
    elif ((heal_status == BUILD_NOT_HEALABLE_EXIT)); then
      # Classifying the failure as not-healable is the right decision; logging
      # the classification *instead of* the evidence is what left an operator
      # reproducing by hand a failure the machine had already observed
      # (Issue #1019).
      record_build_failure_evidence \
        "container-build-heal: ${IMAGE} build failed for a reason the builder heal does not cover" \
        "${BUILD_LOG}" "build output"
      build_output_recorded=1
    else
      # The heal's own output, for the same reason: a status code says which
      # step failed and nothing about what it found.
      record_build_failure_evidence \
        "container-build-heal: could not heal the ${RUNTIME} builder (status ${heal_status})" \
        "${HEAL_LOG}" "heal output"
    fi

    if ((build_status != 0)); then
      echo "Error: failed to build ${IMAGE}" >&2
      if [[ -z "${build_output_recorded}" ]]; then
        record_build_failure_evidence \
          "container-build: ${IMAGE} build failed (status ${build_status})" \
          "${BUILD_LOG}" "build output"
      fi
      # The build's own diagnostics are the only account of why this host
      # cannot reconstruct its environment, so the escalation carries them
      # (Issue #709) - and the heal's alongside them, which the auto-filed
      # image_build issues used to reduce to a status code (Issue #1019).
      if [[ -s "${HEAL_LOG}" ]]; then
        {
          printf '\n--- container-build-heal output ---\n'
          cat "${HEAL_LOG}"
        } >>"${BUILD_LOG}" 2>/dev/null || true
      fi
      EVIDENCE_LOG="${BUILD_LOG}"
      exit "${build_status}"
    fi
  fi

  # The operator's private layer (Issue #980), built FROM the standard image
  # the step above just produced. It is reached only when that build
  # succeeded - a `FROM` naming a tag that does not exist cannot build - and a
  # deployment that configures no extension carries no arguments here at all.
  if [[ ${#extension_build_args[@]} -gt 0 ]]; then
    echo "[run.sh] building the container extension for ${IMAGE}" >&2
    extension_status=0
    run_build "${extension_build_args[@]}" || extension_status=$?
    # A build that never returned gets the same one heal and one retry.
    if [[ "${BUILD_TIMED_OUT}" == true ]] && heal_builder 1; then
      extension_status=0
      run_build "${extension_build_args[@]}" || extension_status=$?
    fi
    if ((extension_status != 0)); then
      echo "Error: failed to build the container extension for ${IMAGE}" >&2
      EVIDENCE_LOG="${BUILD_LOG}"
      exit "${extension_status}"
    fi
  fi
fi

# Prune the tags this reference superseded (Issue #4162). The content-derived
# tag rebuilds on every container-definition change and nothing used to delete
# the tag it replaced: on host-23 four multi-gigabyte images filled the store and
# the next build died mid-export with "No space left on device". ${IMAGE} is the
# only reference a future launch of this checkout can use, so every other
# vibe-coder tag goes - a rollback rebuilds from the builder cache, which is
# deliberately left alone. ${KEEP_IMAGES} is the plan's whole image dependency
# chain, not just ${IMAGE}: a deployment with a private extension layer runs an
# image built FROM the standard one, and keeping only the leaf untagged that
# base on every launch (Issue #1059). Runs on every launch, not only after a
# build, so a host already carrying a backlog reclaims it now. Best-effort by
# design: a prune that cannot run says so and the launch continues, because
# reclaiming disk must never block the worker.
if ! bounded 600 "${DENO_CMD}" run \
  --frozen --lock="${BASE_DIR}/worker/deno/deno.lock" \
  --allow-env --allow-read --allow-run \
  "${BASE_DIR}/worker/deno/mod.ts" container-image-prune \
  --runtime "${RUNTIME}" \
  --keep "${KEEP_IMAGES}" </dev/null >&2; then
  echo "[run.sh] warning: could not prune superseded ${IMAGE} tags" >&2
fi

# Container-store telemetry (Issue #4331): the store lives on the host, so
# only the launcher can see it. One line per launch in run_core.log names
# the size per component; a fleet host that starts growing shows it here
# long before "No space left on device". Best-effort, macOS/Apple container
# only (Docker/Podman keep their stores elsewhere and prune themselves).
if [[ -d "${container_store}" ]] && command -v du >/dev/null 2>&1; then
  store_line="$(cd "${container_store}" 2>/dev/null && du -sh -- * 2>/dev/null | awk '{printf "%s=%s ", $2, $1}')"
  store_total="$(du -sh "${container_store}" 2>/dev/null | cut -f1)"
  printf '%s container-store: total=%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${store_total:-?}" "${store_line}" \
    >>"${RUN_CORE_LOG_DIR}/run_core.log" 2>/dev/null || true
fi

# Reclaim the host container store (Issue #227). Host GRQ-23 crashed out of
# disk with ~20 GB reclaimable that nothing touched: the stopped builder's
# 13 GB rootfs, 5.8 GB of dangling image layers, and throwaway volumes the
# container tests leaked when they were killed. The command removes
# `vibe-test-*` volumes by name (never the production volumes, which nothing
# references at this point), prunes dangling layers (never the pinned base
# images), and deletes the builder only when the store's filesystem is below
# the free-space floor — its cache is what keeps a rebuild cheap. Best-effort:
# reclaiming disk must never block a launch.
if ! bounded 600 "${DENO_CMD}" run \
  --frozen --lock="${BASE_DIR}/worker/deno/deno.lock" \
  --allow-env --allow-read --allow-run \
  "${BASE_DIR}/worker/deno/mod.ts" container-store-prune \
  --runtime "${RUNTIME}" \
  --store-path "${container_store}" </dev/null >&2; then
  echo "[run.sh] warning: could not reclaim the ${RUNTIME} store" >&2
fi

# Does the runtime's stop failure mean "there was no builder to stop"?
#
# Substring match, case-insensitively, against the fragments the launch plan
# carries for this runtime. An empty pattern list answers no to everything,
# so a runtime whose wording is unknown keeps warning rather than going
# quiet about a real failure.
builder_absent() {
  local detail lowered pattern
  detail="$1"
  ((${#builder_absent_patterns[@]})) || return 1
  lowered="$(printf '%s' "${detail}" | tr '[:upper:]' '[:lower:]')"
  for pattern in "${builder_absent_patterns[@]}"; do
    pattern="$(printf '%s' "${pattern}" | tr '[:upper:]' '[:lower:]')"
    [[ -n "${pattern}" && "${lowered}" == *"${pattern}"* ]] && return 0
  done
  return 1
}

# Stop the runtime's persistent build helper (Issue #4331). Apple container
# starts a `buildkit` builder VM for `container build` and leaves it running
# for ever — 2 CPUs, 2 GB and a 13 GB rootfs on every fleet host, observed
# still up 25 hours after the build it served. The image exists at this
# point (built above or already present), so the builder has nothing to do
# until the next definition change, when `container build` restarts it
# implicitly. Runtimes without a builder container carry no arguments here.
#
# Runs *after* the store prune (Issue #492), which deletes the builder
# outright when the host is below the free-space floor: stopping something
# a later step in the same launch is about to delete was pointless work,
# and it guaranteed that the next launch found nothing to stop.
#
# "Nothing to stop" is success, and the common case: the builder only
# exists after a build, and most launches find the image already built. A
# stop that fails for any other reason still warns — with the runtime's own
# explanation, which the previous `2>&1` to /dev/null threw away, leaving a
# warning that named no cause at all.
if [[ ${#builder_stop_args[@]} -gt 0 ]]; then
  builder_stop_err="$(mktemp -t vibe-builder-stop.XXXXXX)"
  if ! bounded 120 "${RUNTIME}" "${builder_stop_args[@]}" \
    </dev/null >/dev/null 2>"${builder_stop_err}"; then
    builder_stop_detail="$(tr '\n' ' ' <"${builder_stop_err}" | sed 's/[[:space:]]*$//')"
    if builder_absent "${builder_stop_detail}"; then
      log_run_core "builder-stop: no ${RUNTIME} builder to stop"
    else
      echo "[run.sh] warning: could not stop the ${RUNTIME} builder helper:" \
        "${builder_stop_detail:-no explanation given}" >&2
      log_run_core "builder-stop: failed: ${builder_stop_detail:-no explanation given}"
    fi
  fi
  rm -f "${builder_stop_err}"
fi

# Work-volume preparation (Issue #710). Everything from here to the launch
# below drives the container runtime - `volume create`, and the ownership init,
# which is itself a `run`. Those failures used to reach the supervisor still
# carrying the `runtime_detection` marker written on this script's first line,
# so an init container that never started (the runtime's own 125) was reported
# as a runtime-detection failure while the same alert said the status came from
# the runtime client. The marker now names the phase the launcher is really in.
record_phase volume_init

# Named volumes (Issue #4186): the work dir and its approval-state sibling
# live on runtime-managed volumes, not host directories. `volume inspect` and
# `volume create` are spelled identically on every supported runtime, so they
# are written out here; *removal* is not — Docker and Podman say `volume rm`,
# Apple `container` says `volume delete` — so the plan carries that verb and
# `recreate_volume` below uses it (Issue #731). The ownership init runs on
# every launch — it is
# an idempotent root chown of the mount roots, so a first launch that dies
# between create and chown heals on the next one.
for volume in ${volume_names[@]+"${volume_names[@]}"}; do
  if ! "${RUNTIME}" volume inspect "${volume}" >/dev/null 2>&1; then
    echo "[run.sh] creating volume ${volume}" >&2
    "${RUNTIME}" volume create "${volume}" </dev/null >/dev/null
  fi
done

# The named volume mounted at an init target, on stdout; non-zero when no
# volume maps to that target.
volume_for_target() {
  local target="$1" candidate arg
  for candidate in ${volume_names[@]+"${volume_names[@]}"}; do
    for arg in "${init_args[@]}"; do
      if [[ "${arg}" == "${candidate}:${target}" ]]; then
        printf '%s' "${candidate}"
        return 0
      fi
    done
  done
  return 1
}

# Volumes the runtime refused to trim, by name (Issue #478). Rewritten by
# every run_volume_init from the init's `VOLUME_TRIM_REFUSED <target>` lines.
trim_refused_volumes=()

# Record the trim refusals in one init's output. A refusal is a fact about
# this host's runtime, not a warning to be lost in stderr: it is what
# heal_untrimmable_volumes below acts on.
note_trim_refusals() {
  local line target volume
  trim_refused_volumes=()
  while IFS= read -r line; do
    [[ "${line}" == VOLUME_TRIM_REFUSED\ * ]] || continue
    target="${line#VOLUME_TRIM_REFUSED }"
    volume="$(volume_for_target "${target}" || true)"
    if [[ -z "${volume}" ]]; then
      echo "[run.sh] volume-init could not trim ${target} but no volume maps to it" >&2
      continue
    fi
    trim_refused_volumes+=("${volume}")
    log_run_core "work-volume: the runtime refused to trim ${volume} (${target}) - the volume image keeps every block it holds (Issue #478)"
  done <<<"${1}"
}

# The init run (Issues #4186, #229) checks each block-device volume's
# filesystem and chowns the roots. Exit 3 names the volume(s) e2fsck could
# not repair on stdout (`VOLUME_UNREPAIRABLE <target>`): those are recreated
# — the clones are disposable, everything of value is pushed — and the init
# runs once more. Any other failure is the launch failure it always was.
run_volume_init() {
  local out status=0
  out="$("${RUNTIME}" "${init_args[@]}" </dev/null)" || status=$?
  if ((status == 3)); then
    local target volume line recreated=0
    while IFS= read -r line; do
      [[ "${line}" == VOLUME_UNREPAIRABLE\ * ]] || continue
      target="${line#VOLUME_UNREPAIRABLE }"
      volume="$(volume_for_target "${target}" || true)"
      if [[ -z "${volume}" ]]; then
        echo "[run.sh] volume-init reported ${target} unrepairable but no volume maps to it" >&2
        continue
      fi
      echo "[run.sh] recreating volume ${volume}: its filesystem could not be repaired (Issue #229)" >&2
      log_run_core "volume-init: recreating ${volume} (${target}) - filesystem unrepairable (Issue #229)"
      # A recreate that fails leaves the init's own exit 3 to be reported:
      # better the unrepairable filesystem than a misleading "already exists".
      if recreate_volume "${volume}"; then
        recreated=1
      fi
    done <<<"${out}"
    if ((recreated)); then
      status=0
      out="$("${RUNTIME}" "${init_args[@]}" </dev/null)" || status=$?
    fi
  fi
  note_trim_refusals "${out}"
  return "${status}"
}
if [[ "${reused_worker_image}" == true ]]; then
  reset_work_volumes_before_launch pre-launch
fi
run_volume_init

# Where the host's free space is measured: the container store when it
# exists, else HOME (the same filesystem on macOS).

heal_untrimmable_volumes() {
  # Issue #4498: a host below its floor reclaims its build caches before this
  # heal may destroy anything, and every launch runs the routine sweep
  # (Issue #5744). A no-op when the pre-build reset has already reclaimed this
  # launch: reclaim_host_caches runs once per launch.
  reclaim_host_caches_each_launch
  ((${#trim_refused_volumes[@]})) || return 0

  local avail_kb total_kb floor_kb volume
  avail_kb="$(host_disk_field_kb 2)"
  total_kb="$(host_disk_field_kb 4)"
  if ! [[ "${avail_kb}" =~ ^[0-9]+$ && "${total_kb}" =~ ^[1-9][0-9]*$ ]]; then
    report_unrecovered "the runtime refused to trim ${trim_refused_volumes[*]} and ${disk_gate_path} could not be measured - no volume is destroyed on a guess"
    return 0
  fi
  floor_kb="$(claim_floor_kb "${total_kb}")"
  local floor_detail
  floor_detail="$(claim_floor_detail "${total_kb}")"
  if ((avail_kb >= floor_kb)); then
    # The host is above its floor, so whatever a past recreate failed to
    # recover has been recovered by something else (Issue #2313).
    forget_unrecovered_free_kb
    forget_host_largest_dirs
    log_run_core "work-volume: trim refused for ${trim_refused_volumes[*]}; $((avail_kb / 1024)) MB free is above the claiming ${floor_detail} - the image is ratcheting but the host is not short (Issue #478)"
    return 0
  fi
  log_run_core "host-disk: $((avail_kb / 1024)) MB free on ${disk_gate_path} is below the claiming ${floor_detail} (Issues #226, #732)"

  # Role before size (Issue #2216): the volumes this heal is even allowed to
  # destroy, named by the plan. Everything else is kept - a measurement it
  # cannot make must never be what spares the content-approval store.
  local resettable_refused=()
  for volume in "${trim_refused_volumes[@]}"; do
    if volume_may_reset "${volume}"; then
      resettable_refused+=("${volume}")
    else
      log_run_core "$(volume_not_resettable_detail "${volume}")"
    fi
  done
  if ((${#resettable_refused[@]} == 0)); then
    report_unrecovered --declined "the runtime refused to trim ${trim_refused_volumes[*]} and none of them may be destroyed to reclaim disk - the host's missing space is somewhere else"
    return 0
  fi

  # Ask the state before asking the volumes (Issue #2313): when a recreate has
  # already left this host below its floor and its free space has not moved
  # since, the answer is in that reading, not in another set of destroyed
  # clones. GRQ-23 recreated six times in 30 hours on readings that never
  # changed by more than a gigabyte.
  local recorded_kb
  if recorded_kb="$(unrecovered_free_kb "${avail_kb}")"; then
    report_unrecovered --declined "$(unrecovered_repeat_detail "${recorded_kb}" "${avail_kb}" "${resettable_refused[*]}")"
    return 0
  fi

  # Measure before deciding (Issue #2077): what the volumes hold on the host
  # is the one fact that says whether a recreate can clear the floor. Only
  # volumes holding the host's missing space are worth destroying, so the
  # threshold is the shortfall itself (Issue #2313), never a fixed gigabyte
  # that a ratcheting image clears within a cycle or two.
  local kb held_kb=0 measured=0 sum_required_kb
  sum_required_kb="$(volume_reset_required_kb "${avail_kb}" "${floor_kb}")"
  for volume in "${resettable_refused[@]}"; do
    kb="$(volume_store_kb "${volume}" || true)"
    if [[ "${kb}" =~ ^[0-9]+$ ]]; then
      measured=1
      held_kb=$((held_kb + kb))
    fi
  done
  if ((measured)) && ((held_kb < sum_required_kb)); then
    report_unrecovered --declined "$(volume_cannot_cover_detail "${resettable_refused[*]}" "${held_kb}" "$((floor_kb - avail_kb))" "${sum_required_kb}")"
    return 0
  fi

  # No interval holds a reset back (Issue #2077). The old 24 h guard left
  # GRQ-23 — 45 GB re-ratcheted in eleven hours with 1.2 GB live, 3% free —
  # claiming nothing for thirteen hours and heading for the disk-full crash of
  # #226. The volume is disposable; the host is not. The last reset is still
  # recorded so the log says how fast the image is ratcheting.
  local now last
  now="$(date +%s)"
  last="$(cat "${HEAL_STATE_FILE}" 2>/dev/null || echo 0)"
  [[ "${last}" =~ ^[0-9]+$ ]] || last=0
  if ((last > 0)); then
    log_run_core "work-volume: ${resettable_refused[*]} hold $((held_kb / 1024)) MB and the last reset was $(((now - last) / 60)) minutes ago - the host is below its floor again, so the volume is reset again; it is disposable and the host is not (Issue #2077)"
  fi

  local reset_min_kb
  reset_min_kb="$(volume_reset_min_kb)"
  for volume in "${resettable_refused[@]}"; do
    # Each volume on its own size (Issue #2117): the sum above says the host
    # has something to gain; this says whether THIS volume is part of it.
    kb="$(volume_store_kb "${volume}" || true)"
    if [[ "${kb}" =~ ^[0-9]+$ ]] && ((kb < reset_min_kb)); then
      log_run_core "$(volume_too_small_detail "${volume}" "${kb}" "${reset_min_kb}")"
      continue
    fi
    echo "[run.sh] recreating volume ${volume}: the runtime refuses to trim it and the host is below its claiming floor (Issue #478)" >&2
    log_run_core "work-volume: recreating ${volume} - trim refused and $((avail_kb / 1024)) MB free is below the $((floor_kb / 1024)) MB claiming floor (Issue #478)"
    if ! recreate_volume "${volume}"; then
      report_unrecovered "${volume} could not be recreated - see the runtime error above; the host is still below its claiming floor"
      return 0
    fi
  done
  mkdir -p "$(dirname "${HEAL_STATE_FILE}")" 2>/dev/null || true
  printf '%s\n' "${now}" >"${HEAL_STATE_FILE}" 2>/dev/null || true

  # A fresh volume is root-owned and unchecked, so the init runs again.
  run_volume_init

  # Measured, not assumed: the heal is only a heal if the host got the space.
  avail_kb="$(host_disk_field_kb 2)"
  if [[ "${avail_kb}" =~ ^[0-9]+$ ]] && ((avail_kb >= floor_kb)); then
    forget_unrecovered_free_kb
    forget_host_largest_dirs
    log_run_core "work-volume: the recreate returned ${disk_gate_path} to $((avail_kb / 1024)) MB free, above the $((floor_kb / 1024)) MB claiming floor (Issue #478)"
    return 0
  fi
  # Remember the reading that proved it (Issue #2313), so the next launch
  # reports where the space went rather than destroying the clones again.
  # Flagged only when the reading was recorded: the next launch declines
  # against that record, so an unrecorded reading would be followed by a
  # recreate and the flag would promise the opposite.
  if [[ "${avail_kb}" =~ ^[0-9]+$ ]]; then
    record_unrecovered_free_kb "${avail_kb}"
    work_volume_recreate_unrecovered=true
  fi
  report_unrecovered "the recreate left ${disk_gate_path} with $((avail_kb / 1024)) MB free, still below the $((floor_kb / 1024)) MB claiming floor - the work volume is not where this host's space went"
}
heal_untrimmable_volumes

# Hard free-disk floor (Issue #226). Host GRQ-23 ran its data volume to zero
# with the worker running: log writes failed, two issues' work was lost and
# the host went down. Everything above has had its chance to reclaim; if the
# filesystem holding the container store is still below the floor, this
# launch stops here — the supervisor's backoff retries later. Measured on the
# store when it exists, else on HOME (the same filesystem on macOS).
#
# The gate runs AFTER the volume init (Issue #384), because the init is what
# trims the work volume and that trim is the only thing that returns the
# guest's freed blocks to the host. Gating first made the floor unreachable
# by construction: a host below it refused the launch, the volume was never
# trimmed, and the thin-provisioned image kept every block it had ever been
# allocated — GRQ-23 sat there for days, claiming nothing. Where the runtime
# refuses that trim, the self-heal above has already recreated the volume
# (Issue #478), so this reading is taken after both have had their chance.
disk_avail_kb="$(host_disk_field_kb 2)"
disk_hard_floor_gb="${VIBE_HOST_DISK_HARD_FLOOR_GB:-5}"

# A disk decision taken after a refused trim must say so (Issue #734). The
# refusal never triggers a decision by itself — the heal above requires the
# host to be below its claiming floor as well, and this floor is a measurement
# of the host — but where a runtime cannot discard, the space the guest freed
# never comes back, so the refusal is the reason the reading is what it is. An
# operator reading "refusing to launch: 900 MB free" with no mention of it is
# left with an unexplained work refusal.
trim_refusal_note=""
if ((${#trim_refused_volumes[@]})); then
  trim_refusal_note=" - this runtime refused to trim ${trim_refused_volumes[*]} on this launch, so the volume image keeps every block it holds and the guest's own reclaim cannot return host disk (Issues #384, #734)"
fi

if [[ "${disk_avail_kb}" =~ ^[0-9]+$ && "${disk_hard_floor_gb}" =~ ^[0-9]+$ ]]; then
  if ((disk_avail_kb < disk_hard_floor_gb * 1024 * 1024)); then
    echo "[run.sh] refusing to launch: ${disk_gate_path} has $((disk_avail_kb / 1024)) MB free," \
      "below the ${disk_hard_floor_gb} GB hard floor (VIBE_HOST_DISK_HARD_FLOOR_GB) (Issue #226)${trim_refusal_note}" >&2
    log_run_core "host-disk: refused launch - $((disk_avail_kb / 1024)) MB free on ${disk_gate_path} is below the ${disk_hard_floor_gb} GB hard floor (Issue #226)${trim_refusal_note}"
    # The launch is already refused; this only records what used the space.
    sample_container_store "refusal"
    exit 1
  fi
  disk_total_kb="$(host_disk_field_kb 4)"
  if [[ "${disk_total_kb}" =~ ^[1-9][0-9]*$ ]]; then
    log_run_core "host-disk: $((disk_avail_kb / 1024)) MB free on ${disk_gate_path}; claiming $(claim_floor_detail "${disk_total_kb}")${trim_refusal_note}"
  else
    log_run_core "host-disk: $((disk_avail_kb / 1024)) MB free on ${disk_gate_path}${trim_refusal_note}"
  fi
fi
# The same reading, in the file the running worker will read from now on
# (Issue #1550) - so the first tick after launch has something to compare to.
write_host_disk_reading

# Exit status this launcher reports after reaping a wedged container - a named
# reason rather than a bare failure, and deliberately outside the runtime CLI's
# own 125/126/127 range. Kept in step with CONTAINER_WEDGED_EXIT_STATUS in
# worker/deno/lib/container_watchdog.ts by the launcher tests (Issue #4173).
CONTAINER_WEDGED_EXIT_STATUS=87

# Early wedge check (Issue #5161). Every this-many seconds the watchdog asks
# `container-reap --if-silent` whether the worker log has been silent long
# enough (VIBE_GUEST_SILENCE_SECONDS, read by the command) and the guest has
# stopped answering `exec` (or confirms an exited guest after its shutdown
# grace); if so it is reaped before the deadline. 0
# turns the early check off.
GUEST_SILENCE_CHECK_SECONDS="${VIBE_GUEST_SILENCE_CHECK_SECONDS:-300}"
if ! [[ "${GUEST_SILENCE_CHECK_SECONDS}" =~ ^[0-9]+$ ]]; then
  GUEST_SILENCE_CHECK_SECONDS=300
fi
# The smallest guest suspension the watchdog credits back to its deadline
# (Issue #5544). 0 turns the credit off.
WATCHDOG_SUSPEND_MIN_SECONDS="${VIBE_WATCHDOG_SUSPEND_MIN_SECONDS:-120}"
if ! [[ "${WATCHDOG_SUSPEND_MIN_SECONDS}" =~ ^[0-9]+$ ]]; then
  WATCHDOG_SUSPEND_MIN_SECONDS=120
fi
# Status `container-reap --if-silent` exits with when it did nothing (disabled,
# not silent, no log, or the guest answered). Kept in step with
# GUEST_ANSWERING_EXIT in worker/deno/lib/guest_silence_watch.ts.
GUEST_ANSWERING_EXIT=3

# How often the attached launcher hands the running worker a fresh host-disk
# reading (Issue #1691). Five minutes matches the scheduler tick the worker's
# fifteen-minute adoption window was sized for; the override exists for the
# launcher tests, which cannot wait five minutes to see a rewrite.
HOST_DISK_REFRESH_SECONDS="${VIBE_HOST_DISK_REFRESH_SECONDS:-300}"
if ! [[ "${HOST_DISK_REFRESH_SECONDS}" =~ ^[1-9][0-9]*$ ]]; then
  HOST_DISK_REFRESH_SECONDS=300
fi

# Refresh `host-disk.json` while the container client is alive (Issue #1691).
# Runs only as a background job beside the watchdog below, with the same
# discipline: the inherited traps are dropped so it can neither record a
# second launcher outcome nor swallow the kill that ends it, and the sleep's
# streams are detached so an orphaned sleep cannot hold this launcher's stdout
# open. The reading is taken after each interval, never before the first one:
# the launch already wrote one.
# shellcheck disable=SC2317,SC2329
refresh_host_disk_while_running() {
  trap - EXIT TERM INT
  local client_pid="$1" avail_kb total_kb now sampled_at=0
  while kill -0 "${client_pid}" 2>/dev/null; do
    sleep "${HOST_DISK_REFRESH_SECONDS}" >/dev/null 2>&1
    kill -0 "${client_pid}" 2>/dev/null || return 0
    write_host_disk_reading
    # Issue #6114: below the claiming floor, say what the store holds while the
    # container that grew is still there to measure. After the reading above, so
    # the worker never waits for it to learn the host is short, and at most
    # every fifteen minutes.
    avail_kb="$(host_disk_field_kb 2)"
    total_kb="$(host_disk_field_kb 4)"
    [[ "${avail_kb}" =~ ^[0-9]+$ && "${total_kb}" =~ ^[1-9][0-9]*$ ]] || continue
    ((avail_kb < $(claim_floor_kb "${total_kb}"))) || continue
    now="$(date +%s)"
    ((now - sampled_at >= 900)) || continue
    sampled_at="${now}"
    sample_container_store "low host disk"
    write_host_disk_reading
  done
}

# How many seconds the guest was suspended by its host, out of the <elapsed>
# seconds since launch (Issue #5544): the elapsed time less the guest's own
# uptime from /proc/uptime. On a Docker or Podman host /proc/uptime is the
# shared host kernel's uptime, which is never below the elapsed time, so the
# result is 0 there. The guest boots a little after the watchdog starts; the
# minimum credit (VIBE_WATCHDOG_SUSPEND_MIN_SECONDS) absorbs that. Any failure
# of the probe echoes 0, so the watchdog reaps as it did before.
# shellcheck disable=SC2317,SC2329
guest_suspended_seconds() {
  local elapsed="$1"
  local output field uptime
  # Apple container exec can forward TERM to a wedged guest and keep waiting.
  # Use a hard signal here so the watchdog itself cannot hang on the probe.
  output="$("${TIMEOUT_CMD}" -s KILL 10 "${RUNTIME}" exec "${CONTAINER_NAME}" cat /proc/uptime \
    </dev/null 2>/dev/null)" || output=""
  field="${output%%[[:space:]]*}"
  uptime="${field%%.*}"
  if ! [[ "${uptime}" =~ ^[0-9]+$ ]]; then
    echo 0
    return 0
  fi
  uptime=$((10#${uptime}))
  if ((elapsed > uptime)); then
    echo $((elapsed - uptime))
  else
    echo 0
  fi
}

# The outer watchdog (Issue #4173). The runtime client is waited on under the
# plan's deadline instead of for ever: on expiry the reaper kills the container
# and, when the runtime refuses ("running and can not be deleted"), SIGKILLs
# the client and the runtime helper process holding the VM. Runs as a child of
# this shell so the wait below is untouched - `wait` still reports the client's
# own status - and writes the marker before reaping so the exit status can name
# the reason. Before the deadline it also runs the early silent-guest check
# (Issue #5161): the reaper itself decides whether the log is silent and the
# guest has stopped answering, and reaps (writing its own marker) only then.
# That marker records the decision, not a finished reap: when the early command
# exits non-zero after writing it (cut short by the remaining-deadline bound,
# or the container survived), this watchdog completes the reap below instead
# of trusting the marker. When the deadline passes with the client still
# running, the watchdog asks the guest how long it has been up (Issue #5544):
# time the host suspended the VM is credited back to the deadline, up to one
# more deadline in total, before the reap.
# shellcheck disable=SC2317,SC2329
watchdog_reap_on_deadline() {
  # Runs only as a background job, so it drops the launcher's EXIT trap for its
  # own subshell: bash would otherwise run that trap when this returns, and the
  # launcher would record a second outcome and remove its own evidence
  # (Issue #711).
  trap - EXIT
  local client_pid="$1"
  local poll=15
  if ((WATCHDOG_SECONDS < poll)); then
    poll=1
  fi
  if ((GUEST_SILENCE_CHECK_SECONDS > 0 && GUEST_SILENCE_CHECK_SECONDS < poll)); then
    poll=1
  fi

  local started=$SECONDS
  local waited=0
  local since_check=0
  local last_check=$SECONDS
  local deadline=${WATCHDOG_SECONDS}
  local credited=0
  local elapsed suspended credit
  local poll_interval=${poll}
  local remaining check_budget
  local check_status
  local early_reap_unfinished=""
  while :; do
    poll=${poll_interval}
    while ((waited < deadline)); do
      kill -0 "${client_pid}" 2>/dev/null || return 0
      # The sleep's own streams are detached: when this watchdog is stopped after
      # a clean run, an orphaned sleep must not hold the launcher's stdout pipe
      # open and stall whoever is reading it.
      remaining=$((deadline - (SECONDS - started)))
      ((remaining < poll)) && poll=$remaining
      ((poll > 0)) || break
      sleep "${poll}" >/dev/null 2>&1
      waited=$((SECONDS - started))
      ((waited < deadline)) || break
      since_check=$((SECONDS - last_check))
      if [[ -n "${TIMEOUT_CMD}" ]] && ((GUEST_SILENCE_CHECK_SECONDS > 0 &&
        since_check >= GUEST_SILENCE_CHECK_SECONDS)) &&
        kill -0 "${client_pid}" 2>/dev/null; then
        last_check=$SECONDS
        check_status=0
        check_budget=$((deadline - waited))
        ((check_budget > 300)) && check_budget=300
        bounded "${check_budget}" "${DENO_CMD}" run \
          --frozen --lock="${BASE_DIR}/worker/deno/deno.lock" \
          --allow-env --allow-read --allow-write --allow-run \
          --allow-sys=hostname,systemMemoryInfo \
          "${BASE_DIR}/worker/deno/mod.ts" container-reap \
          --runtime "${RUNTIME}" \
          --name "${CONTAINER_NAME}" \
          --client-pid "${client_pid}" \
          --evidence-dir "${RUN_CORE_LOG_DIR}" \
          --if-silent \
          --wedge-marker "${WEDGE_MARKER}" \
          </dev/null >&2 || check_status=$?
        if [[ -s "${WEDGE_MARKER}" ]]; then
          if ((check_status == 0)); then
            echo "[run.sh] watchdog: ${CONTAINER_NAME} stopped answering after" \
              "its log went silent - reaped it early (Issue #5161)" >&2
            kill -KILL "${client_pid}" 2>/dev/null || true
            return 0
          fi
          # The marker only records the decision to reap: the command writes it
          # before the evidence capture and the kill. A non-zero status means the
          # reap was cut short (the remaining-deadline bound) or left the
          # container standing, so finish it below with a full cleanup budget.
          early_reap_unfinished=${check_status}
          echo "[run.sh] warning: the early reap of ${CONTAINER_NAME} exited" \
            "${check_status} before it finished - completing it now" \
            "(Issue #5161)" >&2
          break
        elif ((check_status != GUEST_ANSWERING_EXIT)); then
          echo "[run.sh] warning: the early silent-guest check exited" \
            "${check_status} without reaping ${CONTAINER_NAME}; the" \
            "deadline still stands (Issue #5161)" >&2
        fi
      fi
      waited=$((SECONDS - started))
    done
    # The deadline has passed with the client alive. An early reap cut short
    # is completed below as it always was; otherwise the guest's suspended time
    # is credited back to the deadline (Issue #5544) before the reap.
    if [[ -n "${early_reap_unfinished}" ]]; then
      break
    fi
    kill -0 "${client_pid}" 2>/dev/null || return 0
    if [[ -z "${TIMEOUT_CMD}" ]] ||
      ((WATCHDOG_SUSPEND_MIN_SECONDS == 0 || waited < WATCHDOG_SUSPEND_MIN_SECONDS)); then
      break
    fi
    elapsed=$((SECONDS - started))
    suspended="$(guest_suspended_seconds "${elapsed}")"
    credit=$((suspended - credited))
    if ((credit > WATCHDOG_SECONDS - credited)); then
      credit=$((WATCHDOG_SECONDS - credited))
    fi
    if ((credit > 0 && credit >= WATCHDOG_SUSPEND_MIN_SECONDS)); then
      credited=$((credited + credit))
      deadline=$((deadline + credit))
      echo "[run.sh] watchdog: ${CONTAINER_NAME}'s guest was suspended for ${credit}s (its uptime is below the ${elapsed}s elapsed) - extending the deadline to ${deadline}s (Issue #5544)" >&2
      continue
    fi
    break
  done
  if [[ -z "${early_reap_unfinished}" ]]; then
    kill -0 "${client_pid}" 2>/dev/null || return 0
  fi

  local reap_reason
  if [[ -n "${early_reap_unfinished}" ]]; then
    # The marker already names the reason (container_silent): keep it.
    reap_reason="the launcher's early silent-guest reap exited ${early_reap_unfinished} before it finished"
  else
    echo "[run.sh] watchdog: ${CONTAINER_NAME} is still running after" \
      "${deadline}s - reaping it (Issue #4173)" >&2
    printf 'container_wedged\n' >"${WEDGE_MARKER}"
    reap_reason="the launcher's ${deadline}s watchdog deadline expired"
    if ((credited > 0)); then
      reap_reason+=", ${credited}s of it credited for guest suspension"
    fi
  fi

  # Issue #4253: the reaper writes hard-kill evidence into the worker log
  # directory before it kills anything. Capture is best-effort and bounded, so
  # it never blocks the reap; --allow-sys=hostname,systemMemoryInfo lets it record
  # the host and its memory.
  # An early command cut short after it wrote its record has captured already;
  # the completing reap then skips a second capture (no --evidence-dir).
  local evidence_args=(--evidence-dir "${RUN_CORE_LOG_DIR}")
  if [[ -n "${early_reap_unfinished}" ]] &&
    compgen -G "${RUN_CORE_LOG_DIR}/hard-kill-${CONTAINER_NAME}-*.json" >/dev/null; then
    evidence_args=()
  fi
  if ! bounded 300 "${DENO_CMD}" run \
    --frozen --lock="${BASE_DIR}/worker/deno/deno.lock" \
    --allow-env --allow-read --allow-write --allow-run \
    --allow-sys=hostname,systemMemoryInfo \
    "${BASE_DIR}/worker/deno/mod.ts" container-reap \
    --runtime "${RUNTIME}" \
    --name "${CONTAINER_NAME}" \
    --client-pid "${client_pid}" \
    --reason "${reap_reason}" \
    ${evidence_args[@]+"${evidence_args[@]}"} \
    </dev/null >&2; then
    echo "[run.sh] warning: the container reaper did not clear" \
      "${CONTAINER_NAME}" >&2
  fi

  # Last resort, whatever the reaper managed: the client must not outlive its
  # own reaping, or this launcher - and the supervisor behind it - waits for
  # ever, which is the failure this watchdog exists to end.
  kill -KILL "${client_pid}" 2>/dev/null || true
}

# Created before the container starts: a launcher that cannot write its own
# marker must fail here, not after it has a container to look after.
WEDGE_MARKER="$(mktemp "${TMPDIR:-/tmp}/vibe-wedge.XXXXXX")"

record_phase container_run

# How long the capture is given to drain once the client has exited, before it
# is quoted as far as it got. Seconds, because end-of-file arrives with the
# client's last write; the bound is only there so a helper still holding the
# pipe cannot stall this launcher.
RUN_DRAIN_SECONDS=10

# The proxy has to be listening before the worker starts. A failure here
# exits non-zero and the trap removes whatever was created. The worker
# capture FIFO is created only after this succeeds: a refused sidecar
# never opens the FIFO writer, leaving its reader blocked in open(). There is no
# fallback onto the runtime's open network (Issue #4047).
if [[ "${EGRESS_ENFORCED}" == "true" ]]; then
  start_egress_sidecar
elif [[ -n "${PROXY_NAME}" ]]; then
  # Apple uses its own measured lifecycle and the shared policy/proxy. The
  # manager keeps the controlled host endpoint alive until this launch exits.
  "${DENO_CMD}" run --frozen --lock="${BASE_DIR}/worker/deno/deno.lock" \
    --allow-env --allow-read --allow-write --allow-run --allow-net --allow-sys \
    "${BASE_DIR}/worker/deno/apple_egress_launch_main.ts" \
    "${PLAN_FILE}" "${PLAN_FILE}.apple-ready" "${RUN_CORE_LOG_DIR}" "$$" &
  APPLE_EGRESS_PID=$!
  for _ in {1..1500}; do
    [[ -f "${PLAN_FILE}.apple-ready" ]] && break
    if ! kill -0 "${APPLE_EGRESS_PID}" 2>/dev/null; then
      echo "Error: Apple egress setup failed; refusing to launch" >&2
      exit 90
    fi
    sleep 0.2
  done
  if [[ ! -f "${PLAN_FILE}.apple-ready" ]]; then
    echo "Error: Apple egress setup timed out; refusing to launch" >&2
    exit 90
  fi
  run_args=()
  while IFS= read -r -d '' token; do run_args+=("${token}"); done <"${PLAN_FILE}.apple-ready"
fi

# Capture the client's stderr while it still reaches the console (Issue #711).
# Issue #711 was the third self-heal report to say `container_start`, `exit
# status 125` and nothing about why: the client's own explanation went to the
# console and was kept nowhere. tee keeps the console live - the container's
# output IS this run's console, so it must not be held back until exit - and
# leaves a copy the outcome recorder can quote.
#
# Through a FIFO rather than a pipeline, because $! must stay the client's own
# PID: a pipeline would put tee there instead, and the watchdog below would
# then wait on, and reap, the wrong process.
#
# Set up before the container starts, because a capture armed after the launch
# would miss the refusal it exists to record. A host with no tee or mkfifo
# launches without it and says so: evidence is what a failure would be reported
# with, and the worker run itself is what the host is for - so the missing tool
# costs the report its cause, never the run.
if command -v tee >/dev/null 2>&1 && command -v mkfifo >/dev/null 2>&1; then
  RUN_LOG="$(mktemp "${TMPDIR:-/tmp}/vibe-run.XXXXXX")"
  RUN_ERR_FIFO="${RUN_LOG}.err"
  # Owner-only, and at creation (Issue #1299). mktemp gives the log 0600; a
  # FIFO takes the umask instead, so without -m it lands 0644 on the usual 022
  # in a world-readable temporary directory. A second reader on this pipe is
  # destructive as well as passive: bytes another process consumes are bytes
  # tee never sees, so it would silently truncate the very evidence a refused
  # start is reported with. -m is POSIX, and closes the window a follow-up
  # chmod would only narrow.
  mkfifo -m 600 "${RUN_ERR_FIFO}"
  tee -a "${RUN_LOG}" >&2 <"${RUN_ERR_FIFO}" &
  RUN_TEE_PID=$!
else
  echo "[run.sh] warning: no tee/mkfifo on this host - a refused container" \
    "start will be reported without the runtime's own explanation" \
    "(Issue #711)" >&2
fi


LAUNCH_IN_FLIGHT=1
if [[ -n "${RUN_LOG}" ]]; then
  "${RUNTIME}" "${run_args[@]}" "$@" </dev/null 2>"${RUN_ERR_FIFO}" &
else
  "${RUNTIME}" "${run_args[@]}" "$@" </dev/null &
fi
CHILD_PID=$!
LAUNCH_IN_FLIGHT=""
deliver_pending_signal

watchdog_reap_on_deadline "${CHILD_PID}" &
WATCHDOG_PID=$!
refresh_host_disk_while_running "${CHILD_PID}" &
HOST_DISK_REFRESH_PID=$!

status=0
wait_for_child || status=$?

# A reap marker authorises cleanup independently of client liveness. The
# reaper can kill the client before finishing its bounded helper cleanup.
# Keep that watchdog alive until cleanup finishes; otherwise stop idle polling.
if [[ -s "${WEDGE_MARKER}" ]]; then
  wait "${WATCHDOG_PID}" 2>/dev/null || true
else
  kill "${WATCHDOG_PID}" 2>/dev/null || true
fi
kill "${HOST_DISK_REFRESH_PID}" 2>/dev/null || true

# The capture is only evidence once the copier has drained the client's stderr,
# which it has when it exits on end-of-file. Waited on rather than assumed:
# quoting a half-written log would report a refusal missing the line that
# explains it.
#
# Bounded, because this wait must never become the wedge the watchdog exists to
# end: a runtime helper that inherited the client's stderr can hold the pipe
# open after the client itself is gone. The guard's streams are detached so an
# orphaned sleep cannot hold this launcher's stdout open behind it - killing
# the guard leaves that sleep running, which is why they are detached rather
# than merely closed.
#
# A guard that ran to completion is a guard that fired, so the truncation it
# caused is reported rather than quoted as if the capture were whole.
if [[ -n "${RUN_LOG}" ]]; then
  # The guard drops every trap it inherited: EXIT so it cannot record a second
  # launcher outcome, TERM/INT so the kill below actually ends it rather than
  # being caught by this launcher's signal forwarder and leaving the drain
  # waiting out the whole deadline on every launch.
  { trap - EXIT TERM INT
    sleep "${RUN_DRAIN_SECONDS}" && kill "${RUN_TEE_PID}"; } >/dev/null 2>&1 &
  RUN_DRAIN_GUARD_PID=$!
  wait "${RUN_TEE_PID}" 2>/dev/null || true
  # SIGKILL, because SIGTERM can land in the window between the guard being
  # forked and it clearing the traps it inherited - and in that window this
  # launcher's own TERM forwarder catches it, the guard keeps sleeping, and
  # every launch pays the full deadline here. The guard holds no state, so
  # there is nothing for it to clean up on the way out.
  kill -KILL "${RUN_DRAIN_GUARD_PID}" 2>/dev/null || true
  drain_guard_status=0
  wait "${RUN_DRAIN_GUARD_PID}" 2>/dev/null || drain_guard_status=$?
  if ((drain_guard_status == 0)); then
    echo "[run.sh] warning: the container's stderr was still being written" \
      "${RUN_DRAIN_SECONDS}s after the client exited - the captured evidence" \
      "is incomplete (Issue #711)" >&2
  fi
fi

if [[ -s "${WEDGE_MARKER}" ]]; then
  if [[ "$(cat "${WEDGE_MARKER}")" == "container_silent" ]]; then
    echo "Error: container ${CONTAINER_NAME} stopped answering (its worker" \
      "log went silent and container exec did not answer) and was reaped" \
      "early - exiting ${CONTAINER_WEDGED_EXIT_STATUS} so the next cycle" \
      "runs (Issue #5161)" >&2
  else
    echo "Error: container ${CONTAINER_NAME} wedged past the" \
      "${WATCHDOG_SECONDS}s watchdog deadline and was reaped - exiting" \
      "${CONTAINER_WEDGED_EXIT_STATUS} so the next cycle runs (Issue #4173)" >&2
  fi
  status="${CONTAINER_WEDGED_EXIT_STATUS}"
fi

# The image did not provide the toolchains the checkout pins (Issue #1956).
#
# The worker probes every toolchain `container/tools.json` pins before it
# claims anything, so this status means the run was refused rather than
# charged: an `actionlint` that would not execute on this architecture, or a
# `python3` that could not import `yaml`, used to be discovered by the agent
# mid-run. The container named the toolchains on its own stderr, which the
# capture above holds, so the host log names them too.
#
# The cached tag is what gets removed: the image reference is content-derived,
# so an absent reference is exactly the rebuild signal the launch above reads
# (Issue #4062). Removing it is the only way this host stops reusing an image
# the worker has just refused.
#
# Exactly one rebuild per reference. The tag is derived from the definition,
# so a rebuild produces the same tag - and a fault the rebuild cannot clear
# would otherwise have this launcher removing and rebuilding a multi-gigabyte
# image on every cycle for ever. The second occurrence says so instead.
#
# Kept in step with TOOLCHAIN_SELFCHECK_EXIT_STATUS and
# TOOLCHAIN_SELFCHECK_FAILURE_MARKER in
# worker/deno/lib/toolchain_selfcheck.ts by the launcher tests.
TOOLCHAIN_SELFCHECK_EXIT_STATUS=89
TOOLCHAIN_SELFCHECK_FAILURE_MARKER="[TOOLCHAIN-SELFCHECK-FAILED]"
TOOLCHAIN_REBUILD_STATE="${VIBE_TOOLCHAIN_REBUILD_STATE:-${VIBE_STATE_DIR}/toolchain-selfcheck-rebuild}"

# Did this host already remove THIS reference over a failed self-check?
#
# An unreadable record reads as "no" deliberately: the bound it carries is a
# guard against a rebuild loop, and refusing the first removal because the
# record could not be read would leave a genuinely broken image in place.
toolchain_rebuild_recorded() {
  [[ -f "${TOOLCHAIN_REBUILD_STATE}" ]] || return 1
  [[ "$(cat "${TOOLCHAIN_REBUILD_STATE}" 2>/dev/null || true)" == "${IMAGE}" ]]
}

if ((status == TOOLCHAIN_SELFCHECK_EXIT_STATUS)); then
  failed_line=""
  if [[ -n "${RUN_LOG}" && -s "${RUN_LOG}" ]]; then
    failed_line="$(grep -F "${TOOLCHAIN_SELFCHECK_FAILURE_MARKER}" \
      "${RUN_LOG}" 2>/dev/null | tail -n 1 || true)"
  fi
  failed_ids=()
  if [[ -n "${failed_line}" ]]; then
    # Whitespace-split and rejoined, so the log line carries the ids alone.
    read -r -a failed_ids \
      <<<"${failed_line#*"${TOOLCHAIN_SELFCHECK_FAILURE_MARKER}"}" || true
  fi
  if ((${#failed_ids[@]})); then
    failed_detail="${failed_ids[*]}"
  else
    failed_detail="a toolchain the container did not name"
  fi

  echo "[run.sh] ${IMAGE} failed its toolchain self-check (${failed_detail})" \
    "- the worker claimed nothing (Issue #1956)" >&2
  log_run_core "toolchain-selfcheck: ${IMAGE} does not provide ${failed_detail} as pinned in container/tools.json - no issue was claimed (Issue #1956)"

  if toolchain_rebuild_recorded; then
    echo "[run.sh] [TOOLCHAIN_SELFCHECK_UNRECOVERED] ${IMAGE} still fails the" \
      "self-check after a rebuild - not removing it again (Issue #1956)" >&2
    log_run_core "[TOOLCHAIN_SELFCHECK_UNRECOVERED] ${IMAGE} still does not provide ${failed_detail} after a rebuild - the definition, not the cached tag, is what is wrong (Issue #1956)"
  else
    # The runtime's own words are kept: a removal that failed for want of a
    # running container, or a reference another tag still holds, is the whole
    # account of why the next launch will reuse this image.
    image_remove_err="$(mktemp "${TMPDIR:-/tmp}/vibe-image-rm.XXXXXX")"
    if "${RUNTIME}" "${image_remove_args[@]}" "${IMAGE}" \
      </dev/null >/dev/null 2>"${image_remove_err}"; then
      log_run_core "toolchain-selfcheck: removed ${IMAGE} - the next launch rebuilds it rather than reusing the cached tag (Issue #1956)"
      mkdir -p "$(dirname "${TOOLCHAIN_REBUILD_STATE}")" 2>/dev/null || true
      printf '%s\n' "${IMAGE}" >"${TOOLCHAIN_REBUILD_STATE}" 2>/dev/null || true
    else
      image_remove_detail="$(runtime_error_detail "${image_remove_err}")"
      echo "[run.sh] warning: could not remove ${IMAGE} (${image_remove_detail})" \
        "- the next launch will reuse the image that just failed its" \
        "self-check" >&2
      log_run_core "toolchain-selfcheck: could not remove ${IMAGE}: ${image_remove_detail} - the next launch reuses the image that just failed (Issue #1956)"
    fi
    rm -f "${image_remove_err}"
  fi
elif ((status == 0)) && toolchain_rebuild_recorded; then
  # This reference ran clean, so it got past the self-check and the rebuild
  # worked: the record must not go on suppressing a removal for a later fault.
  # Only a CLEAN run clears it - a crashed worker, a refused container start
  # or a failed rebuild says nothing about the self-check, and clearing on
  # those would hand the rebuild loop back the cycle this bound took from it.
  rm -f "${TOOLCHAIN_REBUILD_STATE}" 2>/dev/null || true
fi

# The egress self-check did not prove the policy (Issue #4048).
#
# The worker exits with this before it claims anything. The image stays: the
# fault is the network, not the cached tag, and removing it would rebuild a
# multi-gigabyte image that would fail the same check.
#
# Kept in step with EGRESS_SELFCHECK_EXIT_STATUS and
# EGRESS_SELFCHECK_FAILURE_MARKER in worker/deno/lib/egress_selfcheck.ts by
# the launcher tests.
EGRESS_SELFCHECK_EXIT_STATUS=90
EGRESS_SELFCHECK_FAILURE_MARKER="[EGRESS-SELFCHECK-FAILED]"
if ((status == EGRESS_SELFCHECK_EXIT_STATUS)); then
  echo "[run.sh] ${EGRESS_SELFCHECK_FAILURE_MARKER} egress self-check failed" \
    "- the worker claimed nothing (Issue #4048)" >&2
  log_run_core "egress-selfcheck: ${EGRESS_SELFCHECK_FAILURE_MARKER} the container's egress policy was not enforced - no issue was claimed (Issue #4048)"
fi

# A launch that failed hands this capture over as its evidence, whatever the
# status (Issue #1029).
#
# Issue #711 restricted it to the three statuses only the runtime client
# produces, reasoning that any other status came from a container that started
# and so said nothing about the launch. That does not survive a worker_run
# escalation. Exit 1 IS the worker reporting its own bootstrap, config,
# credential or loop failure, and the lines naming which one are on the stream
# this capture holds - so the one status whose cause is most knowable was the
# one reported with nothing at all. Issues #994, #995, #996 and #1029 all
# arrived that way, naming a phase and a status; Issue #945 is the same
# failure on a host running loop.sh, which passes its cycle log
# unconditionally, and it carried the cause.
#
# It also restores the network-unavailable suppression (Issue #949) on this
# path: the recorder reads the VIBE-NETWORK-UNAVAILABLE marker out of the log
# it is handed, so a launcher that hands over nothing can never classify a
# transient GitHub outage as one. Every blip then climbs the failure ladder
# instead of re-probing at the base cadence, which is how a host reaches nine
# consecutive failures over a link that has since come back.
#
# A launch that succeeded is still never quoted: there is no failure for its
# output to be the evidence of.
if ((status != 0)) && [[ -n "${RUN_LOG}" ]]; then
  EVIDENCE_LOG="${RUN_LOG}"
fi

exit "${status}"
