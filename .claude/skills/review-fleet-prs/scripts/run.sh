#!/usr/bin/env bash
# Runs the review-fleet-prs skill unattended, for ever, on an always-on host.
#
# Every 5 minutes it runs one gate pass (a GitHub search, no model). Each
# ready PR gets its own headless Claude round, in the Vibe Coder's worker
# container, with up to `pr_reviewer_parallel` (.config.json, default 3)
# rounds running at once, so a quick review posts without waiting for a slow
# one (Issue #4395). A slot that frees is filled at the next 30-second tick
# rather than after the full interval (Issue #4396). Learning from recurring
# findings runs in its own round, at most hourly and only after new
# send-backs (Issue #4397). An idle night still costs no tokens. With
# `pr_reviewer_app` in .config.json is required; reviews and escalation use
# that App's identity and quota (see app_token.ts).
#
# Several hosts may run this at once (Issue #4398): each ready PR is claimed on
# GitHub before its round starts, and the claim is released when the round is
# over, so only one host reviews a PR at a time. runner.lock still guards one
# runner per machine; the claim guards one reviewer per PR across hosts.
#
#   run.sh [owner/name]           # loop for ever (all repos, or one)
#   run.sh --once [owner/name]    # one pass: gate, its rounds, then learning
#                                 # if due; waits for them all
#   run.sh --install [owner/name] # run at login, restart on exit
#                                 # (launchd on macOS, systemd on Linux)
#   run.sh --heal <state dir>     # restart the installed service if its
#                                 # passes keep failing (the worker's launcher
#                                 # runs this before every launch)
#
# Logs sit beside the Vibe Coder's own, in <log_dir>/review-fleet-prs/
# (~/logs/review-fleet-prs with the fleet's config): runner.log, and each
# round's files in rounds/<timestamp>/.
set -uo pipefail

# Service managers start us with a bare PATH. Appended, so a caller's PATH
# still wins.
export PATH="$PATH:$HOME/.deno/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"

SCRIPTS_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
CHECKOUT=$(cd "$SCRIPTS_DIR/../../../.." && pwd)
# The env overrides exist only so the tests need not wait minutes.
INTERVAL=${REVIEW_FLEET_PRS_INTERVAL:-300}
# How often the loop wakes to collect finished rounds and fill a freed slot.
TICK=${REVIEW_FLEET_PRS_TICK:-30}
LEARN_INTERVAL=${REVIEW_FLEET_PRS_LEARN_INTERVAL:-3600}
# The file whose change on disk makes the loop restart (see code_stamp).
# Overridable only so the tests need not rewrite this script.
SELF=${REVIEW_FLEET_PRS_SELF:-$SCRIPTS_DIR/run.sh}
CONFIG=${REVIEW_FLEET_PRS_CONFIG:-$CHECKOUT/.config.json}
DEFAULT_PARALLEL=3
# The reviewer model and effort: `review_model` and `review_effort` in
# .config.json (keep in sync with DEFAULT_CLAUDE_REVIEW_MODEL).
DEFAULT_REVIEW_MODEL=claude-opus-5-6
DEFAULT_REVIEW_EFFORT=high
# A hung round must not wedge the loop, nor outlive its token. Overridable
# only so the tests can time a round out without waiting 50 minutes.
ROUND_TIMEOUT=${REVIEW_FLEET_PRS_ROUND_TIMEOUT:-3000}
# The longest lease claim.ts accepts (its MAX_CLAIM_SECONDS), so a longer round
# timeout still claims: the lease is the smaller of the two (Issue #4398).
MAX_CLAIM_TTL=7200
# The round's exit statuses asking for a relaunch on another Claude
# subscription in the host pool, for the requested model and for the
# step-down model: REVIEW_ROUND_RELAUNCH_EXIT and
# REVIEW_ROUND_STEP_DOWN_RELAUNCH_EXIT in worker/deno/lib/review_round.ts
# (Issue #5973).
REVIEW_ROUND_RELAUNCH_EXIT=79
REVIEW_ROUND_STEP_DOWN_RELAUNCH_EXIT=80
# The most relaunches one round makes; the last is run with --relaunched so
# it takes the fallback chain rather than asking again (Issue #5973).
MAX_ROUND_RELAUNCHES=8
LABEL="au.com.stsoftware.review-fleet-prs"
# The shell commands a headless round may run, and the git subcommands that
# only read (owner, 2026-10-29): without them about two commands a round were
# refused (ls, mkdir, pipes into base64/head, git log), each costing the
# reviewer a turn. The checkout is mounted read-only in any case. This is the
# one list: round_bash_rules builds the round's --allowedTools Bash rules from
# it and round_shell_paragraph the sentence the round and its reviewers are
# told, so the two cannot drift apart (#4501 review).
ROUND_SHELL_COMMANDS=(gh jq cat "deno run" ls mkdir cd base64 head tail wc sort
  uniq cut tr grep diff which)
ROUND_GIT_READ_SUBCOMMANDS=(log show diff grep blame cat-file rev-parse ls-files)
# The only .config.json keys post.ts's test-change policy reads (Issue #5174).
# TEST_POLICY_CONFIG_KEYS lists the same; a runner test fails when the snapshot drops one or carries another key.
TEST_POLICY_KEYS='["exclusion_team","github_user","fleet_pr_authors","service_accounts",
  "pr_reviewer_test_hold_repos","pr_reviewer_auto_release"]'

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "$LOG"; }

# A JSON array of the round's Bash(...) --allowedTools rules, one per entry
# in ROUND_SHELL_COMMANDS and ROUND_GIT_READ_SUBCOMMANDS.
round_bash_rules() {
  local cmd
  {
    for cmd in "${ROUND_SHELL_COMMANDS[@]}"; do printf 'Bash(%s:*)\n' "$cmd"; done
    for cmd in "${ROUND_GIT_READ_SUBCOMMANDS[@]}"; do
      printf 'Bash(git %s:*)\n' "$cmd"
    done
  } | jq -Rsc 'split("\n") | map(select(length > 0))'
}

# "a, b, c": the words of its arguments joined for a sentence.
round_join() {
  local out="" word
  for word in "$@"; do out="${out:+$out, }$word"; done
  printf '%s' "$out"
}

