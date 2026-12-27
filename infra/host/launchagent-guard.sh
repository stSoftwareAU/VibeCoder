#!/bin/bash
#
# launchagent-guard.sh <state-dir> - bring the macOS worker back when launchd
# is not running it, or is running a launcher that has stopped moving.
#
# cron runs this every five minutes, so it does not depend on the LaunchAgent
# it repairs. Everything the worker does to heal itself starts from run.sh; on
# GRQ-3 two outages stopped run.sh from starting at all:
#
#   * after a macOS upgrade launchd no longer held the agent, for ten hours;
#   * an image build never returned, so launchd saw a running job and started
#     nothing else, for 22 hours.
#
# `setup.sh` installs the cron entry and the state directory with the agent, and
# `launchagent --uninstall` removes both (worker/deno/setup/launchagent_guard.ts):
#
#   agent.plist       the plist to restore, owner-only (it can hold tokens)
#   launch-agent-dir  where that plist belongs
#   log-dir           the host log directory
#
# To pause the worker without uninstalling it, disable the agent with
# `launchctl disable`: a disabled agent is left alone.
#
# Runs under macOS's bash 3.2 and cron's bare PATH.

set -uo pipefail
umask 077

LABEL="com.vibe.auto-issue-worker"
# Every phase of a healthy launch writes to a log far more often than this: the
# image build is bounded at an hour, and a rate-limit wait logs each minute.
SILENT_MINUTES=120
# A silent launcher is restarted on the second look, not the first: a Mac that
# has just woken has old logs and a healthy worker about to write to them.
CONFIRM_MIN_SECONDS=240
CONFIRM_MAX_SECONDS=1200
LOCK_STALE_MINUTES=30

STATE_DIR="${1:-}"
if [[ -z "${STATE_DIR}" ]]; then
  echo "Usage: launchagent-guard.sh <state-dir>" >&2
  exit 2
fi

SAVED_PLIST="${STATE_DIR}/agent.plist"
# No saved plist means the agent was uninstalled: nothing to guard.
[[ -f "${SAVED_PLIST}" ]] || exit 0

if ! AGENT_DIR="$(cat "${STATE_DIR}/launch-agent-dir")" ||
  ! LOG_DIR="$(cat "${STATE_DIR}/log-dir")" ||
  [[ -z "${AGENT_DIR}" || -z "${LOG_DIR}" ]]; then
  echo "launchagent-guard: ${STATE_DIR} is incomplete - re-run ./setup.sh" >&2
  exit 1
fi

log() {
  mkdir -p "${LOG_DIR}" 2>/dev/null || true
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" \
    >>"${LOG_DIR}/launchagent-guard.log"
}

LOCK_DIR="${STATE_DIR}/lock"
if [[ -n "$(find "${LOCK_DIR}" -maxdepth 0 -mmin "+${LOCK_STALE_MINUTES}" 2>/dev/null)" ]]; then
  rmdir "${LOCK_DIR}" 2>/dev/null || true
fi
mkdir "${LOCK_DIR}" 2>/dev/null || exit 0
trap 'rmdir "${LOCK_DIR}" 2>/dev/null || true' EXIT

DOMAIN="gui/$(id -u)"
SERVICE="${DOMAIN}/${LABEL}"
PLIST="${AGENT_DIR}/${LABEL}.plist"
SILENT_FILE="${STATE_DIR}/silent-since"

# The agent lives in the logged-in session. With nobody logged in there is
# nowhere to load it, and the next tick after login does the work.
launchctl print "${DOMAIN}" >/dev/null 2>&1 || exit 0

# A deliberate `launchctl disable` is the operator's pause.
if launchctl print-disabled "${DOMAIN}" 2>/dev/null |
  grep -F "\"${LABEL}\"" | grep -qE '=> (disabled|true)'; then
  exit 0
fi

if [[ ! -f "${PLIST}" ]]; then
  if mkdir -p "${AGENT_DIR}" &&
    cp "${SAVED_PLIST}" "${PLIST}.guard.$$" &&
    mv "${PLIST}.guard.$$" "${PLIST}"; then
    log "the LaunchAgent plist was missing - restored ${PLIST}"
  else
    rm -f "${PLIST}.guard.$$"
    log "ERROR: the LaunchAgent plist is missing and could not be restored to ${PLIST}"
    exit 1
  fi
fi

if ! service="$(launchctl print "${SERVICE}" 2>/dev/null)"; then
  if detail="$(launchctl bootstrap "${DOMAIN}" "${PLIST}" 2>&1)"; then
    log "launchd did not hold the LaunchAgent - loaded it again"
    rm -f "${SILENT_FILE}"
    exit 0
  fi
  log "ERROR: launchd does not hold the LaunchAgent and would not load it: ${detail:-no reason given}"
  exit 1
fi

pid="$(printf '%s\n' "${service}" | sed -n 's/^[[:space:]]*pid = \([0-9][0-9]*\)$/\1/p' | head -n 1)"
recent="$(find -L "${LOG_DIR}/worker.log" "${LOG_DIR}/run_core.log" \
  "${LOG_DIR}/launchagent-stderr.log" "${LOG_DIR}/launchagent-stdout.log" \
  -maxdepth 0 -mmin "-${SILENT_MINUTES}" 2>/dev/null)"
if [[ -z "${pid}" || -n "${recent}" ]]; then
  # Between launches, or running and writing.
  rm -f "${SILENT_FILE}"
  exit 0
fi

now="$(date +%s)"
seen_pid="" seen_at=""
[[ -f "${SILENT_FILE}" ]] && read -r seen_pid seen_at <"${SILENT_FILE}"
waited=-1
if [[ "${seen_pid}" == "${pid}" && "${seen_at}" =~ ^[0-9]+$ ]]; then
  waited=$((now - seen_at))
fi
if ((waited < 0 || waited > CONFIRM_MAX_SECONDS)); then
  printf '%s %s\n' "${pid}" "${now}" >"${SILENT_FILE}"
  log "launcher ${pid} has written no log for ${SILENT_MINUTES} minutes - restarting it if the next check finds the same"
  exit 0
fi
((waited >= CONFIRM_MIN_SECONDS)) || exit 0

# launchd stops the launcher but can leave its children running, and a hung build
# is a child. The launcher leads its own process group, so what is left of that
# group afterwards is its own.
own_group=false
[[ "$(ps -o pgid= -p "${pid}" 2>/dev/null | tr -d ' ')" == "${pid}" ]] && own_group=true

# A container left behind is reaped by the next launch.
if detail="$(launchctl kickstart -k "${SERVICE}" 2>&1)"; then
  if [[ "${own_group}" == true ]] && ! kill -0 "${pid}" 2>/dev/null; then
    kill -KILL -- "-${pid}" 2>/dev/null || true
  fi
  log "launcher ${pid} was stuck: no log for over ${SILENT_MINUTES} minutes - restarted it"
  rm -f "${SILENT_FILE}"
  exit 0
fi
log "ERROR: launcher ${pid} is stuck and launchd would not restart it: ${detail:-no reason given}"
exit 1
