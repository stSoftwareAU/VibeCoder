#!/bin/bash
# We deliberately do NOT use `set -e` here. The whole point of this
# script is to continue regardless of what run.sh, sleep, or git pull
# return — Issue #1836. `-u` and `pipefail` stay on for safety.
set -uo pipefail

################################################################################
# loop.sh — never-exit supervisor wrapper around run.sh
#
# The canonical production supervision model is cron/launchd calling run.sh
# every 5 minutes. run_core runs for ~1 hour then exits; the next cron/launchd
# invocation picks up fresh code. See docs/workflows/resilience-and-concurrency.md.
#
# This script is an alternative for environments without cron/launchd.
# It continuously re-invokes run.sh and must NEVER exit on its own — only on
# SIGINT (Ctrl+C) from a human at the terminal.
#
# Issues:
#   #919  — Simplified to thin launcher matching run.sh pattern.
#   #1836 — Stop dying on SIGTERM propagated from the worker's process group
#           and on transient git pull / run.sh failures.
#   #3504 — run.sh now execs the Deno `run-entrypoint` driver directly (the bash
#           run_core.sh conductor was deleted); the signal notes below refer to
#           that driver's own SIGTERM/SIGINT handling.
#   #4065 — run.sh launches that driver inside the worker container and
#           forwards SIGTERM/SIGINT to it, exiting with the container's status,
#           so the notes below still hold across the containment boundary.
#   #342  — a launcher that stopped because the host is out of Claude quota is
#           a scheduled pause, not a failure: it exits QUOTA_PAUSE_EXIT and the
#           recorder re-probes on a fixed cadence instead of backing off.
#   #3179 — a run whose container root filesystem went read-only exits
#           ROOT_FS_FAULT_EXIT: the recorder relaunches at the base cadence and
#           counts it as a host fault rather than growing the backoff.
#   #1072 — a launcher stopped by a signal is recorded as a stop, not as a
#           failure of this host: run.sh exits with the runtime client's own
#           status (255 when its container is stopped under it), so it declares
#           the signal in a marker the recorder consumes.
#   #1403 — loop.sh and loop.ps1 are held to one supervision contract by
#           worker/deno/tests/loop_parity_test.ts: a capability added or
#           removed here without its PowerShell twin fails the gate, and the
#           three intended asymmetries are named exceptions in
#           worker/deno/lib/loop_contract.ts rather than silent drift.
#   #4072 — a failed launcher is now recorded rather than retried blindly: the
#           worker's `container-restart-backoff` command grows the wait across
#           consecutive failures, records the recovery as a self-heal event and
#           escalates a repeatedly failing host through the host's own
#           `callbacks.host_failure` hook (Issue #2108) - never GitHub.
#   #4568 — the control-plane probe stops when its loop.sh is gone or changes
#           parent, or when its watched container is gone. A live loop.sh
#           re-parented mid-cycle loses its probe until the next cycle records
#           its new parent; a fresh loop.sh reaps registered checkout orphans.
################################################################################

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
cd "${SCRIPT_DIR}" || exit 1

# Base sleep between iterations, and the first failure's backoff. Configurable
# so tests can use a short value.
LOOP_SLEEP_SECONDS="${LOOP_SLEEP_SECONDS:-60}"

# Where run.sh records the phase it reached, so a failure can be attributed to
# runtime detection, image build, container start or the worker run itself.
VIBE_STATE_DIR="${VIBE_STATE_DIR:-${HOME:-/tmp}/.vibe-coder}"
VIBE_LAUNCH_PHASE_FILE="${VIBE_LAUNCH_PHASE_FILE:-${VIBE_STATE_DIR}/last-launch-phase}"
# Where run.sh declares that it was signalled rather than that it failed
# (Issue #1072). Exported so the launcher writing it and the recorder consuming
# it below can never disagree about the path.
VIBE_LAUNCH_TERMINATION_FILE="${VIBE_LAUNCH_TERMINATION_FILE:-${VIBE_STATE_DIR}/last-launch-termination}"
export VIBE_STATE_DIR VIBE_LAUNCH_PHASE_FILE VIBE_LAUNCH_TERMINATION_FILE

WORKER_MOD="${SCRIPT_DIR}/worker/deno/mod.ts"

# Issue #633: where each cycle's console output is captured, so a failed
# launch has evidence to report. The log directory is the one the host and the
# container share — the work volume is not readable from the host. It is
# resolved below, once Deno has been located, from `.config.json` alone: on
# the host the config file is the only configuration (Issue #1388), so no
# LAUNCH_LOG_DIR or LOG_DIR in this script's environment moves it.
# LAUNCH_LOG is set empty per cycle until the file is known to be writable.
LAUNCH_LOG=""