# The allowed-commands paragraph for a round's prompt, built from the same
# lists as round_bash_rules. The round passes it on to every reviewer it
# launches: they run under the round's --allowedTools, so they are refused
# exactly what the round is (#4501 review).
round_shell_paragraph() {
  cat <<PARAGRAPH
Shell commands you may run: $(round_join "${ROUND_SHELL_COMMANDS[@]}"), and
the read-only git subcommands ($(round_join "${ROUND_GIT_READ_SUBCOMMANDS[@]}")),
run from the working directory without \`git -C\`. Any other command is
refused, and a pipeline runs only when every command in it is on that list.
WebFetch is refused too. Prefer \`gh api --jq\` and the Read tool. Write
scratch files only under /tmp or the round's own directory. Every
fleet-pr-reviewer agent you launch runs under these same rules: add this
paragraph, verbatim, after the REVIEW_CONTEXT blockquote in its brief.
PARAGRAPH
}
# A step's stderr goes to the log and the terminal, so its reason is seen.
errors() { tee -a "$LOG" >&2; }
# The last non-blank line of a captured stderr file: a one-line failure gist,
# without terminal colours. When that is a stack frame, the uncaught error it
# belongs to says what went wrong, so it is used instead (Issue #6537).
last_error_line() {
  LC_ALL=C sed $'s/\x1b\\[[0-9;]*m//g' "$1" 2>/dev/null | LC_ALL=C awk '
    /^error: Uncaught / { uncaught = $0 }
    /[^[:space:]]/ { last = $0 }
    END {
      if (uncaught != "" && last ~ /^ +at /) {
        sub(/^error: Uncaught (\(in promise\) )?/, "", uncaught)
        last = uncaught
      }
      if (last != "") print last
    }'
}
# This host's name in its claims: short, and only characters a claim may
# carry (Issue #4398).
host_name() {
  local h
  h=$(hostname -s 2>/dev/null || hostname)
  printf '%s\n' "$h" | tr -c 'A-Za-z0-9._\n' '-'
}

# Running for ever means the log and round files must not grow for ever.
housekeep() {
  find "$STATE_DIR/rounds" -mindepth 1 -maxdepth 1 -mtime +30 \
    -exec rm -rf {} + 2>/dev/null
  if [[ -f "$LOG" && $(wc -c <"$LOG") -gt 10000000 ]]; then
    mv "$LOG" "$LOG.1"
  fi
  # The service manager holds service.out open, so a rename would leave it
  # writing to the old file: empty it in place instead. Everything in it is
  # also in runner.log.
  if [[ -f "$SERVICE_OUT" && $(wc -c <"$SERVICE_OUT") -gt 10000000 ]]; then
    : >"$SERVICE_OUT"
  fi
}

install_service() {
  local args=("$SCRIPTS_DIR/run.sh" "$@")
  mkdir -p "$STATE_DIR"
  case "$(uname -s)" in
  Darwin)
    local plist="$HOME/Library/LaunchAgents/$LABEL.plist"
    mkdir -p "$(dirname "$plist")"
    {
      echo '<?xml version="1.0" encoding="UTF-8"?>'
      echo '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
      echo '<plist version="1.0"><dict>'
      echo "  <key>Label</key><string>$LABEL</string>"
      echo '  <key>ProgramArguments</key><array><string>/bin/bash</string>'
      for a in "${args[@]}"; do echo "    <string>$a</string>"; done
      echo '  </array>'
      echo '  <key>RunAtLoad</key><true/>'
      echo '  <key>KeepAlive</key><true/>'
      echo '  <key>ThrottleInterval</key><integer>60</integer>'
      echo "  <key>StandardOutPath</key><string>$SERVICE_OUT</string>"
      echo "  <key>StandardErrorPath</key><string>$SERVICE_OUT</string>"
      echo '</dict></plist>'
    } >"$plist"
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$plist" || return 1
    echo "Installed $plist"
    echo "Stop: launchctl bootout gui/$(id -u)/$LABEL"
    ;;
  Linux)
    local unit="$HOME/.config/systemd/user/review-fleet-prs.service"
    mkdir -p "$(dirname "$unit")"
    cat >"$unit" <<EOF
[Unit]
Description=Review fleet PRs (VibeCoder review-fleet-prs skill)
After=network-online.target

[Service]
ExecStart=/bin/bash ${args[*]}
Restart=always
RestartSec=60

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload &&
      systemctl --user enable --now review-fleet-prs.service || return 1
    # Without linger the service stops when the user logs out.
    loginctl enable-linger "$USER" 2>/dev/null ||
      echo "Run 'sudo loginctl enable-linger $USER' so it survives logout."
    echo "Installed $unit"
    echo "Stop: systemctl --user disable --now review-fleet-prs.service"
    ;;
  *)
    echo "--install supports macOS and Linux only" >&2
    return 1
    ;;
  esac
  echo "Log:  tail -f $LOG"
}

# The container a round runs in (Issue #3293): the worker's own launch plan
# (mod.ts container-launch-plan, the module run.sh at the checkout root
# executes), so the round gets the worker image, its credential mounts and the
# entrypoint's staging. The round container holds only the one Claude token
# the host plan selected from the pool (Issue #5973; the plan probes budgets,
# so it is granted --allow-net=api.anthropic.com only). $3, when set, is the
# comma-separated labels a relaunch excludes; the label staged is left in
# ROUND_CLAUDE_LABEL. Two changes to the worker's run:
# its named volumes are left out, because the worker's container may hold
# them and a round needs none of its durable state; and the reviewer App token
# is passed by name alone (`--env GH_TOKEN`), so its value is never on a
# command line, in a trace or on disk. The round also gets its own Codex home,
# $STATE_DIR/codex (VIBE_REVIEW_CODEX_HOME), on the log directory's mount,
# since the worker's agent-state volume is left out. The plan is written to the
# round's directory $2, where the round's egress helper reads it
# (round_egress).
# Sets RUNTIME, ROUND_ARGS (everything up to and including the image), C_BASE
# (the checkout inside the container), C_STATE_DIR (this state directory
# inside it) and ROUND_EGRESS. Returns non-zero, with LAST_ERROR set, when the
# plan or the image is not usable.
round_container() {
  local name=$1 planfile labelfile token key value arg enforced="" proxy=""
  local exists_args=() ensure_dirs=() run_args=() exclude=()
  planfile="$2/plan"
  labelfile="$2/claude-label"
  RUNTIME="" ROUND_VOLUMES=() ROUND_EGRESS="" ROUND_CLAUDE_LABEL=""
  [[ -n ${3:-} ]] && exclude=(--exclude-pool-labels "$3")
  rm -f "$labelfile"
  if ! (cd "$CHECKOUT" && deno run --frozen --lock=worker/deno/deno.lock \
    --allow-env --allow-read --allow-run \
    --allow-sys=hostname,systemMemoryInfo \
    --allow-write="$planfile,$planfile.Containerfile,$labelfile,$HOME/.vibe-coder/run-config,$HOME/.vibe-coder/run-credentials" \
    --allow-net=api.anthropic.com \
    worker/deno/mod.ts container-launch-plan --review-round --base-dir "$CHECKOUT" \
    --container-name "$name" --out "$planfile" --pool-label-out "$labelfile" \
    ${exclude[@]+"${exclude[@]}"} </dev/null >"$errfile" \
    2>&1); then
    errors <"$errfile"
    LAST_ERROR="worker container plan failed: $(last_error_line "$errfile")"
    return 1
  fi
  while IFS= read -r -d '' token; do
    key="${token%%=*}"
    value="${token#*=}"
    case "$key" in
    runtime) RUNTIME=$value ;;
    exists) exists_args+=("$value") ;;
    ensure) ensure_dirs+=("$value") ;;
    volume | volume-resettable) ROUND_VOLUMES+=("$value") ;;
    run) run_args+=("$value") ;;
    egress-enforced) enforced=$value ;;
    proxy-name) proxy=$value ;;
    esac
  done <"$planfile"
  # Read before any container of this round starts. Only a pool label is
  # kept; anything else leaves the round without one (Issue #5973).
  ROUND_CLAUDE_LABEL=$(head -c 64 "$labelfile" 2>/dev/null || true)
  [[ $ROUND_CLAUDE_LABEL =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || ROUND_CLAUDE_LABEL=""
  if [[ -z $RUNTIME || ${#run_args[@]} -eq 0 || ${#exists_args[@]} -eq 0 ]]; then
    LAST_ERROR="worker container plan is incomplete"
    return 1
  fi
  # The plan's run joins a network only its egress proxy reaches (Issue
  # #4409), so a round never starts on the runtime's open network. On Apple's
  # runtime the worker's own helper builds both per round; the sidecar that
  # docker and podman need is the root run.sh's, and a round is refused rather
  # than started without it.
  if [[ $enforced == true ]]; then
    LAST_ERROR="the plan needs the $RUNTIME egress sidecar, which review rounds do not start yet"
    return 1
  fi
  [[ -n $proxy ]] && ROUND_EGRESS=apple
  if ! command -v "$RUNTIME" >/dev/null; then
    LAST_ERROR="cannot run $RUNTIME: the container runtime is not on PATH"
    return 1
  fi
  if ! "$RUNTIME" "${exists_args[@]}" >/dev/null 2>&1; then
    LAST_ERROR="the review image is missing after preparation"
    return 1
  fi
  for arg in ${ensure_dirs[@]+"${ensure_dirs[@]}"}; do mkdir -p "$arg"; done
  # The round's own Codex home (Issue #5127), on the log directory's mount so
  # the round reaches it and it outlives the round. Its login is the
  # operator's own; nothing here writes one.
  # Its agents' private state sits beside it (Issue #5973), made here so that
  # every other container's agents find both there to hide.
  if ! { mkdir -p "$STATE_DIR/codex" "$STATE_DIR/codex-agent-state" &&
    chmod 700 "$STATE_DIR/codex" "$STATE_DIR/codex-agent-state"; }; then
    LAST_ERROR="cannot create the round's Codex home $STATE_DIR/codex"
    return 1
  fi
  round_args "${run_args[@]}"
}

# The round's container arguments from a plan's run arguments ($@): sets
# ROUND_ARGS, C_BASE and C_STATE_DIR, leaving out ROUND_VOLUMES and adding
# the round's Codex home (also for an egress helper's run). Returns
# non-zero, with LAST_ERROR set, when the state directory is not mounted.
round_args() {
  local run_args=("$@") i arg src value
  ROUND_ARGS=() C_BASE="" C_STATE_DIR=""
  # The plan's last argument is the image; the round's own go after it.
  for ((i = 0; i < ${#run_args[@]} - 1; i++)); do
    arg=${run_args[i]}
    if [[ $arg == --volume ]]; then
      src=${run_args[i + 1]%%:*}
      if [[ " ${ROUND_VOLUMES[*]} " == *" $src "* ]]; then
        i=$((i + 1))
        continue
      fi
      # The log directory's mount carries this state directory.
      if [[ $src == "$(dirname "$STATE_DIR")" ]]; then
        value=${run_args[i + 1]#*:}
        C_STATE_DIR="${value%%:*}/$(basename "$STATE_DIR")"
      fi
    fi
    [[ $i -gt 0 && ${run_args[i - 1]} == --workdir ]] && C_BASE=$arg
    ROUND_ARGS+=("$arg")
  done
  if [[ -z $C_STATE_DIR || -z $C_BASE ]]; then
    LAST_ERROR="the worker container does not mount $STATE_DIR"
    return 1
  fi
  # The round's own Codex home, a path and not a secret (Issue #5127).
  ROUND_ARGS+=(--env "VIBE_REVIEW_CODEX_HOME=$C_STATE_DIR/codex")
  # Tested by name, not value: `bash -x` would print the value.
  [[ -n ${GH_TOKEN+set} ]] && ROUND_ARGS+=(--env GH_TOKEN)
  ROUND_ARGS+=("${run_args[${#run_args[@]} - 1]}")
  return 0
}

# Starts the round's egress network and proxy, when its plan has one (Apple's
# runtime): the worker's helper, as the root run.sh runs it, owned by this
# round's job ($1), so it removes both once the job is gone. Rebuilds
# ROUND_ARGS from the run it hands back, and sets EGRESS_PID. Returns
# non-zero, with LAST_ERROR set, when the helper gives no run.
round_egress() {
  local owner=$1 dir=$2 ready="$2/plan.apple-ready" token args=() _
  EGRESS_PID=""
  [[ $ROUND_EGRESS == apple ]] || return 0
  (cd "$CHECKOUT" && exec deno run --frozen --lock=worker/deno/deno.lock \
    --allow-env --allow-read --allow-write --allow-run --allow-net --allow-sys \
    worker/deno/apple_egress_launch_main.ts \
    "$dir/plan" "$ready" "$dir" "$owner") </dev/null >>"$dir/egress.log" 2>&1 &
  EGRESS_PID=$!
  for _ in $(seq 1500); do
    [[ -f $ready ]] && break
    kill -0 "$EGRESS_PID" 2>/dev/null || break
    sleep 0.2
  done
  if [[ ! -f $ready ]]; then
    LAST_ERROR="egress setup failed: $(last_error_line "$dir/egress.log")"
    stop_egress
    return 1
  fi
  while IFS= read -r -d '' token; do args+=("$token"); done <"$ready"
  round_args "${args[@]}"
}

# Stops the round's egress helper, which removes its proxy and network.
stop_egress() {
  [[ -n ${EGRESS_PID:-} ]] || return 0
  kill -TERM "$EGRESS_PID" 2>/dev/null
  wait "$EGRESS_PID" 2>/dev/null
  EGRESS_PID=""
}

# One headless Claude round in the worker container, logged to $1.
#
# `exec ... or die`: a bare exec that cannot start the runtime (not on PATH)
# falls through and perl exits 0, which would read as a completed round. The
# alarm is the round's only limit; it kills the runtime's client, so the
# container itself is then killed by name.
run_round() {
  local log=$1 tag=$2 phase=${3:-} tried=${4:-} final=${5:-}
  local rc claude_args model effort extra=()
  # The round's model and effort come from `review_model` and `review_effort`
  # in .config.json (review_model_setting, review_effort_setting). They reach
  # the round's argv, so each is checked against an allow-list first.
  model=$(review_model_setting)
  effort=$(review_effort_setting)
  # stream-json: the round's own result carries its per-model usage, which
  # price_round turns into each review's cost; the driver keeps the full
  # stream in the round's directory and logs only its readable lines.
  # The read-only shell tools come from ROUND_SHELL_COMMANDS and
  # ROUND_GIT_READ_SUBCOMMANDS, the same lists the prompt names.
  # Claude Code refuses an allowed command whose paths lie outside the
  # session's directories, and any file write (mkdir, `> file`) outside
  # acceptEdits. So the round also gets /tmp, the container's throwaway
  # scratch, and its own round directory, and accepts writes in them; the rest
  # of the state directory stays out of reach, and /workspace is read-only.
  claude_args=$(jq -nc --arg edit "Edit(/$C_DIR/**)" --arg dir "$C_DIR" \
    --arg model "$model" --arg effort "$effort" \
    --argjson bash "$(round_bash_rules)" '["--model", $model,
    "--effort", $effort, "--output-format", "stream-json",
    "--verbose", "--add-dir", "/tmp", "--add-dir", $dir,
    "--permission-mode", "acceptEdits", "--allowedTools", "Agent",
    "Read", "Grep", "Glob", $edit] + $bash')
  # A relaunch says where the round resumes and which subscriptions earlier
  # containers tried for that model; the last one never asks again and takes
  # its fallback chain instead (Issue #5973).
  [[ $phase == step-down ]] && extra+=(--start-phase step-down)
  [[ -n $tried ]] && extra+=(--tried-labels "$tried")
  [[ -n $final ]] && extra+=(--relaunched)
  perl -e 'alarm shift; exec @ARGV or die "cannot run $ARGV[0]: $!\n"' \
    "$ROUND_TIMEOUT" "$RUNTIME" "${ROUND_ARGS[@]}" review-round \
    --prompt-file "$C_DIR/prompt.md" --claude-args "$claude_args" \
    ${extra[@]+"${extra[@]}"} 2>&1 | tee -a "$log" |
    TAG=$tag perl -ne '$|=1; print "[$ENV{TAG}] $_"' | tee -a "$LOG"
  # The round's own status, not tee's: a killed or failed round is a failed
  # pass, so escalate_result counts it rather than seeing an ok. Rounds run
  # side by side, so each line in runner.log is tagged with its PR.
  rc=${PIPESTATUS[0]}
  [[ $rc -eq 142 ]] && "$RUNTIME" kill "$ROUND_NAME" >/dev/null 2>&1
  return "$rc"
}

# Adds each review the round posted its share of the round's estimated cost
# (review_cost.ts), now the round's own result says what it used. Runs after
# every round, as the reviewer App that posted the reviews; a review it
# cannot price or update keeps "cost unknown", and never fails the pass.
price_round() {
  local dir=$1 out
  out=$(cd "$SCRIPTS_DIR" && deno run --allow-run=gh --allow-read --allow-write \
    review_cost.ts --round-dir="$dir" 2>"$dir/price-error")
  [[ -s "$dir/price-error" ]] && errors <"$dir/price-error"
  [[ -n "$out" ]] && log "round cost: $out"
  return 0
}

# Gives a PR's claim back, so another host may review it (Issue #4398). Best
# effort: a failure is logged and changes nothing else. Bounded by an alarm,
# since stop_rounds calls it from the EXIT trap. Skipped without a host name.
release_claim() {
  local repo=$1 number=$2 err rc reason
  [[ -n ${HOST_NAME:-} ]] || return 0
  err=$(cd "$SCRIPTS_DIR" && perl -e 'alarm shift; exec @ARGV or die "cannot run $ARGV[0]: $!\n"' \
    30 deno run --allow-run=gh claim.ts release --repo="$repo" \
    --number="$number" --host="$HOST_NAME" 2>&1 >/dev/null)
  rc=$?
  if [[ $rc -ne 0 ]]; then
    reason=$(printf '%s\n' "$err" | grep -v '^$' | tail -n1)
    log "$repo#$number: could not release the claim: ${reason:-exit $rc}"
  fi
  return 0
}

# The pool of rounds running in the background: one entry per round, by
# index. Plain indexed arrays, since macOS's /bin/bash is 3.2.
POOL_PIDS=() POOL_KEYS=() POOL_DIRS=() POOL_NAMES=()
REAPED_OK=0 REAPED_ERRORS=()

# How many rounds may run at once: `pr_reviewer_parallel` in .config.json.
parallel_setting() {
  local v
  v=$(jq -r '.pr_reviewer_parallel // empty' "$CONFIG" 2>/dev/null)
  if [[ -z $v ]]; then
    echo "$DEFAULT_PARALLEL"
  elif [[ $v =~ ^[1-9][0-9]*$ ]]; then
    echo "$v"
  else
    log "pr_reviewer_parallel must be a whole number above 0, not '$v';" \
      "using $DEFAULT_PARALLEL" >&2
    echo "$DEFAULT_PARALLEL"
  fi
}

# The model the review round runs on: `review_model` in .config.json. It
# reaches the round's argv, so only a plain model id is accepted (at most 100
# characters); anything else is logged and the default used.
review_model_setting() {
  local v
  v=$(jq -r '.review_model // empty' "$CONFIG" 2>/dev/null)
  if [[ -z $v ]]; then
    echo "$DEFAULT_REVIEW_MODEL"
  elif [[ $v =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && ${#v} -le 100 ]]; then
    echo "$v"
  else
    log "review_model must be a model id (letters, digits, '.', '_' or '-'), not '$v';" \
      "using $DEFAULT_REVIEW_MODEL" >&2
    echo "$DEFAULT_REVIEW_MODEL"
  fi
}

# The effort the review round runs at: `review_effort` in .config.json, one of
# the levels the CLI takes; anything else is logged and the default used.
review_effort_setting() {
  local v
  v=$(jq -r '.review_effort // empty' "$CONFIG" 2>/dev/null)
  if [[ -z $v ]]; then
    echo "$DEFAULT_REVIEW_EFFORT"
  elif [[ $v =~ ^(low|medium|high|xhigh|max)$ ]]; then
    echo "$v"
  else
    log "review_effort must be one of low, medium, high, xhigh or max, not '$v';" \
      "using $DEFAULT_REVIEW_EFFORT" >&2
    echo "$DEFAULT_REVIEW_EFFORT"
  fi
}

# The PRs (owner/name#n) in a round right now, comma-separated, for the gate.
in_flight_list() {
  local i out=""
  for ((i = 0; i < ${#POOL_KEYS[@]}; i++)); do
    [[ ${POOL_KEYS[i]} == *#* ]] && out+="${out:+,}${POOL_KEYS[i]}"
  done
  echo "$out"
}

in_flight() {
  local i
  for ((i = 0; i < ${#POOL_KEYS[@]}; i++)); do
    [[ ${POOL_KEYS[i]} == "$1" ]] && return 0
  done
  return 1
}

# One round in the background (a subshell): run it, price it, and leave its
# outcome in its directory for reap. $3 is "review" or "learn".
round_job() {
  local dir=$1 key=$2 kind=$3 rc err="" job
  # round_container's error file: this round's own, as rounds run side by side.
  local errfile="$dir/plan-error"
  # This job's own PID: macOS's bash 3.2 has no BASHPID.
  job=$(sh -c 'echo $PPID')
  if round_egress "$job" "$dir"; then
    run_round "$dir/claude.log" "$key"
    rc=$?
    stop_egress
    # The round's container holds one Claude subscription (Issue #5973). When
    # it is spent for a model and another in the host pool still has budget,
    # the round exits a relaunch status rather than leave Claude. It is
    # re-planned with every subscription tried for that model excluded, so the
    # host stages an untried one, and resumes at that model. A new model
    # starts its own tried list. Bounded by MAX_ROUND_RELAUNCHES.
    local phase="" next tried="" relaunches=0 final
    while [[ $rc -eq $REVIEW_ROUND_RELAUNCH_EXIT || $rc -eq $REVIEW_ROUND_STEP_DOWN_RELAUNCH_EXIT ]]; do
      next=primary
      [[ $rc -eq $REVIEW_ROUND_STEP_DOWN_RELAUNCH_EXIT ]] && next=step-down
      [[ $next != "$phase" ]] && tried=""
      phase=$next
      if [[ -n $ROUND_CLAUDE_LABEL && ,$tried, != *",$ROUND_CLAUDE_LABEL,"* ]]; then
        tried=${tried:+$tried,}$ROUND_CLAUDE_LABEL
      fi
      relaunches=$((relaunches + 1))
      final=""
      [[ $relaunches -ge $MAX_ROUND_RELAUNCHES ]] && final=1
      log "$key: round's Claude subscription is spent for the $phase model and another in the host pool has budget; relaunching (tried: ${tried:-none})"
      remove_round_credentials "$ROUND_NAME"
      if round_container "$ROUND_NAME" "$dir" "$tried" && round_egress "$job" "$dir"; then
        run_round "$dir/claude.log" "$key" "$phase" "$tried" "$final"
        rc=$?
        stop_egress
      else
        rc=1
        log "$key: round not relaunched: $LAST_ERROR"
        echo "$LAST_ERROR" >>"$dir/claude.log"
      fi
      [[ -n $final ]] && break
    done
  else
    rc=1
    log "$key: $LAST_ERROR"
    echo "$LAST_ERROR" >>"$dir/claude.log"
  fi
  if [[ $kind == review ]]; then
    price_round "$dir"
    # Whatever the round's outcome, its PR is free for another host (Issue #4398).
    release_claim "${key%#*}" "${key##*#}"
  fi
  if [[ $rc -eq 142 ]]; then
    # 128 + SIGALRM: the alarm killed a hung round.
    err="round timed out after ${ROUND_TIMEOUT}s"
    log "$key: round timed out after ${ROUND_TIMEOUT}s: $dir"
  elif [[ $rc -ne 0 ]]; then
    err="round failed (exit $rc): $(last_error_line "$dir/claude.log")"
    log "$key: round failed (exit $rc): $dir"
  else
    log "$key: round done: $dir"
    # A learning round that finished has covered these log lines.
    [[ $kind == learn ]] && echo "$LEARN_UPTO" >"$STATE_DIR/learned-lines"
  fi
  printf '%s' "$err" >"$dir/error"
  echo "$rc" >"$dir/rc"
  return "$rc"
}

# Removes the selected provider token the round's plan staged for its container
# (Issue #5973). Only that container's own directory, and only for a plain name.
# A name it refuses or a directory it cannot remove is logged, not fatal.
remove_round_credentials() {
  local name=${1:-} path
  if ! [[ $name =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ && $name != . && $name != .. ]]; then
    log "warning: staged provider credentials not removed: unsafe container name '$name' (Issue #5973)"
    return 0
  fi
  path="$HOME/.vibe-coder/run-credentials/$name"
  rm -rf "$path" ||
    log "warning: could not remove the staged provider credentials at $path (Issue #5973)"
  return 0
}

# Starts the round whose container, directory and prompt are ready.
launch() {
  local key=$1 dir=$2 kind=$3
  (
    trap - EXIT INT TERM
    round_job "$dir" "$key" "$kind"
  ) &
  POOL_PIDS+=("$!")
  POOL_KEYS+=("$key")
  POOL_DIRS+=("$dir")
  POOL_NAMES+=("$ROUND_NAME")
}

# Collects the rounds that have finished: REAPED_OK counts the ones that
# succeeded, REAPED_ERRORS holds a one-line reason for each that failed.
reap() {
  local i rc err pids=() keys=() dirs=() names=()
  REAPED_OK=0 REAPED_ERRORS=()
  for ((i = 0; i < ${#POOL_PIDS[@]}; i++)); do
    if [[ ! -f ${POOL_DIRS[i]}/rc ]] && kill -0 "${POOL_PIDS[i]}" 2>/dev/null; then
      pids+=("${POOL_PIDS[i]}") keys+=("${POOL_KEYS[i]}")
      dirs+=("${POOL_DIRS[i]}") names+=("${POOL_NAMES[i]}")
      continue
    fi
    wait "${POOL_PIDS[i]}" 2>/dev/null
    remove_round_credentials "${POOL_NAMES[i]}"
    rc=$(cat "${POOL_DIRS[i]}/rc" 2>/dev/null || echo 1)
    if [[ $rc == 0 ]]; then
      REAPED_OK=$((REAPED_OK + 1))
    else
      # No PR name: an escalation lands in the public VibeCoder repo, and
      # the PR may be in a private one. runner.log names it.
      err=$(cat "${POOL_DIRS[i]}/error" 2>/dev/null)
      REAPED_ERRORS+=("${err:-round failed (exit $rc)}")
    fi
  done
  POOL_PIDS=(${pids[@]+"${pids[@]}"}) POOL_KEYS=(${keys[@]+"${keys[@]}"})
  POOL_DIRS=(${dirs[@]+"${dirs[@]}"}) POOL_NAMES=(${names[@]+"${names[@]}"})
}

# On exit, a round left running would be started again by the next runner.
# shellcheck disable=SC2329 # invoked from the EXIT trap
stop_rounds() {
  local i
  for ((i = 0; i < ${#POOL_PIDS[@]}; i++)); do
    kill "${POOL_PIDS[i]}" 2>/dev/null
    [[ -n ${RUNTIME:-} ]] && "$RUNTIME" kill "${POOL_NAMES[i]}" >/dev/null 2>&1
    remove_round_credentials "${POOL_NAMES[i]}"
  done
  # A round stopped here never reaches its own release (Issue #4398).
  for ((i = 0; i < ${#POOL_KEYS[@]}; i++)); do
    if [[ ${POOL_KEYS[i]} == *#* ]]; then
      release_claim "${POOL_KEYS[i]%#*}" "${POOL_KEYS[i]##*#}"
    fi
  done
}

# Mints the required reviewer App token for this pass: sets
# GH_TOKEN and REVIEWER. Its token lasts an hour, so every gate pass mints a
# fresh one, and each round keeps the token it started with (a round is cut
# off at 50 minutes); a failure skips the pass rather than post as the gh
# user instead.
mint_token() {
  local minted token_rc login
  REVIEWER=()
  unset GH_TOKEN
  # The minted token must never appear under `bash -x`: xtrace is suspended
  # from here until the App's login has been extracted from it.
  { local xtrace=$-; set +x; } 2>/dev/null
  minted=$(cd "$SCRIPTS_DIR" && deno run --allow-read \
    --allow-net=api.github.com --allow-env app_token.ts --config="$CONFIG" 2>"$errfile")
  token_rc=$?
  # Replayed regardless of exit code: non-fatal diagnostics on the success
  # path must still reach the log and the terminal.
  [[ -s "$errfile" ]] && errors <"$errfile"
  if [[ $token_rc -ne 0 ]]; then
    LAST_ERROR="reviewer App token failed: $(last_error_line "$errfile")"
    log "reviewer App token failed; skipping this pass"
    [[ $xtrace == *x* ]] && set -x
    return 1
  fi
  if [[ -z "$minted" ]]; then
    LAST_ERROR="reviewer App is not configured; refusing to use the signed-in user's quota"
    log "$LAST_ERROR"
    [[ $xtrace == *x* ]] && set -x
    return 1
  fi
  if ! GH_TOKEN=$(jq -er '.token | select(type == "string" and length > 0)' <<<"$minted") ||
    ! login=$(jq -er '.login | select(type == "string" and length > 0)' <<<"$minted"); then
    unset GH_TOKEN
    LAST_ERROR="reviewer App returned an invalid token response"
    log "$LAST_ERROR"
    [[ $xtrace == *x* ]] && set -x
    return 1
  fi
  export GH_TOKEN
  REVIEWER=("--reviewer=$login")
  [[ $xtrace == *x* ]] && set -x
  return 0
}

# One gate pass with room for $1 new rounds: starts a round for each ready PR. Returns non-zero, with LAST_ERROR set,
# when the App token, the gate or starting a round failed. Sets OVER_LIMIT
# to the number of PRs left waiting for a slot.
gate_pass() {
  local free=$1 ready entry errfile gate_rc in_flight_arg=() rc=0
  local list
  LAST_ERROR="" OVER_LIMIT=0
  errfile="$STATE_DIR/last-error"
  mint_token || return 1
  list=$(in_flight_list)
  [[ -n $list ]] && in_flight_arg=("--in-flight=$list")

  ready=$(cd "$SCRIPTS_DIR" && deno run --allow-run=gh,git --allow-read \
    --allow-write --allow-env=HOME,XDG_STATE_HOME,GIT_COMMAND_TIMEOUT,GIT_MERGE_TIMEOUT,VIBE_AUDIT_DISABLED,GH_TOKEN,GIT_CONFIG_COUNT gate.ts --config="$CONFIG" --limit="$free" \
    --state-dir="$STATE_DIR" \
    --host="$HOST_NAME" ${REVIEWER[@]+"${REVIEWER[@]}"} ${repo_arg[@]+"${repo_arg[@]}"} \
    ${in_flight_arg[@]+"${in_flight_arg[@]}"} 2>"$errfile")
  gate_rc=$?
  # Same reasoning as the App token call: gate.ts logs non-fatal upkeep
  # failures (rebase/auto-merge) to stderr on its success path too.
  [[ -s "$errfile" ]] && errors <"$errfile"
  if [[ $gate_rc -ne 0 ]]; then
    LAST_ERROR="gate failed: $(last_error_line "$errfile")"
    log "gate failed; skipping this pass"
    return 1
  fi
  OVER_LIMIT=$(jq -r '.skipped["over-limit"] // 0' <<<"$ready" 2>/dev/null)
  [[ $OVER_LIMIT =~ ^[0-9]+$ ]] || OVER_LIMIT=0
  if [[ $(jq '.ready | length' <<<"$ready" 2>/dev/null) == 0 ]]; then
    # One short line per idle pass, so the log shows the gate is running.
    log "gate: nothing ready ($(jq -r '.skipped | to_entries
      | map("\(.key) \(.value)") | join(", ")' <<<"$ready" 2>/dev/null))"
    return 0
  fi
  log "gate: $(jq -r '[.ready[] | "\(.repo)#\(.number)"] | join(", ")' \
    <<<"$ready" 2>/dev/null || echo "$ready")"
  while IFS= read -r entry; do
    if ! start_review "$entry"; then
      LAST_ERROR="${LAST_ERROR:+$LAST_ERROR; }$ROUND_ERROR"
      rc=1
    fi
  done < <(jq -c '.ready[]' <<<"$ready" 2>/dev/null)
  return "$rc"
}

# A round's directory: the time it started plus what it is for, so rounds
# started in the same second never share one (or a container name).
round_dir() {
  echo "$STATE_DIR/rounds/$(date '+%Y%m%d-%H%M%S')-${1//[^A-Za-z0-9_.-]/-}"
}

# The container name for the round in directory $1 (Issue #4409). The runtime
# takes at most 64 characters and the egress launch adds `-proxy`, so a name
# past 58 keeps its readable start and ends in a hash of the whole, which
# keeps two rounds' names apart.
round_name() {
  local name hash
  name="review-fleet-prs-$(basename "$1")"
  if [[ ${#name} -gt 58 ]]; then
    hash=$(printf '%s' "$name" | cksum | cut -d' ' -f1)
    name="${name:0:$((57 - ${#hash}))}-$hash"
  fi
  printf '%s\n' "$name"
}

# Starts one round for one ready PR (a gate entry). Returns non-zero, with
# ROUND_ERROR set, when its claim or its container cannot be made. A PR another
# host has claimed gets no round and no error (Issue #4398).
start_review() {
  local entry=$1 key dir repo number sha claim_json claim_rc won
  local errfile="$STATE_DIR/last-error"
  ROUND_ERROR=""
  key=$(jq -r '"\(.repo)#\(.number)"' <<<"$entry")
  # Belt and braces: the gate already skips a PR given in --in-flight.
  if in_flight "$key"; then
    log "$key: already in a round; not started twice"
    return 0
  fi
  repo=$(jq -r .repo <<<"$entry")
  number=$(jq -r .number <<<"$entry")
  sha=$(jq -r .headSha <<<"$entry")
  # Claimed before any round work, so only one host reviews this PR (Issue
  # #4398). A failed claim is an error: the round is not started.
  claim_ttl=$((ROUND_TIMEOUT < MAX_CLAIM_TTL ? ROUND_TIMEOUT : MAX_CLAIM_TTL))
  claim_json=$(cd "$SCRIPTS_DIR" && deno run --allow-run=gh claim.ts claim \
    --repo="$repo" --number="$number" --sha="$sha" --host="$HOST_NAME" \
    --ttl="$claim_ttl" 2>"$errfile")
  claim_rc=$?
  [[ -s "$errfile" ]] && errors <"$errfile"
  if [[ $claim_rc -ne 0 ]]; then
    ROUND_ERROR="claim failed: $(last_error_line "$errfile")"
    log "$key: round not started: $ROUND_ERROR"
    return 1
  fi
  won=$(jq -r 'if (.won | type) == "boolean" then (.won | tostring) else "malformed" end' \
    <<<"$claim_json" 2>/dev/null)
  case $won in
  true) ;;
  false)
    log "$key: claimed by another host; not started"
    return 0
    ;;
  *)
    ROUND_ERROR="claim failed: malformed claim output"
    log "$key: round not started: $ROUND_ERROR"
    return 1
    ;;
  esac
  dir=$(round_dir "$(jq -r '"\(.repo)-\(.number)"' <<<"$entry")")
  mkdir -p "$dir"
  jq -c '{ready: [.]}' <<<"$entry" >"$dir/gate.json"
  # The round's read-only snapshot of only the test-change policy's keys, no
  # credential, for post.ts's --config: the container has no .config.json
  # (Issue #5174). A read-only file from a re-used directory is removed first.
  rm -f "$dir/test-policy.json"
  if ! { jq -c --argjson keys "$TEST_POLICY_KEYS" \
    'with_entries(select(.key | IN($keys[])))' "$CONFIG" \
    >"$dir/test-policy.json" 2>"$errfile" &&
    chmod 444 "$dir/test-policy.json" 2>>"$errfile"; }; then
    ROUND_ERROR="test-change policy snapshot failed: $(last_error_line "$errfile")"
    log "$key: round not started: $ROUND_ERROR"
    release_claim "$repo" "$number"
    return 1
  fi
  ROUND_NAME=$(round_name "$dir")
  if ! round_container "$ROUND_NAME" "$dir"; then
    ROUND_ERROR="$LAST_ERROR"
    log "$key: round not started: $ROUND_ERROR"
    remove_round_credentials "$ROUND_NAME"
    release_claim "$repo" "$number"
    return 1
  fi
  C_DIR="$C_STATE_DIR/rounds/$(basename "$dir")"
  # The round runs in the container, so every path it is given is the
  # container's; the prompt is a file in the round's own directory.
  cat >"$dir/prompt.md" <<PROMPT
Use the review-fleet-prs skill to review ONE round, then stop.
The gate has already run for you; do NOT start gate.ts or the loop.
Its output is:

$(cat "$dir/gate.json")

Follow the skill's 'Reviewing the ready PRs' section for the ready PR above:
steps 1. Review, 2. Post and 4. Report. Skip step 3 (Learn from recurring
findings): the runner does that in a round of its own. Run post.ts from
$C_BASE/.claude/skills/review-fleet-prs/scripts with --state-dir=$C_STATE_DIR,
--config=$C_DIR/test-policy.json and ${REVIEWER[0]},
and write its input files directly in $C_DIR (not a sub-directory: post.ts
reads the round's attempt log beside its input). Skip the PushNotification step: this
session is headless. Finish with the one-line round report.

Pass this policy context verbatim to every reviewer and verification agent:
The authoritative test-change policy is $C_DIR/test-policy.json. Any call to
loadTestPolicy must pass that explicit path; never probe the checkout's
.config.json or substitute another config. If this snapshot cannot
be read or validated, stop the round without posting a review. A reviewer
configuration failure is an infrastructure failure, not evidence against the PR.
Reassess earlier trust findings using this snapshot and the linked issue evidence;
do not preserve a finding solely because a previous review lacked configuration.

$(round_shell_paragraph)
PROMPT
  log "$key: round started: $dir"
  launch "$key" "$dir" review
}

# Whether a learning round is due: reviews were sent back since the last one
# (records in log.jsonl after the line in learned-lines). Sets LEARN_FROM and
# LEARN_UPTO, the log lines it should cover.
learn_due() {
  local logf="$STATE_DIR/log.jsonl" total covered sent
  [[ -f $logf ]] || return 1
  total=$(wc -l <"$logf" | tr -d ' ')
  covered=$(cat "$STATE_DIR/learned-lines" 2>/dev/null)
  [[ $covered =~ ^[0-9]+$ ]] || covered=$total
  # The log was trimmed or replaced: start again from its top.
  [[ $covered -gt $total ]] && covered=0
  sent=$(tail -n +"$((covered + 1))" "$logf" |
    jq -c 'select(.outcome == "changes_requested")' 2>/dev/null | wc -l |
    tr -d ' ')
  [[ $sent -gt 0 ]] || return 1
  LEARN_FROM=$covered LEARN_UPTO=$total
}

# Starts the round that learns from recurring findings (the skill's step 3),
# which review rounds no longer do (Issue #4397). Returns non-zero, with
# ROUND_ERROR set, when its container cannot be started.
start_learn() {
  local dir errfile="$STATE_DIR/last-error"
  ROUND_ERROR=""
  dir=$(round_dir learn)
  mkdir -p "$dir"
  ROUND_NAME=$(round_name "$dir")
  if ! round_container "$ROUND_NAME" "$dir"; then
    ROUND_ERROR="learning $LAST_ERROR"
    log "learn: round not started: $LAST_ERROR"
    remove_round_credentials "$ROUND_NAME"
    return 1
  fi
  C_DIR="$C_STATE_DIR/rounds/$(basename "$dir")"
  cat >"$dir/prompt.md" <<PROMPT
Use the review-fleet-prs skill's step '3. Learn from recurring findings',
and only that step, then stop. Do NOT start gate.ts, and do not review or
post any PR: the review rounds have already posted their reviews.

The reviews to learn from are the records after line $LEARN_FROM of
$C_STATE_DIR/log.jsonl (lines $((LEARN_FROM + 1)) to $LEARN_UPTO); compare
them with the earlier records as the step says. Run guidance.ts from
$C_BASE/.claude/skills/review-fleet-prs/scripts with --state-dir=$C_STATE_DIR,
and write any files you need directly in $C_DIR. Skip the PushNotification
step: this session is headless. Finish with one line naming any issues filed
and any recurring guidance entries from guidance.ts due, or saying there was
nothing to learn.
PROMPT
  log "learn: round started for log.jsonl lines $((LEARN_FROM + 1))-$LEARN_UPTO: $dir"
  launch learn "$dir" learn
}

# Reports one pass's outcome (ok, or fail with its reason) to escalate.ts, so
# a persistent run of failures is noticed even with nobody watching the logs.
# Never fall back to a user account if the reviewer App could not mint a token.
escalate_result() {
  local rc=$1 err=$2 out erc host
  host=$(hostname -s 2>/dev/null || hostname)
  if [[ ${GH_TOKEN+set} != set ]]; then
    # Keep local failure history while ensuring any GitHub call fails closed.
    GH_TOKEN=reviewer-app-auth-unavailable
    export GH_TOKEN
    log "reviewer App token unavailable; recording escalation locally"
  fi
  if [[ $rc -eq 0 ]]; then
    out=$(cd "$SCRIPTS_DIR" && deno run --allow-run=gh \
      --allow-read --allow-write escalate.ts --state-dir="$STATE_DIR" \
      --host="$host" --result=ok 2>"$STATE_DIR/escalate-error")
  else
    out=$(cd "$SCRIPTS_DIR" && deno run --allow-run=gh \
      --allow-read --allow-write escalate.ts --state-dir="$STATE_DIR" \
      --host="$host" --result=fail --error="$err" \
      2>"$STATE_DIR/escalate-error")
  fi
  erc=$?
  [[ -n "$out" ]] && log "$out"
  if [[ $erc -ne 0 ]]; then
    { echo "escalation failed:"; cat "$STATE_DIR/escalate-error"; } | errors
  fi
}

# Reports one tick's errors (none means ok) to escalate_result.
report() {
  local IFS='|' joined
  if [[ $# -eq 0 ]]; then
    escalate_result 0 ""
    return 0
  fi
  joined="$*"
  escalate_result 1 "${joined//|/; }"
  return 1
}

# This script's content as it is on disk now; empty when it cannot be read
# (mid-rewrite). The loop runs the copy bash parsed at start, so once the
# worker's hourly hard reset rewrites run.sh, its deno permission flags fall
# behind the scripts and worker code they launch, and every round fails until
# a restart (Issue #6045). Comparing against the stamp taken at start lets the
# loop restart itself on the new code.
code_stamp() { cksum <"$SELF" 2>/dev/null || true; }

# Brings the checkout to the latest code on GitHub, with the command run.sh at
# the root of the checkout uses before every launch: it honours update_mode
# "frozen" and VIBE_SKIP_CHECKOUT_UPDATE. A runner that started seconds before
# the worker's hourly update kept the old code, which predated code_stamp, for
# ten days (Issue #6537).
update_checkout() {
  # shellcheck disable=SC2016
  perl -e 'alarm shift; exec @ARGV or die "cannot run $ARGV[0]: $!\n"' \
    300 deno run --frozen --lock="$CHECKOUT/worker/deno/deno.lock" \
    --allow-env --allow-read --allow-write --allow-run --allow-sys=hostname \
    --allow-net=api.github.com \
    "$CHECKOUT/worker/deno/mod.ts" worker-checkout-update \
    --base-dir "$CHECKOUT" </dev/null >&2
}

# Restarts the installed service once it has failed HEAL_AFTER passes in a row,
# so it starts on the latest code. A runner whose loaded copy is at fault
# cannot correct itself, so the worker's launcher, which is always a fresh
# copy, asks for this (Issue #6556). A service that is not loaded was stopped
# by its owner and stays stopped. Prints a line only when it restarts one.
HEAL_AFTER=6
heal_service() {
  local failed target unit=review-fleet-prs.service
  target="gui/$(id -u)/$LABEL"
  failed=$(jq -r '.consecutive // 0' "$1/failures.json" 2>/dev/null)
  [[ $failed =~ ^[0-9]+$ && $failed -ge $HEAL_AFTER ]] || return 0
  case "$(uname -s)" in
  Darwin)
    launchctl print "$target" >/dev/null 2>&1 || return 0
    launchctl kickstart -k "$target" || return 1
    ;;
  Linux)
    # cron gives no session, and systemctl --user needs its runtime directory.
    export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
    systemctl --user is-active --quiet "$unit" || return 0
    systemctl --user restart "$unit" || return 1
    ;;
  *) return 0 ;;
  esac
  echo "restarted the review-fleet-prs runner after $failed failed passes in a row"
}

# Waits for every round in the pool, collecting their failures in ERRS.
drain() {
  while [[ ${#POOL_PIDS[@]} -gt 0 ]]; do
    sleep 1
    reap
    ERRS+=(${REAPED_ERRORS[@]+"${REAPED_ERRORS[@]}"})
  done
}

main() {
  local once=false parallel free now last_gate=0 last_learn=0 regate=false
  local did stamp current updating=false stale=false
  local args=("$@")
  repo_arg=()
  if [[ "${1:-}" == --heal ]]; then
    heal_service "${2:?usage: run.sh --heal <state dir>}"
    return
  fi
  stamp=$(code_stamp)
  # The loop starts on the latest code. First, so a checkout too broken to
  # start from is repaired too. --once and --install are run by hand, maybe
  # from a tree with work in it, which the update would discard.
  if [[ "${1:-}" != --once && "${1:-}" != --install ]]; then
    update_checkout || stale=true
    current=$(code_stamp)
    if [[ -n $current && $current != "$stamp" ]]; then
      echo "starting on the updated run.sh" >&2
      exec bash "$SCRIPTS_DIR/run.sh" ${args[@]+"${args[@]}"}
    fi
  fi
  # The Vibe Coder's log directory, as the worker resolves it (review_log.ts).
  # The host `vibecoder log-dir` program answers it (Issue #6365), so this one
  # call may start programs; every later script is handed the answer as
  # --state-dir and keeps its narrow --allow-run list.
  STATE_DIR=$(cd "$SCRIPTS_DIR" && deno run --allow-read --allow-run \
    --allow-env review_log.ts) || {
    echo "cannot resolve the log directory (see above)" >&2
    return 1
  }
  LOG="$STATE_DIR/runner.log"
  LOCK="$STATE_DIR/runner.lock"
  SERVICE_OUT="$STATE_DIR/service.out"
  HOST_NAME=$(host_name)
  case "${1:-}" in
  --install)
    shift
    install_service "$@"
    return
    ;;
  --once)
    once=true
    shift
    ;;
  esac
  [[ -n "${1:-}" ]] && repo_arg=("--repo=$1")

  mkdir -p "$STATE_DIR/rounds"
  # One runner per machine: two would start rounds for the same PRs.
  if ! mkdir "$LOCK" 2>/dev/null; then
    local pid
    pid=$(cat "$LOCK/pid" 2>/dev/null || true)
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      echo "review-fleet-prs runner is already running (pid $pid)" >&2
      return 1
    fi
    # Stale lock from a runner that died: take it over.
  fi
  echo $$ >"$LOCK/pid"
  trap 'stop_rounds; rm -rf "$LOCK"' EXIT
  # So a service stop still runs the EXIT trap and stops its rounds.
  trap 'exit 143' TERM
  trap 'exit 130' INT
  parallel=$(parallel_setting)
  # A first start learns only from reviews posted from now on, not the whole
  # history (which earlier rounds already learned from).
  [[ -f $STATE_DIR/learned-lines || ! -f $STATE_DIR/log.jsonl ]] ||
    wc -l <"$STATE_DIR/log.jsonl" | tr -d ' ' >"$STATE_DIR/learned-lines"

  if [[ $once == true ]]; then
    ERRS=()
    housekeep
    gate_pass "$parallel" || ERRS+=("$LAST_ERROR")
    drain
    if learn_due; then
      start_learn || ERRS+=("$ROUND_ERROR")
      drain
    fi
    report ${ERRS[@]+"${ERRS[@]}"}
    return
  fi
  [[ $stale == true ]] &&
    log "could not get the latest code from GitHub (see service.out); starting on the code already here"
  log "runner started (up to $parallel rounds at once)"
  # Each tick collects finished rounds. The gate runs every INTERVAL, and
  # straight away when a round has just succeeded or PRs were left waiting
  # for a slot, so a freed slot is not left empty for minutes. A failed round
  # waits for the interval, so a PR that keeps failing is not retried hot.
  # A failed pass (GitHub unreachable, a bad token) is retried the same way
  # rather than waiting for someone to restart this by hand.
  while true; do
    ERRS=()
    did=false
    reap
    if [[ $REAPED_OK -gt 0 || ${#REAPED_ERRORS[@]} -gt 0 ]]; then
      did=true
      ERRS+=(${REAPED_ERRORS[@]+"${REAPED_ERRORS[@]}"})
    fi
    [[ $REAPED_OK -gt 0 ]] && regate=true
    # run.sh changed on disk: start nothing new, let the running rounds
    # finish, then run the new script in this process (the service manager
    # need not notice).
    current=$(code_stamp)
    if [[ $updating == false && -n $current && $current != "$stamp" ]]; then
      updating=true
      log "run.sh changed on disk; restarting on it after ${#POOL_PIDS[@]} running round(s) finish"
    fi
    if [[ $updating == true ]]; then
      [[ $did == true ]] && report ${ERRS[@]+"${ERRS[@]}"}
      if [[ ${#POOL_PIDS[@]} -eq 0 ]]; then
        log "restarting on the updated run.sh"
        trap - EXIT
        rm -rf "$LOCK"
        exec bash "$SCRIPTS_DIR/run.sh" ${args[@]+"${args[@]}"}
      fi
      sleep "$TICK"
      continue
    fi
    now=$(date +%s)
    free=$((parallel - ${#POOL_PIDS[@]}))
    if [[ $((now - last_gate)) -ge $INTERVAL ]] ||
      [[ $regate == true && $free -gt 0 ]]; then
      did=true
      last_gate=$now
      housekeep
      if gate_pass "$free"; then
        # PRs still waiting: come back as soon as a slot frees.
        [[ $OVER_LIMIT -gt 0 ]] && regate=true || regate=false
      else
        ERRS+=("$LAST_ERROR")
        regate=false
      fi
    fi
    free=$((parallel - ${#POOL_PIDS[@]}))
    if [[ $free -gt 0 && $((now - last_learn)) -ge $LEARN_INTERVAL ]] &&
      learn_due; then
      did=true
      last_learn=$now
      start_learn || ERRS+=("$ROUND_ERROR")
    fi
    [[ $did == true ]] && report ${ERRS[@]+"${ERRS[@]}"}
    sleep "$TICK"
  done
}

# Parsed in full before it runs: the worker hard-resets this checkout
# hourly, and bash would otherwise read the rewritten file mid-loop.
main "$@"
exit