# Keep the newest 50 and no more: these are diagnostics, not an archive, and
# an unbounded directory on the host is its own incident (Issue #633).
prune_launch_logs() {
    local keep=50
    # The epoch is in the filename, so the glob's own lexical order IS
    # chronological order — no `ls` parsing, and no assumption about mtime.
    local logs=()
    local candidate
    for candidate in "${LOOP_LOG_DIR}"/launch-*.log; do
        [[ -f "${candidate}" ]] && logs+=("${candidate}")
    done
    local excess=$(( ${#logs[@]} - keep ))
    ((excess > 0)) || return 0
    local i
    for ((i = 0; i < excess; i++)); do
        rm -f "${logs[i]}" 2>/dev/null || true
    done
}

DENO_CMD=""
for candidate in deno "${HOME:-/tmp}/.deno/bin/deno" /opt/homebrew/bin/deno /usr/local/bin/deno; do
    if command -v "${candidate}" >/dev/null 2>&1; then
        DENO_CMD="${candidate}"
        break
    fi
done

# A wedged helper must never wedge the supervisor: the calls below run under a
# time bound where the host has one (gtimeout on macOS, timeout on Linux).
TIMEOUT_CMD=""
for candidate in timeout gtimeout; do
    if command -v "${candidate}" >/dev/null 2>&1; then
        TIMEOUT_CMD="${candidate}"
        break
    fi
done

# Run a command under a time bound, where the host has one — the same helper
# run.sh carries, for the same reason.
#
# Every bound goes through here rather than spelling `timeout` literally,
# because macOS has neither binary by default (setup.sh treats `timeout` as
# container-owned and never demands it on the host) while Apple `container` —
# the runtime the control-plane probe exists for — is macOS-only. A literal
# `timeout 30 container ls` there is a `command not found` with its stderr
# discarded, so the probe answers "no container" and the Issue #323 recovery
# never fires. Unbounded is this script's documented fallback; not running at
# all is not.
#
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

# The host program answers the launcher commands that have moved off Deno
# (Issue #6365). Installed through the same wrapper run.sh uses, before the
# first such command; the build is bounded so a wedged one cannot stop the
# supervisor from starting. A failed install keeps the program already
# installed, as run.sh does.
install_host_vibecoder() {
    local installed=""
    installed="$(bounded 1800 bash "${SCRIPT_DIR}/infra/host/ensure-vibecoder.sh" \
        "${SCRIPT_DIR}" "${VIBE_STATE_DIR}/bin" </dev/null)" || installed=""
    if [[ -z "${installed}" && -x "${VIBE_STATE_DIR}/bin/vibecoder" ]]; then
        echo "loop.sh: could not install the host vibecoder executable (see above) — using the one already installed" >&2
        installed="${VIBE_STATE_DIR}/bin/vibecoder"
    fi
    printf '%s\n' "${installed}"
}

VIBECODER_CMD="$(install_host_vibecoder)"

# Where this host's logs go (Issues #872, #873, #1388). The host program's
# `log-dir` owns the one resolution — the `.config.json` `log_dir` key, then
# the platform's own standard location — so the supervisor, run.sh, run.ps1
# and the container mount cannot disagree about it, and the default moves in
# one place. The command prints the one-off legacy-location notice, and a line
# naming any LAUNCH_LOG_DIR / LOG_DIR still exported here (ignored), on stderr.
#
# Falls back — loudly, never silently — to the pre-#873 default when the
# program cannot answer: a supervisor that must never exit still says what it
# did.
resolve_launch_log_dir() {
    local resolved=""
    if [[ -n "${VIBECODER_CMD}" ]]; then
        resolved="$(bounded 120 "${VIBECODER_CMD}" log-dir </dev/null)" || resolved=""
        # Only the last stdout line: the directory.
        resolved="${resolved##*$'\n'}"
    fi
    if [[ -n "${resolved// }" ]]; then
        printf '%s\n' "${resolved}"
        return 0
    fi
    # No environment variable is consulted here either (Issue #1388): the
    # config file is read only by the program, so the one thing this script
    # may spell is the pre-#873 default. Reaching it means the program is
    # missing or broken, which run.sh treats as a refused launch anyway.
    local fallback="${HOME}/logs"
    echo "loop.sh: cannot resolve the log directory (the host vibecoder" \
        "executable is missing, or its log-dir failed) — falling back to ${fallback}" >&2
    printf '%s\n' "${fallback}"
}

LOOP_LOG_DIR="$(resolve_launch_log_dir)"
mkdir -p "${LOOP_LOG_DIR}" 2>/dev/null || true

# Record one launcher outcome and echo the seconds to wait before the next
# attempt. Falls back — loudly, never silently — to the base sleep when the
# recorder cannot run or does not answer with a plain integer (Issue #3234).
next_sleep_seconds() {
    local status="$1"
    local seconds=""

    if [[ -z "${DENO_CMD}" || ! -f "${WORKER_MOD}" ]]; then
        echo "loop.sh: cannot record launcher outcome (deno or ${WORKER_MOD} missing)" \
            "— falling back to ${LOOP_SLEEP_SECONDS}s" >&2
        echo "${LOOP_SLEEP_SECONDS}"
        return
    fi

    # --allow-sys=hostname: the alert names the machine it is about (Issue
    # #633). Without it `resolveRunHostId()` cannot read the hostname and the
    # report says "unknown-host", which is close to useless in a fleet whose
    # hosts all report into one repository.
    seconds="$(bounded 120 "${DENO_CMD}" run \
        --frozen --lock="${SCRIPT_DIR}/worker/deno/deno.lock" \
        --allow-env --allow-read --allow-write --allow-run --allow-net \
        --allow-sys=hostname \
        "${WORKER_MOD}" container-restart-backoff \
        --exit-status "${status}" \
        ${LAUNCH_LOG:+--launch-log "${LAUNCH_LOG}"} \
        --base-sleep-seconds "${LOOP_SLEEP_SECONDS}" </dev/null 2>/dev/null)"

    seconds="${seconds##*$'\n'}"
    if [[ "${seconds}" =~ ^[0-9]+$ ]]; then
        echo "${seconds}"
    else
        echo "loop.sh: container-restart-backoff gave no usable interval" \
            "— falling back to ${LOOP_SLEEP_SECONDS}s" >&2
        echo "${LOOP_SLEEP_SECONDS}"
    fi
}

# Signal handling.
#
# The Deno `run-entrypoint` driver installs its own SIGTERM/SIGINT handlers
# (the run-core loop shuts down gracefully) and exits cleanly when its
# run-duration timer expires. If launchd / cron / a human delivers SIGTERM to
# the worker process group, the signal also reaches loop.sh — which would
# otherwise inherit the default disposition and die. That is exactly what
# Issue #1836 reports: a 10-hour gap in the logs after a clean worker
# shutdown, with no "Sleeping..." line, because loop.sh died from the same
# signal that cleanly stopped the worker.
#
# We install no-op traps for SIGTERM and SIGHUP so loop.sh survives them and
# keeps supervising. Bash custom traps do not propagate to children, so the
# child still sees the default disposition for these signals — the Deno
# driver's own SIGTERM handling continues to work.
#
# SIGINT is left alone so a human at the terminal can stop the loop with
# Ctrl+C in the obvious way.
on_signal() {
    local sig="$1"
    echo "loop.sh: ${sig} received — ignoring and continuing supervision"
}
trap 'on_signal SIGTERM' SIGTERM
trap 'on_signal SIGHUP'  SIGHUP

# Sleep for the whole backoff, whatever signals arrive (Issue #4062).
#
# The traps above keep loop.sh alive, but a plain foreground `sleep` child
# keeps the default disposition, so the same SIGHUP/SIGTERM killed it and the
# backoff was skipped: a host whose launcher failed every cycle relaunched it
# every few seconds for hours. The sleep runs with both signals ignored (an
# ignored disposition survives exec), and any other early end — SIGKILL, a
# clock jump — re-sleeps whatever remains of the wall-clock deadline. SIGINT
# still ends it, so Ctrl+C stops the loop as before.
sleep_full() {
    local deadline=$(( $(date +%s) + $1 ))
    local remaining="$1"
    while (( remaining > 0 )); do
        ( trap '' SIGHUP SIGTERM; exec sleep "${remaining}" ) || \
            echo "loop.sh: sleep interrupted — sleeping out the rest of the backoff"
        remaining=$(( deadline - $(date +%s) ))
    done
}

# This supervisor records every launcher outcome itself, so run.sh must not
# also record it — one failure must be counted once (Issue #4072).
export VIBE_SUPERVISOR_RECORDS_OUTCOME=1

################################################################################
# Supervisor deadline (Issue #322)
#
# run_core bounds itself with in-process `setTimeout` watchdogs. Those are only
# as reliable as the event loop they run on, and on 2026-08-22 two agents
# saturated the container: the watchdogs fired 1350 s and 2737 s late, a kill
# could not complete, and the cycle ran 2h26m past its deadline until a human
# killed it. A timer that only fires when the process is healthy cannot bound
# an unhealthy process.
#
# So the supervisor — the one process guaranteed not to be inside the failure —
# owns a wall-clock cap. `timeout` sends SIGTERM at the cap and SIGKILL after
# the grace, and the expiry is reported to the backoff recorder as a launcher
# failure so a host that does this repeatedly escalates (Issue #4072).
#
# Default 10800 s (3 h, Issue #423): the outer bound on a cycle that finishes
# the work it started, not "one run plus a margin". Under Issue #397 a claim is
# no longer truncated at the cycle deadline, so a claim taken at minute 59
# legitimately runs its full budget with progress extensions on — and the cap
# has to sit past the end of that, or the supervisor becomes the thing that
# kills work that is still progressing. It must also stay under the launcher's
# container watchdog (WATCHDOG_MARGIN_SECONDS in
# worker/deno/lib/container_watchdog.ts adds 600 s to the worker's own
# DEFAULT_MAX_RUN_SECONDS), so the host never reaps a container this supervisor
# would still allow to run; loop_supervisor_test.ts asserts that relation.
# Set VIBE_RUN_MAX_SECONDS=0 to disable.
#
# A longer run needs a longer cap (Issue #6206). When the operator has not set
# VIBE_RUN_MAX_SECONDS, resolve_run_cap below asks the worker before each run
# for the cap that `.config.json` `run_target_seconds` and `run_finish_seconds`
# imply. The launch plan derives the watchdog from the same figure, so the two
# keep the margin above. An operator's own value always wins.
#
# The cap is exported (Issue #421) because the worker has to see it: progress
# extensions re-arm the run deadline for as long as the agent keeps making
# progress, and a policy that cannot see this cap would let a genuinely
# progressing run walk into the `timeout` SIGTERM below — no orderly WIP
# commit window, and a launcher failure recorded against the host. The worker
# reads it with VIBE_RUN_STARTED_EPOCH (exported per iteration, just before
# the run starts) and stops itself first. `0` is carried through as "disabled"
# and never as "cap at zero".
################################################################################
RUN_CAP_PINNED="${VIBE_RUN_MAX_SECONDS:+1}"
export VIBE_RUN_MAX_SECONDS="${VIBE_RUN_MAX_SECONDS:-10800}"
VIBE_RUN_KILL_GRACE_SECONDS="${VIBE_RUN_KILL_GRACE_SECONDS:-120}"

# `timeout` exits 124 on expiry; 137 when its own SIGKILL was what stopped the
# child. Both mean "the supervisor ended this run", not "the run failed".
readonly RUN_DEADLINE_EXIT=124
readonly RUN_KILLED_EXIT=137

# The worker's own "I stopped because this host is out of quota" status
# (QUOTA_PAUSE_EXIT_STATUS in worker/deno/lib/quota_pause.ts, Issue #342). A
# scheduled pause, not a crash - the recorder answers with the fixed re-probe
# cadence rather than a grown backoff.
readonly QUOTA_PAUSE_EXIT=75

# The launcher's "this host's one worker is already running" status
# (ANOTHER_WORKER_RUNNING_EXIT in worker/deno/commands/container_reap.ts,
# Issues #26, #1056). The design invariant holding, not a crash - so the
# supervisor says so rather than calling a healthy host a failing one, and the
# recorder answers with the base cadence.
readonly ANOTHER_WORKER_RUNNING_EXIT=4

# The worker's own "my container's root filesystem went read-only" status
# (ROOT_FS_FAULT_EXIT_STATUS in worker/deno/lib/root_filesystem_fault.ts,
# Issue #3179). Nothing inside that container could repair it; the fresh one
# the next launch builds is the repair, so the recorder answers with the base
# cadence rather than a grown backoff, and counts it as a host fault.
readonly ROOT_FS_FAULT_EXIT=74

# Reap what a killed run.sh leaves behind (Issue #322).
#
# run.sh execs the worker inside a container named `vibe-coder-<run.sh pid>`.
# Killing run.sh does not stop that container: on 2026-08-22 the orphaned VM
# kept running at 705% CPU with nothing supervising it, which makes the *next*
# cycle fail the same way.
#
# Orphans are identified by reparenting rather than by PID: after run.sh dies,
# its `container run` client is reparented to init (PPID 1). That test needs no
# bookkeeping, and it also clears a client stranded by an earlier cycle or by a
# human kill. A client still owned by a live run.sh has a PPID that is not 1
# and is never touched, so a healthy run is safe.
#
# Best-effort and always logged. Recovering a container whose own init has died
# is Issue #323.
reap_orphaned_containers() {
    command -v pgrep >/dev/null 2>&1 || return 0
    local pid ppid reaped=0
    while read -r pid; do
        [[ -z "${pid}" ]] && continue
        ppid="$(ps -o ppid= -p "${pid}" 2>/dev/null | tr -d ' ')"
        [[ "${ppid}" == "1" ]] || continue
        echo "loop.sh: reaping orphaned container client PID ${pid} (parent gone)"
        kill -TERM "${pid}" 2>/dev/null || true
        reaped=1
    done < <(pgrep -f "container run .*--name vibe-coder-" 2>/dev/null || true)

    [[ "${reaped}" == "1" ]] || return 0
    sleep 5
    while read -r pid; do
        [[ -z "${pid}" ]] && continue
        ppid="$(ps -o ppid= -p "${pid}" 2>/dev/null | tr -d ' ')"
        [[ "${ppid}" == "1" ]] || continue
        echo "loop.sh: orphaned client PID ${pid} survived SIGTERM — SIGKILL"
        kill -KILL "${pid}" 2>/dev/null || true
    done < <(pgrep -f "container run .*--name vibe-coder-" 2>/dev/null || true)
}

# Reap the control-plane probes that an earlier supervisor orphaned (Issue #4568).
#
# A probe registers itself as ${VIBE_PROBES_DIR}/<its PID>, holding the checkout
# it runs from. A supervisor SIGKILLed mid-cycle cannot stop its probe: the
# kernel re-parents the probe to init. At start-up an entry is acted on only
# when all of these hold, so a PID the kernel has since re-issued is never
# signalled:
#   - the entry names this checkout;
#   - the process is alive, re-parented to init (PPID 1); and
#   - its command line is loop.sh.
# An entry whose process has gone is removed; anything else is left alone.
# Best-effort, and always returns 0.
reap_orphaned_probes() {
    [[ -d "${VIBE_PROBES_DIR}" ]] || return 0
    local entry pid recorded ppid command
    for entry in "${VIBE_PROBES_DIR}"/*; do
        [[ -f "${entry}" ]] || continue
        pid="${entry##*/}"
        if [[ ! "${pid}" =~ ^[0-9]+$ ]] || ! kill -0 "${pid}" 2>/dev/null; then
            rm -f "${entry}" 2>/dev/null || true
            continue
        fi
        recorded="$(cat "${entry}" 2>/dev/null || true)"
        ppid="$(ps -o ppid= -p "${pid}" 2>/dev/null | tr -d ' ')"
        command="$(ps -o command= -p "${pid}" 2>/dev/null || true)"
        [[ "${recorded}" == "${SCRIPT_DIR}" ]] || continue
        [[ "${ppid}" == "1" ]] || continue
        [[ "${command}" == *loop.sh* ]] || continue
        echo "loop.sh: reaping orphaned control-plane probe PID ${pid} (supervisor gone)"
        kill -TERM "${pid}" 2>/dev/null || true
        rm -f "${entry}" 2>/dev/null || true
    done
    return 0
}

################################################################################
# Container control-plane liveness (Issue #323)
#
# On 2026-08-22 the container's init (`vminitd`) stopped answering. Every
# control-plane operation failed — `container exec` reset its socket,
# `container stop` returned 0 while the container kept running, `container
# kill` did nothing — and `container ls` reported the container healthy and
# `running` the whole time. Liveness was being *inferred* from the worker
# writing logs, which is a symptom of health rather than a check, and a wedged
# worker stops writing at precisely the moment a check is needed.
#
# So probe, do not infer: a trivial `exec` against the live container, and N
# consecutive failures means the control plane is gone whatever `container ls`
# says. Recovery attempts the runtime kill, then terminates the host-side
# client and the runtime helper identified by the container name. Unrelated
# Virtualization VMs stay untouched; PPID 1 is not ownership evidence.
################################################################################
VIBE_PROBE_INTERVAL_SECONDS="${VIBE_PROBE_INTERVAL_SECONDS:-120}"
VIBE_PROBE_FAILURES="${VIBE_PROBE_FAILURES:-3}"
# One file per live probe, named by its PID (Issue #4568): see reap_orphaned_probes.
VIBE_PROBES_DIR="${VIBE_STATE_DIR}/probes"

# Echo the running worker container, excluding launch-time side containers.
# When given a name, look only for that worker; propagate listing failures.
running_vibe_container() {
    command -v container >/dev/null 2>&1 || return 1
    bounded 30 container ls 2>/dev/null |
        awk -v watched="${1:-}" '$1 ~ /^vibe-coder-/ && $1 !~ /-(egress|init)$/ &&
            $0 ~ /running/ && (watched == "" || $1 == watched) && !found {
                print $1; found = 1
            }'
}

# Recover a wedged container, signalling its client only while its identity holds.
force_stop_container() {
    local name="$1"
    [[ -z "${name}" ]] && return 0

    # Try the runtime first — it costs a second and works when the control
    # plane is merely slow rather than gone.
    bounded 30 container kill "${name}" >/dev/null 2>&1 || true
    sleep 3
    # Verify, never trust the exit code: `container stop` returned 0 on
    # 2026-08-22 while the container kept running.
    if ! grep -q "${name}.*running" < <(bounded 30 container ls 2>/dev/null); then
        echo "loop.sh: ${name} stopped by the runtime"
        return 0
    fi

    echo "loop.sh: ${name} survived the runtime kill — checking client identity"
    local client client_pattern client_start current_start
    client_pattern="container run .*--name ${name}( |$)"
    client="$(pgrep -f "${client_pattern}" 2>/dev/null | head -1 || true)"
    if [[ "${client}" =~ ^[0-9]+$ ]]; then
        client_start="$(ps -p "${client}" -o lstart= 2>/dev/null | awk '{$1=$1; print}')"
        current_start="$(ps -p "${client}" -o lstart= 2>/dev/null | awk '{$1=$1; print}')"
        if [[ -n "${client_start}" && "${current_start}" == "${client_start}" ]] && \
           grep -Fxq "${client}" < <(pgrep -f "${client_pattern}" 2>/dev/null); then
            kill -TERM "${client}" 2>/dev/null || true
            sleep 5
            current_start="$(ps -p "${client}" -o lstart= 2>/dev/null | awk '{$1=$1; print}')"
            if [[ "${current_start}" == "${client_start}" ]] && \
               grep -Fxq "${client}" < <(pgrep -f "${client_pattern}" 2>/dev/null); then
                kill -KILL "${client}" 2>/dev/null || true
            fi
        fi
    fi

    # Reuse the watchdog's process selector: only runtime executables whose
    # argv identifies this container can be signalled.
    if [[ -z "${DENO_CMD}" || ! -f "${WORKER_MOD}" ]]; then
        echo "loop.sh: cannot reap ${name}: Deno or worker module unavailable" >&2
        return 1
    fi
    if ! bounded 120 "${DENO_CMD}" run \
        --frozen --lock="${SCRIPT_DIR}/worker/deno/deno.lock" \
        --allow-env --allow-read --allow-write --allow-run --allow-sys=hostname \
        "${WORKER_MOD}" container-reap --runtime container --name "${name}" \
        --grace-seconds 0 --reason "control-plane probe failed" </dev/null; then
        echo "loop.sh: container reaper did not clear ${name}" >&2
    fi
    echo "loop.sh: container reaper finished for ${name}"

}

# Whether the supervisor that started a probe is gone, or is no longer the
# process that started it (Issue #4568). `owner_ppid` is the owner's parent as
# it was when the probe started: a PID the kernel has re-issued to something
# else shows a different parent, so it cannot keep the probe alive. Returns 0
# when the probe should stop, and says why.
#
# Usage: probe_owner_gone <owner-pid> <owner-ppid-at-start>
probe_owner_gone() {
    local owner="$1" owner_ppid="$2" owner_now
    if ! kill -0 "${owner}" 2>/dev/null; then
        echo "loop.sh: control-plane probe stopping — supervisor PID ${owner} is gone"
        return 0
    fi
    # An unknown parent at start is no evidence of PID reuse.
    [[ -n "${owner_ppid}" ]] || return 1
    owner_now="$(ps -o ppid= -p "${owner}" 2>/dev/null | tr -d ' ')"
    if [[ "${owner_now}" != "${owner_ppid}" ]]; then
        echo "loop.sh: control-plane probe stopping — supervisor PID ${owner} changed parent"
        return 0
    fi
    return 1
}

# Register a probe so a later supervisor can reap it if this one is SIGKILLed
# (Issue #4568). The file is named by the probe's PID and holds the checkout it
# runs from. Best-effort: bookkeeping never fails a cycle, and says nothing
# when it works.
register_probe() {
    local pid="$1"
    mkdir -p "${VIBE_PROBES_DIR}" 2>/dev/null || return 0
    printf '%s\n' "${SCRIPT_DIR}" >"${VIBE_PROBES_DIR}/${pid}" 2>/dev/null || true
    return 0
}

# Remove a probe's registration once the probe has been stopped (Issue #4568).
unregister_probe() {
    rm -f "${VIBE_PROBES_DIR}/$1" 2>/dev/null || true
    return 0
}

# Probe the control plane until it fails N times in a row, then recover.
#
# Runs in the background beside run.sh, once per cycle, with $1 the supervisor's
# PID. It stops when:
#   - its supervisor is gone, or is no longer the process that started it
#     (Issue #4568) - a SIGKILLed loop.sh must not leave a probe behind;
#   - it has seen a container and that container has since gone away;
#   - it has recovered a container whose control plane was dead (Issue #323).
# Until a container has been seen it keeps waiting, because run.sh may still be
# building the image; the supervisor check is what bounds that wait.
probe_control_plane() {
    command -v container >/dev/null 2>&1 || return 0
    local owner="$1" owner_ppid
    owner_ppid="$(ps -o ppid= -p "${owner}" 2>/dev/null | tr -d ' ')"
    local failures=0 name watched=""
    while true; do
        sleep "${VIBE_PROBE_INTERVAL_SECONDS}"
        probe_owner_gone "${owner}" "${owner_ppid}" && return 0
        if ! name="$(running_vibe_container "${watched}")"; then
            failures=0
            continue
        fi
        if [[ -z "${name}" ]]; then
            failures=0
            if [[ -n "${watched}" ]]; then
                echo "loop.sh: control-plane probe stopping — the container it watched is gone"
                return 0
            fi
            continue
        fi
        watched="${name}"
        if bounded 30 container exec "${name}" true >/dev/null 2>&1; then
            failures=0
            continue
        fi
        failures=$((failures + 1))
        echo "loop.sh: control-plane probe failed for ${name}" \
             "(${failures}/${VIBE_PROBE_FAILURES})"
        if (( failures >= VIBE_PROBE_FAILURES )); then
            echo "loop.sh: ${name} control plane is unresponsive — recovering" \
                 "(Issue #323)"
            force_stop_container "${name}"
            return 0
        fi
    done
}

# Set the cap for the next run from `.config.json` (Issue #6206). Asked every
# cycle, so an edited target takes effect without restarting this supervisor.
# When the worker cannot answer, the last cap stands and the log says so: a
# supervisor that must never exit keeps bounding its runs.
resolve_run_cap() {
    local resolved=""
    if [[ -n "${RUN_CAP_PINNED}" ]]; then
        return 0
    fi
    if [[ -n "${DENO_CMD}" && -f "${WORKER_MOD}" ]]; then
        resolved="$(bounded 120 "${DENO_CMD}" run \
            --frozen --lock="${SCRIPT_DIR}/worker/deno/deno.lock" \
            --allow-env --allow-read \
            "${WORKER_MOD}" run-cap </dev/null)" || resolved=""
        resolved="${resolved##*$'\n'}"
    fi
    if [[ "${resolved}" =~ ^[1-9][0-9]*$ ]]; then
        VIBE_RUN_MAX_SECONDS="${resolved}"
        return 0
    fi
    echo "loop.sh: cannot resolve the run cap from .config.json (deno or" \
        "${WORKER_MOD} missing, or the run-cap command failed) — keeping" \
        "${VIBE_RUN_MAX_SECONDS}s" >&2
}

# Run "$@" under the supervisor deadline, echoing its exit status.
run_under_deadline() {
    if [[ "${VIBE_RUN_MAX_SECONDS}" == "0" ]] || \
       [[ -z "${TIMEOUT_CMD}" ]]; then
        "$@"
        return $?
    fi
    "${TIMEOUT_CMD}" --kill-after="${VIBE_RUN_KILL_GRACE_SECONDS}" \
        "${VIBE_RUN_MAX_SECONDS}" "$@"
}

# Issue #6566: on a `github_app_required` host nothing may use the host's own
# GitHub login or SSH key. No worker command answers this key here, so it is a
# strict text match of the resolved config file(s): CONFIG_FILE, its alias
# CONFIG_PATH, else .config.json (worker/deno/lib/host_config_path.ts). A file
# that exists but cannot be read counts as managed (fail closed).
is_managed_host() {
    local canonical="${CONFIG_FILE:-}" alias="${CONFIG_PATH:-}" file content
    for file in "${canonical:-${alias:-.config.json}}" "${alias}"; do
        [[ -n "${file}" && -e "${file}" ]] || continue
        content="$(cat "${file}" 2>/dev/null)" || return 0
        content="$(printf '%s' "${content}" | tr -d ' \t\r\n')"
        [[ "${content}" == *'"github_app_required":true'* ]] && return 0
    done
    return 1
}

# True when git would send a stored login that anonymous_pull cannot clear: a
# netrc entry for github.com (or a default one, or a netrc that cannot be
# read), userinfo in the remote URL (insteadOf rules applied; no network), or an
# http extraheader. Prints nothing. The netrc rule's twin is refuseNetrcLogin
# in worker/deno/lib/service_account_env.ts.
stored_git_login() {
    local file content url
    local netrc_login='(^| )(default|machine ([^ ]*[.])?github[.]com)( |$)'
    local url_login='^[Hh][Tt][Tt][Pp][Ss]?://[^/]*@'
    for file in "${HOME}/.netrc" "${HOME}/_netrc"; do
        [[ -e "${file}" ]] || continue
        content="$(cat "${file}" 2>/dev/null)" || return 0
        content="$(printf '%s' "${content}" | tr 'A-Z\t\r\n' 'a-z   ' | tr -s ' ')"
        [[ "${content}" =~ ${netrc_login} ]] && return 0
    done
    url="$(git ls-remote --get-url 2>/dev/null)"
    [[ "${url}" =~ ${url_login} ]] && return 0
    git config --get-regexp '^http\..*extraheader$' 2>/dev/null |
        grep ' .' >/dev/null
}

# Pull this (public) checkout with no ambient credential: no credential helper,
# extra header, askpass, token or SSH; GitHub SSH remotes go over HTTPS. A
# subshell, so none of it reaches the next cycle.
anonymous_pull() (
    unset GH_TOKEN GITHUB_TOKEN
    export GIT_SSH_COMMAND=false GIT_TERMINAL_PROMPT=0 GIT_ASKPASS='' SSH_ASKPASS=''
    git -c credential.helper= \
        -c credential.https://github.com.helper= \
        -c http.extraheader= \
        -c http.https://github.com/.extraheader= \
        -c url.https://github.com/.insteadOf=git@github.com: \
        -c url.https://github.com/.insteadOf=ssh://git@github.com/ \
        pull
)

# Issue #4568: a probe orphaned by an earlier supervisor (SIGKILLed mid-cycle) is
# reaped before this supervisor starts any probe of its own.
reap_orphaned_probes

while true; do
    run_status=0
    resolve_run_cap
    # Issue #323: probe the container's control plane while the run is up. The
    # probe exits on its own once it recovers a dead container, or once the
    # container it watched goes away; otherwise it is stopped below when the run
    # ends (Issue #4568).
    probe_control_plane "$$" &
    probe_pid=$!
    register_probe "${probe_pid}"
    # Anchor the cap for the worker (Issue #421): epoch-seconds captured here,
    # immediately before `timeout` starts counting, so the ceiling the worker
    # computes and the deadline the supervisor enforces describe the same run.
    VIBE_RUN_STARTED_EPOCH="$(date +%s)"
    export VIBE_RUN_STARTED_EPOCH
    # Issue #633: capture this cycle's console output so a failed launch has
    # evidence to report. The worker's own $HOME/logs/worker-*.log is written
    # by the worker, so a run that dies early leaves only its header line
    # there — the launcher's console output is the ONLY record of what the
    # entrypoint and the runtime said, and it is where the failure appears.
    # tee keeps it on stdout too, so the operator watching the terminal sees
    # exactly what they saw before.
    prune_launch_logs
    LAUNCH_LOG="${LOOP_LOG_DIR}/launch-${VIBE_RUN_STARTED_EPOCH}.log"
    if ! : >"${LAUNCH_LOG}" 2>/dev/null; then
        # Never fail a cycle over its own diagnostics.
        echo "loop.sh: cannot write ${LAUNCH_LOG} — this cycle's launch log" \
            "will not be captured" >&2
        LAUNCH_LOG=""
    fi
    if [[ -n "${LAUNCH_LOG}" ]]; then
        # No `|| true` here: running `true` on failure REPLACES PIPESTATUS
        # with its own (0), losing the launcher's exit status entirely — the
        # supervisor would then treat every crash as a clean run. This script
        # deliberately does not `set -e` (see the header), so the bare
        # pipeline is safe as written.
        run_under_deadline ./run.sh 2>&1 | tee -a "${LAUNCH_LOG}"
        run_status="${PIPESTATUS[0]}"
    else
        run_under_deadline ./run.sh || run_status=$?
    fi
    kill "${probe_pid}" 2>/dev/null || true
    wait "${probe_pid}" 2>/dev/null || true
    unregister_probe "${probe_pid}"
    if [[ "${run_status}" -eq "${RUN_DEADLINE_EXIT}" ]] || \
       [[ "${run_status}" -eq "${RUN_KILLED_EXIT}" ]]; then
        # Issue #322: the run outlived its wall-clock cap. Say so distinctly —
        # a cycle ended by its supervisor must be as visible in the log as one
        # that failed on its own, or an unattended host looks merely slow.
        echo "loop.sh: ./run.sh exceeded VIBE_RUN_MAX_SECONDS=${VIBE_RUN_MAX_SECONDS}s" \
             "(status ${run_status}) — terminated by the supervisor; reaping and retrying"
        reap_orphaned_containers
    elif [[ "${run_status}" -eq "${QUOTA_PAUSE_EXIT}" ]]; then
        echo "loop.sh: ./run.sh paused — this host is out of quota (status ${run_status});" \
             "re-probing on the quota cadence, not backing off (Issue #342)"
    elif [[ "${run_status}" -eq "${ANOTHER_WORKER_RUNNING_EXIT}" ]]; then
        echo "loop.sh: ./run.sh did not launch — another worker is already running on this" \
             "host (status ${run_status}); one worker per host, so this is not a failure" \
             "(Issues #26, #1056)"
    elif [[ "${run_status}" -eq "${ROOT_FS_FAULT_EXIT}" ]]; then
        echo "loop.sh: ./run.sh ended — its container's root filesystem went read-only" \
             "(status ${run_status}); relaunching into a fresh container at the base" \
             "cadence, recorded as a host fault (Issue #3179)"
    elif [[ "${run_status}" -ne 0 ]]; then
        echo "loop.sh: ./run.sh exited with status ${run_status} — backing off and retrying"
    fi

    sleep_seconds="$(next_sleep_seconds "${run_status}")"
    echo "Sleeping ${sleep_seconds}s..."
    sleep_full "${sleep_seconds}"

    if is_managed_host && stored_git_login; then
        echo "loop.sh: anonymous git pull skipped: a stored git login (~/.netrc," \
            "the remote URL or an http extraheader) would be sent" \
            "(github_app_required) — continuing"
    elif is_managed_host; then
        anonymous_pull || echo "loop.sh: anonymous git pull (github_app_required:" \
            "no host credential is used) exited with status $? — continuing"
    elif git pull; then
        :
    else
        echo "loop.sh: git pull exited with status $? — continuing"
    fi
done
