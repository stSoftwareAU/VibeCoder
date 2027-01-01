# 🔧 Troubleshooting

Common issues and their solutions. For a quick overview, see the
[main README](../README.md).

## 🐳 The worker runs in a container — where to look first

The worker runs inside the container image — `container` is the default and the
only run mode (Issue #4) — so host-level diagnosis starts with the runtime, the
image and the mounted log directory ([Containment](CONTAINMENT.md),
[Container Image](CONTAINER.md)). Everything below is run on the host, from the
checkout — no `exec` into the container is needed.

**Check the run-mode setting first.** A `.config.json` (or `VIBE_RUN_MODE`) that
still names one of the removed host modes — `native` or `seatbelt`, gone since
Issue #4 — stops every launch before anything runs, with the removal explained.
Ask the launcher what this host resolves to; the only good answer is
`container`:

```bash
"${VIBE_STATE_DIR:-$HOME/.vibe-coder}/bin/vibecoder" run-mode   # container
```

Nothing is ever coerced: a removed or misspelled mode is a loud failure, never a
container run the operator did not know they were getting — and a missing
container runtime never falls back to the host.

```mermaid
flowchart TD
    S["Worker not working"] --> R{"container-runtime-detect<br/>exits 0?"}
    R -->|no| RF["❌ runtime detection failure<br/>install / start the runtime"]
    R -->|yes| I{"image reference<br/>present locally?"}
    I -->|no| B["next run rebuilds it<br/>(several minutes)"]
    I -->|yes| L["read worker.log in the<br/>host log directory<br/>and the launch-phase marker"]
    style RF fill:#c9184a,stroke:#800f2f,color:#fff
```

### Which image is this host meant to run?

The tag is a hash of the container definition, so a changed definition is a
different image:

```bash
deno run --allow-env --allow-read worker/deno/mod.ts container-image-hash
# vibe-coder:941c9bfe80fa

docker image inspect "$(deno run --allow-env --allow-read worker/deno/mod.ts container-image-hash)"
# Apple container: container images inspect <reference>
```

### Forcing a rebuild

The launcher rebuilds only when the reference is **absent locally**, so the way
to force a rebuild is to delete the image and run the launcher again:

```bash
IMAGE="$(deno run --allow-env --allow-read worker/deno/mod.ts container-image-hash)"
docker image rm "$IMAGE"        # podman image rm / container images delete
./run.sh
```

A rebuild takes several minutes. If the build itself fails, `run.sh` records
`image_build` in `${VIBE_STATE_DIR:-~/.vibe-coder}/last-launch-phase`, and the
self-heal escalation reports that phase to this host's `callbacks.host_failure`
hook after two consecutive failures. That report quotes the failing build's own
output — redacted — so the cause is in the payload itself rather than only in
whatever the scheduler captured of stderr.

### The host is parked: `container_egress`

A launcher that exits **88** having written `container_egress` to the phase
marker has not failed to build anything — it never tried. Its pre-build probe
found that a container on this host cannot reach the network **while the host
itself can**, which is the host's own routing and not something the worker can
repair (Issue #997). The escalation carries the hop table and the likely cause:

```text
| container → 1.1.1.1:443 | FAIL — connect: no route to host |
| host → 1.1.1.1:443      | OK |
- reject route(s): default link#22 UCSIg bridge100 !
- tunnel interface holding a default route: default 100.100.100.100 UGScIg utun8
```

Check the same two things by hand, on the host:

```bash
netstat -rn | grep -E 'default|bridge'   # macOS; `ip route show` on Linux
container run --rm --entrypoint /bin/bash "$IMAGE" \
  -c 'exec 3<>/dev/tcp/1.1.1.1/443'      # 0 = a container gets out
```

A reject route (`!` on macOS, `unreachable`/`prohibit` on Linux) on the
container bridge is the usual finding, and a VPN or tunnel interface holding a
default route is the usual reason for it. Restarting the container service or
creating a fresh container network does **not** clear it — the fault is
host-wide. Until a person fixes the route the host parks for 30 minutes at a
time, claims nothing, and reports itself as unavailable capacity with the reason
`container_egress_blocked`. There is no host run mode to fall back on:
containment is mandatory (Issue #4).

When the probe finds the address unreachable **from the host as well**, the
launcher says so and waits instead — a link outage is not this host's fault and
escalates nobody.

Four hosts share this configuration, so the park is reported as lost capacity
rather than as a machine that went quiet. Every parked cycle writes a
`host_parked` self-heal event carrying the slot-utilisation line for the
capacity nobody can use:

```text
slot-utilisation: host=GRQ-23 slots=2 wall=1800s available=3600s occupied=0s …
  unavailable=3600s unavailable_pct=100.0 unavailable_reason=container_egress_blocked
```

and the
[green-gate report](CONTAINMENT.md#green-gate-evidence-is-the-fleet-actually-running-contained)
for that host leads with it:

```text
| GRQ-23 | Availability | unavailable — container_egress_blocked |
| GRQ-23 | Parked cycles (host could not run a container) | 14 |
```

### Where a launcher failure is reported

A launcher that fails before claiming work has no issue to comment on, so the
escalation goes to this host's own `callbacks.host_failure` hook — the
operator's channel, whatever it is (Issue #2108, see
[Callbacks](CALLBACKS.md#host-level-failures--callbackshost_failure)). It writes
nothing to GitHub at all — the public escalation issues it once filed are gone,
and [Release Notes](RELEASE-NOTES.md) carries that contract change. A crash
_during_ an issue still comments on that issue through the crash channel, which
runs unchanged — but once a hook is configured it is the hook's exit status
alone that says whether anybody was told.

**With no hook configured**, the failure is reported to the host log and the
self-heal events and nowhere else: `self-heal-summary` shows an `escalated`
event carrying `hookStatus: no_hook_configured`, on the crossing and then on the
streak's re-notify schedule. Nothing is retried, because there is nothing left
to try. A malformed `callbacks` block is not the same thing and is never treated
as one — it is reported as `config_invalid`, with the read's own error beside
it.

**With a hook configured**, a hook that exits non-zero, times out or cannot be
spawned is retried on the next cycles, up to five attempts. Still undelivered at
the cap, or a streak that ends before one ever landed, is recorded as an
`escalation_lost` event with result **failed** — a host that cannot report is
itself the thing to look at.

A run **you** stopped is not reported at all. `run.sh` exits with the runtime
client's own status — 255 on macOS when the container is stopped under it —
which reads as a crash, so a `kill`, a launchd stop or a host shutdown used to
count towards the streak and escalate a host that was working (Issues #879,
#1072). The signal trap declares the stop in
`${VIBE_STATE_DIR:-~/.vibe-coder}/last-launch-termination` and the recorder
consumes it: `self-heal-summary` shows a `terminated` event, the failure count
is unchanged, and nothing is filed. If you see a `worker_run` escalation for a
run you stopped by hand, that marker was not written — the launcher says so on
stderr when it cannot write it.

A report naming `unknown-host` is a fault in the reporter, not a nameless
machine: the outcome recorder was invoked without `--allow-sys=hostname`, so
`Deno.hostname()` threw. The hook payload's `host` is how an operator's channel
tells one machine's outage from another's, so every host in the fleet then
reports as the same one. All four call sites pass the flag and a test holds them
there (Issue #709); a recurrence means a fifth caller was added without it.

### The image store is filling the disk

It should not: every launch prunes each `vibe-coder` tag other than the one this
checkout resolves to, and names what it removed on the host log ( see
[Container Image](CONTAINER.md#superseded-tags-are-pruned-every-launch)). If old
tags are still there, the prune is failing rather than idle, and the launcher
log says why:

```bash
# ${LOG_DIR} is this host's log directory — see "Where the logs land on the
# host" below, or Configuration → Where the logs go.
LOG_DIR="$("${VIBE_STATE_DIR:-$HOME/.vibe-coder}/bin/vibecoder" log-dir)"
grep container-image-prune "${LOG_DIR}"/cron.log | tail -n 20
```

A build that dies mid-export with "No space left on device" is the same symptom
seen from the other side. Check what the store actually holds. The **builder
cache** is kept while the host has room — it is what keeps a definition-change
rebuild cheap — and the launch's store prune deletes the builder once free space
falls below the worker's claiming floor plus the 25 GB cargo build headroom
(Issue #4540). Clearing it sooner is the operator's call:

```bash
docker image ls        # container image list / podman image ls
docker builder prune   # container builder stop && container builder delete
```

### Where the logs land on the host

The container writes to `/home/vibe/logs`, which is the **host log directory**
mounted read/write — so the usual files are read on the host exactly as before.
That directory defaults to the platform's own location (Issue #873), so ask for
it rather than assuming `~/logs`:

```bash
tail -n 200 ~/logs/worker.log      # worker activity (symlink to the latest run)
tail -n 50 ~/logs/cron.log         # launcher output under cron
cat ~/.vibe-coder/last-launch-phase # runtime_detection | container_egress | image_build | volume_init | container_run
```

`${LOG_DIR}` below means that same directory — the default per platform, the
overrides, and how to move an old `~/logs` across are all in
[Configuration — Where the logs go](CONFIGURATION.md#-where-the-logs-go).

`.config.json` is likewise the host's own file. The workspace is not: the
repositories live on the `vibe-work` named volume, mounted at
`/home/vibe/auto-issue-work` inside the container, so there is no
`auto-issue-work` directory to look for on the host — `WORK_DIR` has no host
default. Everything else the container writes is disposable and gone at the next
launch.

### A container that stopped answering (exit 87)

A container VM can wedge: `<runtime> exec` hangs, nothing new appears in
`${LOG_DIR}/worker.log`, and the host-side `container run` client never exits.
The launcher no longer waits on it for ever — at the latest past the plan's
watchdog deadline, plus any suspension credit (see below), or earlier (see
below), it kills the container, SIGKILLs the host-side client and runtime helper
if the record survives that, and exits `87`:

```text
[run.sh] watchdog: vibe-coder-66770 is still running after 11400s - reaping it
Error: container vibe-coder-66770 wedged past the 11400s watchdog deadline and was reaped - exiting 87 so the next cycle runs
```

Before the deadline, `run.sh` checks every `VIBE_GUEST_SILENCE_CHECK_SECONDS`
(default 300) whether the worker log has been silent for
`VIBE_GUEST_SILENCE_SECONDS` (default 900, `0` turns it off). At that threshold
it probe the guest with `container exec <name> true` twice (30 seconds each).
When neither probe answers it reaps the container early, with the same evidence
capture and exit `87`. When that reap finishes, the filed issue's Reason line
reads "The launcher's watchdog found the guest silent and not answering its exec
probe." A guest that answers is never reaped early, however long the log is
silent. If the early reap is cut short after it decided to reap (for example its
evidence capture crosses the deadline), the watchdog completes the reap with the
ordinary reaper rather than trusting the decision. That evidence record carries
the reason "the launcher's early silent-guest reap exited N before it finished",
which the hard-kill report reads like the others: the filed issue's Reason line
says the early reap was cut short and the watchdog finished it. When the early
command had already written its record, the completing reap skips a second
capture. This is `run.sh` only: `run.ps1` keeps the deadline alone (it also
captures no hard-kill evidence). Issue #5161.

Apple `container` also has a successful-exit recovery path (Issue #6197). After
60 seconds of log silence, it reads `container logs --boot <name>` with a
30-second bound. A matching `vminitd` managed-process exit with status 0,
timestamped at or after the latest worker log and at least 60 seconds ago,
permits probing before the 900-second threshold. Both exec probes must still
fail, logging must remain silent, and the boot log must still confirm the exit
after probing. If exit reconfirmation is unavailable, ordinary recovery still
applies when both the original and fresh silence checks meet the configured
threshold, using the ordinary silence reason. The latest recognised
managed-process lifecycle event must be a qualifying successful exit; a later
start or nonzero exit prevents this shorter recovery. Failed, oversized (over
1,000,000 characters) or unrecognised boot output leaves the ordinary silence
threshold in force. Docker and Podman do not use application logs for this
decision. Setting the silence threshold to 0 disables both paths. The two boot
reads add at most 60 seconds to a check; the launcher's remaining-deadline bound
still applies.

This path reuses the existing marker, evidence capture and reaper. Its fixed
reason is “The guest exited successfully but its runtime client did not return.”
The public signature and last step are `runtime-shutdown` and
`runtime shutdown`, rather than a completed verifier or cycle summary. A
normally returning client ends the launcher's wait without this recovery.

For run `vibe-my1xsq33-02dbbf` on GRQ-25, the archived verifier cleanup and
cycle-summary completion precede the worker's normal exit at 21:04:06Z on 24
December 2026. The VM boot log records status 0 at 21:04:07.573Z; the launcher
captured the unresponsive runtime at 21:23:12.332Z. This is a runtime shutdown
stall after guest completion. The recorded host memory pressure is not evidence
that the guest ran out of memory. Boot-time `vminitd` memory warnings alone do
not establish that cause either. Inspect private evidence locally; keep
repository content and transcripts out of public reports.

When the deadline passes and the client is still running, `run.sh` first reads
the guest's uptime with `<runtime> exec <name> cat /proc/uptime` (bounded to 10
seconds). If that uptime is at least `VIBE_WATCHDOG_SUSPEND_MIN_SECONDS`
(default 120) below the elapsed time, the host suspended the VM for that long
while its clock ran on, so the watchdog extends its deadline by the suspended
time and keeps waiting. It logs
`[run.sh] watchdog: <name>'s guest was suspended for <n>s (its uptime is below the <m>s elapsed) - extending the deadline to <d>s (Issue #5544)`,
and the early silent-guest check still runs meanwhile. The total extension is at
most one more watchdog deadline, so a guest that stays suspended is still
reaped, and the hard-kill reason then names the extended deadline and the
seconds credited, and the filed issue's **Reason** line states that credit
(Issue #5674). No probe runs without a host timeout command, when the setting is
`0`, or when less than the minimum has elapsed, and an exec failure or
unparsable output gives no credit. On Docker and Podman `/proc/uptime` is the
host kernel's uptime, so the credit is zero there. `run.ps1` gives no credit.
The filed issue's **Silent before capture** line measures from the last log
line's own timestamp, written by the guest's clock. The evidence also records
the worker log's modified time as the host sees it, the clock the early
silent-guest check uses; when the two give silences a minute or more apart, or
the line's timestamp is later than the capture, the line gives the host-clock
figure first and names the disagreement. When no usable last-line timestamp was
read (the worker log was listed but unreadable or empty, or its stamp is not a
UTC time) and the log's modified time is known, the line gives the host-clock
figure alone, as `<duration> by the log file's modified time (host clock)`
(Issue #5674).

Nothing to do by hand: the next cycle launches a fresh container, and any
leftover `vibe-coder-*` container is reaped before it. On `run.sh`, the reap
first leaves a `hard-kill-<container>-<epoch>.json` record in `${LOG_DIR}` with
the last worker log lines and the runtime's boot logs, so the wedge can be read
after the container is gone (see
[Resilience & Concurrency](workflows/resilience-and-concurrency.md#-wedged-container-watchdog)).
The next worker start files that record as a `bug` issue carrying only the run's
facts, the figures derived from the record (silence before capture, the
guest-probe state, guest memory, guest pressure and the last liveness tick from
the newest `[liveness] run-pressure` or `[liveness] tick=` line in the worker
log tail (`not in the log tail` if absent), the memory guards (from the worker
log tail: a guest memory floor stop, Issue #4815, or the early-OOM guards' kill
or failure to act, Issue #5529 and the worker-wide guard, Issue #5634;
`none logged in the log tail` when neither logged, Issue #5638), plus the host's
free disk and host memory pressure at capture, read on the host so present even
when the guest does not answer, Issue #5250) and a last step logged, from a
fixed list (`pre-PR verifier`, `quality gate`, `agent turn`, a setup step
(`setup: issue claim`, `setup: claim churn check`, `setup: repository setup`,
`setup: heartbeat start`, `setup: default branch sync`,
`setup: milestone branch`, `setup: milestone pre-sync`, `setup: session resume`,
`setup: feature branch` or `setup: pre-setup command`, each logged as the step
starts, Issue #5128; the three labels after `default branch sync` were added by
Issue #5529, and the milestone branch and milestone pre-sync steps run only for
a milestone issue) or `unknown`, plus `mutation check` for logs written before
Issue #5095 retired that step; it is the last step the log reported, so the
wedge is in or after it, and it is not part of the dedup signature), then moves
the file to `${LOG_DIR}/hard-kill-archive/`, where it is kept for up to 30 days
or 2,000 files. The archive, not the issue, holds the evidence (see
[a hard-killed run](CALLBACKS.md#a-hard-killed-run--failureclass-hard_kill)).

Except for the confirmed successful-exit recovery above, the report's phase is
the last phase named in the worker log, including a phase that already
completed. A `follow-up-label-strip` signature therefore does not establish that
the strip stalled. Read its archived start and completion lines and the
subsequent worker activity before attributing the silence to it. Distinguish a
watchdog kill from a later interrupted retry by container and run id; they can
have different causes.

Slot-prefixed messages can continue after the main loop abandons its drain.
Trace unprefixed post-scan, liveness and shutdown activity separately from those
slot tails. The main loop skips its end-of-cycle sleep when its target has
passed or shutdown was requested, while retaining cycle callbacks and
circuit-breaker accounting. An admitted end-of-cycle sleep is capped at the time
remaining to the target and wakes on SIGTERM or SIGINT. Other cycle operations
keep their existing bounds. A slot or serial scan whose next pass will not claim
(the pool is draining or exiting, shutdown was requested, the cycle target has
passed, or the claim-runway floor is reached) skips the consecutive-failure auth
probe and back-off (Issue #5544). A pending tail's backoff is not proof that the
main loop is waiting on that backoff. When a signal-driven exit reaches normal
completion reporting, it logs `Shutdown signal received. Exiting for refresh.`
instead of reporting that the run duration expired.

After the end-of-cycle liveness check, `[phase] cycle_end_<step>:` lines
identify the main loop's waits (Issue #5544). They use the existing phase
progress ticker: `started`, a `still running` line about once a minute while
pending, and `completed` or `threw` with elapsed time when the wait settles. The
ticker stops on settlement; it does not time out or cancel the work.

| Step                 | Wait identified                                                                                          |
| -------------------- | -------------------------------------------------------------------------------------------------------- |
| `callback`           | Final cycle callback dispatch, including allocation refresh before the optional hook                     |
| `allocation_refresh` | Production cycle callback's subscription-allocation refresh (a no-op when automatic routing is disabled) |
| `breaker_reset`      | Circuit-breaker reset after a cycle with progress                                                        |
| `breaker_record`     | Zero-progress circuit-breaker accounting                                                                 |
| `breaker_interval`   | Reading the zero-progress backoff interval                                                               |
| `quota_probe`        | GraphQL quota read for pacing a cycle with progress, when that reader is supplied                        |
| `sleep`              | Admitted end-of-cycle sleep, capped and interruptible as described above                                 |
| `summary`            | End-of-cycle fleet summary, including its telemetry write                                                |

Read each start together with its settlement line and any nested allocation or
`Running cycle callback` lines. A `completed` dispatch can include a handled
hook or telemetry fault; the associated failure line remains authoritative.
These records distinguish a pending main-loop wait from later slot activity;
they do not change the report's last-phase signature into a stack trace. The
archived GRQ-23 run `vibe-mwud88ss-874459` predates these records: its 09:24:53
UTC liveness line on 24 November 2026 is followed by slot tails, with no record
identifying the main loop's pending await. Both recorded follow-up label strips
completed. Its last worker-log line is slot s2's
`2 consecutive
issue failures — backing off 300s before the next claim.` at
09:39:57 UTC, logged after s1's `stop reason=drain` at 09:31:12 and after the
run's 09:20:59 finish deadline; a slot no longer probes or backs off in that
state. The wedge is now explained: at capture the guest's PID 1 had been up 36
minutes against the 11400s deadline, so the host suspended the VM while its
clock ran on and the guest's timers stood still, which is why the 300s back-off
never finished. The watchdog now credits that suspended time (see above).

A setup phase still running after 30 minutes for the clone, git, stream
compaction and pre-setup command is abandoned (Issue #5128). A milestone issue
adds two agent budgets (`claude_timeout`, for the milestone pre-sync agent and
its repair run), because only a milestone setup runs a full agent turn; a
non-milestone setup's only agent run is the 180-second stream compaction, inside
the 30 minutes. The deadline is never later than the run's hard cap allows: it
is the smaller of that budget and the runway left to the supervisor cap
(`VIBE_RUN_MAX_SECONDS`, anchored by `VIBE_RUN_STARTED_EPOCH`) less the kill
grace and the WIP reserve. With the default cap that falls before the launcher's
watchdog (the default 3-hour cap plus 10 minutes, or
`VIBE_CONTAINER_WATCHDOG_SECONDS` when set), even when setup starts late or
`claude_timeout` is large. The watchdog is set independently of
`VIBE_RUN_MAX_SECONDS`, so a cap raised above the default can still leave the
deadline after it. With no supervisor cap published (unset or `0`) there is
nothing to cap the budget by, and for a milestone setup a large `claude_timeout`
can push the deadline past the watchdog. The run ends as a setup `timeout`
failure. It releases the claim only when it still holds it: its own claim
comment must be on the issue, authored by this run's GitHub account, even for a
claim `claimIssue` returned, because a host that re-claims after the fleet's
recovery freed the issue deletes that comment. Copied or quoted markers do not
establish ownership, and a read of the comments that fails counts as not held. A
claim never taken is left alone, because every host shares one login and an
unassign would strip another host's live claim. The abandoned setup returns at
its next checkpoint, and a claim it wins late is released. The checkpoints sit
before the calls that write to the lane worktree, the shared clone or GitHub
(the default branch sync, milestone branch push and pre-sync, milestone session
restore, the resume lookup, branch repair, the stream-session priming and the
pre-setup command), and the resume checkout and the candidate ordering fetch
decline once abandoned. A call already running when the deadline fires finishes.
The resume-state reads (`loadResumeState`, the handover read) are not
checkpoints, but they only read. Within the watchdog's reach, a step that wedges
while the worker is still alive therefore stops holding the issue without
waiting for the launcher to reap the container. Check whether the host is
wedging repeatedly — a chronic offender needs the runtime itself looked at:

```bash
deno run worker/deno/mod.ts self-heal-summary | grep container_wedged
```

A guest can run out of memory before the kernel's OOM killer acts. While an
agent run is alive, the worker's memory watch reads the guest's available memory
on every tick (every 20 seconds, and on agent output). When it is below the
greater of 3% of total memory and 256 MiB, the worker sends SIGKILL to the
largest process in that agent run's own process tree (never the agent CLI
itself, and only a process of at least 256 MiB resident) and logs a WARNING line
starting `Guest memory critically low`. On a guest with no swap, exhausting
memory wedges the whole VM (every lane, `guest probe: did not answer`) instead
of triggering an OOM kill, so losing one build step is the cheaper failure. The
agent sees its command die with signal 9 (exit 137). The signal is sent only
when the process is provably still the one chosen: its start time is unchanged
from selection to the kill, and a fresh process table shows a live parent chain
to the agent. Otherwise the worker logs `Memory guard left pid=… alone` and
signals nothing, so a process re-parented away from the agent is never killed by
the guard. Issue #5529.

The worker also runs one worker-wide check every 5 seconds for its whole life
(Issue #5634). Below the same floor it sends SIGKILL to the largest process (at
least 256 MiB) in the worker's own process tree, never an agent CLI itself and
never the worker, so a quality gate, merge check or other command run outside
any agent run is covered too. It logs the same `Guest memory critically low`
line, ending `(Issue #5634)`, or, once per low spell, a line starting
`Worker memory guard found no process to kill:` when no process qualified. When
no single process reaches 256 MiB but the processes it may kill together hold at
least 256 MiB (parallel test or compiler children of a quality gate), it kills
the largest of them anyway, again every 5 seconds while memory stays low (Issue
#5653). The once-per-spell line names the tree's total and the largest process
outside the tree, so the log tail shows where the memory is. The identity proof
is the same start-time check as above. On Linux this worker-wide check also
remembers, by pid and start time, each process it has seen in its tree, checked
every 5 seconds, so one that later leaves the tree (for example the compiler of
a check that timed out), or a child of it, can still be killed. One that left
before any check saw it, or while the helper was unavailable, is still never
killed. The once-per-spell line says how many processes that left the tree its
total counts (Issue #6225). A process running as the separate `agent` account,
which the worker cannot signal directly, is signalled through
`sudo -n -u agent -- kill`. On Linux this check uses two small bash helpers, one
as the worker and one as `agent`, started while memory was plentiful (Issues
#6103, #6174). With working helpers, process listing, start-time reads and
signalling start no new process. Its lines therefore name a process without its
arguments. If a helper fails, the worker logs
`Worker memory guard helper (…) is unavailable`, starts `ps` or `sudo` as
before, and replaces the helper once memory has recovered.

For a later hard kill, correlate the archived worker log and transcript by
container and run id before attributing it to memory pressure. A low
`MemAvailable` reading and high host pressure are clues; neither identifies the
process holding memory or the operation that stopped progressing. Read the
complete `could not` line for the failed operation and its cause, then check for
helper failures, fallback commands and subsequent guard actions. The presence of
the spawn-free implementation does not prove its helpers were available in that
run. If the archive lacks the log or transcript, record that gap rather than
infer the last command from the report's phase.

The report's `a memory guard could not act` covers several log lines. The
worker-wide guard's no-victim line is logged once per low spell; its failed or
refused reads and kills repeat every few seconds while memory stays low. So a
single one that is minutes older than the last log line, with no guest memory
floor line, suggests the no-victim line: the memory was held where that guard
could not act, for example by a process that had left the worker's tree. #6225
has that pattern. The worker now remembers such processes (Issue #6225).

Keep a correlation table with UTC timestamps, separating the public report from
the private evidence actually inspected. For #6225 (`vibe-coder-48880`, run
`vibe-my4w4bto-ce12f8` on GRQ-3), the public report establishes this sequence on
26 December 2026; the runtime cause remains unverified:

| UTC      | Public observation                          | Evidence still needed                                                          |
| -------- | ------------------------------------------- | ------------------------------------------------------------------------------ |
| 21:44:23 | A memory guard could not act                | Complete error line, failed operation, helper availability and fallback result |
| 21:46:53 | Last liveness tick: 198 MiB available       | Final agent command, subsequent worker activity and process identities         |
| 22:04:24 | Launcher captured an unanswered guest probe | Probe command, timeout, stderr and boot logs                                   |

An inaccessible archive is different from an inspected archive with missing
files. Record which applies, including retrieval errors; do not carry an older
run's absence claims forward as a fresh inspection. Keep raw transcripts and
private repository content out of the public correlation table.

The launcher watchdog above tests container liveness. The merge-conflict stall
watchdog (`worker/deno/lib/merge_conflict_stall_watchdog.ts`) instead checks a
PR queue's progress and invokes conflict repair after its owner-check wait; it
is not the guest exec probe or the container reaper. A report saying
`merge-conflict` identifies the last logged phase, not which watchdog failed.

A `[GUEST_MEMORY_LOW]` line means the check before an issue claim found less
than 10% of the guest's memory available. The first line names the largest
processes and the worker waits up to 60 s; a `recovered` line follows when
memory comes back. A line saying `ending the run` means it did not, so the run
ends and the next launch starts a fresh container (Issue #6162; see
[CONTAINER.md](CONTAINER.md)).

### What a runtime-detection failure looks like

With no supported runtime, the launcher exits non-zero **before** doing anything
else — there is no host mode to switch to (Issue #4), so the worker does not run
at all:

```text
No supported container runtime is available on darwin.

Probed:
  - Apple container (container): `container` was not found on PATH

To fix this, install and start one of:
  - Apple container: install Apple container from https://github.com/apple/container and run `container system start`

Container mode has no host fallback (Issue #4): containment is mandatory, so this fails rather than running the worker on the host. Install a supported runtime (./setup.sh offers to) and launch again.
Error: cannot launch the Vibe Coder container (see above)
```

Reproduce the same decision directly:

```bash
deno run --allow-run --allow-env worker/deno/mod.ts container-runtime-detect
# /usr/local/bin/docker

OUTPUT_JSON=true deno run --allow-run --allow-env \
  worker/deno/mod.ts container-runtime-detect   # the whole descriptor
```

Presence on `PATH` is not availability: the probe contacts the daemon
(`container system status`, `docker version`, `podman version`) and a binary
whose daemon is stopped — or which does not answer within 15 seconds — is
reported unavailable. Start the runtime (`container system start`, the Docker
daemon, `podman machine start`) and re-run the probe — or run `./setup.sh` in a
terminal and accept its offer to do it for you. Under cron or launchd, also
confirm the runtime resolves on the unattended `PATH`.

### macOS: setup offers to fix it

On a terminal, `./setup.sh` offers to repair the macOS runtime itself, and the
two failure modes get different offers — a stopped service never triggers a
reinstall:

```mermaid
flowchart TD
    P["container system status"] -->|answers| OK["✓ runtime available"]
    P -->|binary absent| B{"Homebrew?"}
    P -->|binary present,<br/>service stopped| S["Offer: container system start"]
    B -->|no| H["Manual hint, check fails"]
    B -->|yes| I["Offer: brew install container<br/>then container system start"]
    I -->|declined| H
    S -->|declined| H
    I --> R["Re-probe in the same run"]
    S --> R
    R -->|answers| OK
    R -->|still not answering| F["✗ check stays failed, setup exits non-zero"]
```

The re-probe decides the outcome, never the steps: a `brew install` that exits
zero but leaves the service unable to answer is still a failed check . Without
Homebrew nothing is offered and nothing is run — setup never downloads a `.pkg`
or an installer script. `VIBE_NO_AUTO_INSTALL=true` keeps the report without the
offer, and a non-interactive run (no TTY) never prompts — in both cases the
report says the offer was withheld and why (Issue #33), and
`./setup.sh --auto-install` consents in advance so a scripted run still
installs.

### Linux: setup offers Docker, then Podman

The same offer runs on Debian/Ubuntu in the probe's own preference order —
Docker (`sudo apt-get install -y docker.io`) first, Podman only if Docker is
declined or has no plan, and one runtime is ever acted on. A binary that is
present but not answering is started (`sudo systemctl start docker`,
`podman machine start`) rather than reinstalled, and every sudo command is shown
in the prompt before it runs.

A fresh `docker.io` leaves you outside the `docker` group, so the re-probe still
fails with a permission error: setup reports it with the
`sudo usermod -aG docker "$USER"` plus re-login instruction and **never** edits
group membership itself. On a non-apt distribution nothing is offered and the
manual hints stand.

## 🌳 Every cycle logs `Checkout update failed` and the fleet runs stale code

The **launcher** updates the worker checkout to its default branch (read from
`origin/HEAD` — the example below shows `main`) on the host before each
container launch, and says so loudly when it cannot (Issues #512, #513). The run
still starts — on whatever the checkout already holds — so the symptom is a host
stuck on an old commit, with this in `${LOG_DIR}/run_core.log` every cycle:

```text
Updating /Users/vibe/VibeCoder to origin/main
Checkout update failed: cannot update /Users/vibe/VibeCoder to origin/main:
git checkout main failed (exit code 1) — the worker checkout looks like an
active development tree (branch fix/x, 3 uncommitted change(s)). Commit or
stash that work, or give the worker its own dedicated clone.
```

The usual cause is exactly what the message says: the worker's clone is doubling
as somebody's development tree. Commit or stash the in-flight work — or better,
move development elsewhere and leave the appliance clone alone (see
[Deployment — dedicated clone](DEPLOYMENT.md#the-worker-needs-its-own-dedicated-clone)).
After three consecutive failures **spanning at least fifteen minutes** the host
fires the `callbacks.host_failure` hook once with a `checkout_update` payload —
the host, the streak, when it started, the diagnosis above and the checkout's
branch and dirty-file count (Issues #2107, #2110). Nothing is filed on GitHub: a
stuck host is the operator's own business, and the hook is where the operator
already receives host-level faults. The span is part of the rule because the
count alone was not measuring persistence: a transient host fault took the
streak from 1 to 3 in eight seconds and escalated a glitch that was already over
(Issue #1017). The streak lives at `~/logs/checkout-update-failure-streak` — the
count and the first failure's timestamp — and resets on the first successful
update.

`No user exists for uid <n>` in that log is the _host's_ directory services
failing to resolve the user the launcher is already running as, so git cannot
find that user's `~/.ssh` or `~/.gitconfig`. It is neither a credentials nor a
network fault — do not go looking at deploy keys — it is a known transient after
sleep/wake and DirectoryService restarts, and it clears on its own. The update
retries the git step in place, briefly, so a run that recovers within seconds
never reaches the streak at all. A checkout that is _meant_ to be left alone — a
development tree, a CI merge commit — should set `VIBE_SKIP_CHECKOUT_UPDATE=1`
instead, which skips the update loudly and raises nothing.

That hook runs on the very host that is failing, so it is exactly the thing that
can be broken too (Issues #1018, #2110). An invocation that returns anything but
`ok` is retried on every later failing run, up to **five attempts**, and the
evidence is queued at `~/logs/checkout-update-escalation` — one entry per
streak, overwritten, carrying the attempt count:

```text
Checkout update escalation failed (hook status spawn_failed) on attempt 2 of 5,
spooled for the next failing run (Issue #2110)
```

The fifth failed attempt gives up, loudly, and stops trying for that streak:

```text
escalation_lost: 5 attempts to report this checkout-update streak through
callbacks.host_failure have all failed — no further attempt will be made for
this streak, and the evidence exists only in this log (Issue #2110)
```

Both outcomes are also `checkout_update` records in `~/logs/self-heal.jsonl` —
`escalated` with the hook's status, the attempt and the streak, and
`escalation_lost` — so `self-heal-summary` sees them.

**Recovery reports nothing.** A run that updates cleanly proves the condition
has cleared, so no hook fires: the streak file and the queue are cleared
together and one line goes to `run_core.log` saying the streak ended and whether
its report was still undelivered. A queued report therefore never outlives the
condition it describes.

A host with **no** `callbacks.host_failure` configured logs `no_hook_configured`
once for the streak, and one whose `callbacks` block will not parse logs
`config_invalid` with the reason. Neither is retried — nothing about the host
changes between runs — and neither stops the update itself. If a stuck host is
producing no alert at all, that line in `run_core.log` is the first thing to
check; see [Callbacks](CALLBACKS.md#host-level-failures--callbackshost_failure).

On a host running `update_mode: "frozen"` the same warning appears with a
different message (Issue #624):

```text
pinned_ref v9.9.9 does not resolve in /path/to/checkout — correct pinned_ref
in .config.json (it takes a commit SHA or a tag that exists on origin), or set
update_mode to "dynamic"
```

The pin is what the host is meant to run, so the launch continues on the
checkout it already has. Correct `pinned_ref` in `.config.json` — a tag has to
exist on `origin`, not only locally — or flip `update_mode` back to `dynamic`.
Three such runs escalate through the same streak above. A frozen host that is
working says so on every launch:
`Checkout update skipped: update_mode=frozen, pinned to <ref>` in
`run_core.log`.

## 🩹 The launcher keeps overwriting my local fix

Every launch updates the worker checkout before the container starts, so a patch
applied by hand — a launcher fix while bringing a new platform up, for instance
— is discarded by the next run. The update says so when it happens, on stderr
and in `${LOG_DIR}/run_core.log`:

```text
The checkout update changed /home/vibe/VibeCoder (HEAD 8b0f2c1a4d33 →
1f9a77b0c512; 2 uncommitted change(s) discarded). Local edits in this checkout
do not survive a launch — set VIBE_SKIP_CHECKOUT_UPDATE=1 to leave it exactly
as it is.
```

Set it on the launcher, which is the process that runs the update:

```bash
VIBE_SKIP_CHECKOUT_UPDATE=1 ./run.sh     # macOS / Linux
$env:VIBE_SKIP_CHECKOUT_UPDATE = "1"; .\run.ps1    # Windows (PowerShell)
```

The checkout is then left exactly as it is — commit, branch, uncommitted work
and untracked files alike — and the launch says so instead of updating:
`VIBE_SKIP_CHECKOUT_UPDATE is set: leaving <path> exactly as it is`. Any
non-empty value other than `0`, `false`, `no` or `off` turns the update off;
`VIBE_SKIP_CHECKOUT_UPDATE=0` — and an empty value — leaves it running.

This is the debugging escape hatch, not a deployment setting. Once the fix is
committed and pushed, drop the variable so the host resumes its own update mode
— back onto `pinned_ref` on a frozen host, or the tip of the default branch on a
dynamic one. A host that keeps it set runs whatever that checkout holds,
forever. A host that must reproduce a known release wants
[`update_mode: "frozen"`](CONFIGURATION.md#-host-side-checkout-update) instead,
and a checkout that doubles as a development tree wants its own
[dedicated clone](DEPLOYMENT.md#the-worker-needs-its-own-dedicated-clone).

## 🔔 "A new release of Vibe Coder is available"

A frozen host pinned behind the newest release says so once per launch, at
`WARNING` level: on stderr as `[run.sh] WARNING: …` (`[run.ps1] WARNING: …` on
Windows, where `run.ps1 upgrade` does not exist yet and the pin moves by hand)
and in `run_core.log` as `WARNING: …` (Issue #690):

```text
[run.sh] WARNING: A new release of Vibe Coder is available: 1.0.4 → 1.0.5. Run ./run.sh upgrade to install it.
```

The host is behind the newest release, but it is still running its pin, and the
notice is only telling you a newer release exists. Move the host when you choose
to — see
[Configuration — New-Release Notice](CONFIGURATION.md#-new-release-notice).

The check itself can fail, and never blocks a launch:

```text
[run.sh] warning: could not check for a newer release (status 1) - gh release
list failed with exit code 1: …
```

The launch continues on the checkout the host already has. The usual causes are
an unreachable GitHub or a `gh` that is not authenticated on the host — the same
material the launcher's other `gh` calls use.

### The notice never appears

Silence is the normal case, and it has four causes worth checking in this order:

1. **The host is dynamic.** `update_mode` is `dynamic`, or absent and therefore
   loaded as `dynamic`. Such a host installs the newest release at every launch,
   so there is nothing to tell it. `grep update_mode .config.json` answers this
   one.
2. **The pin is a commit SHA.** A SHA cannot be ordered against a release tag,
   so the check stays silent rather than guessing. Pin to a release tag to be
   notified — see
   [Configuration — Choosing a pin](CONFIGURATION.md#choosing-a-pin).
3. **The host is already on the newest release**, or the repository has no
   `MAJOR.MINOR.PATCH` releases yet. Pre-releases and moving names such as
   `latest` are not part of the series.
4. **The check failed.** That is never silent: look for the
   `[run.sh] warning: could not check for a newer release` line above on stderr,
   and the matching `release-notice: failed …` line in `run_core.log`. Both land
   on every launch that could not complete the check, and both quote the check's
   own account of the failure — or say `timed out after 120s` when the
   launcher's bound was what ended it. `no explanation given` means the check
   really wrote nothing (Issue #1020).

Every warning line from this path goes to **both** places — stderr for whatever
launched the host (a cron log, a LaunchAgent log) and `${LOG_DIR}/run_core.log`
for the record — so a host launched from cron still leaves the evidence behind.

### `./run.sh upgrade` says the release records no tool versions

```text
Release 1.0.5 carries no tool-versions.json asset — it was minted before
releases recorded the tool versions they ship with. Moving pinned_ref to 1.0.5
without the versions it ships with would leave this host partially pinned, so
nothing was written and /path/to/.config.json is unchanged. Pin an earlier
release that carries tool-versions.json, or cut a new one.
```

The newest release predates the tool-version manifest (Issue #688), so there is
nothing to pin the three tools to. The refusal is deliberate and complete:
`.config.json` is byte-identical afterwards, never a fresh `pinned_ref` beside
stale tool versions. Either pin an earlier release that does carry
`tool-versions.json`, cut a new release so the manifest is published, or move
the host by hand — see
[Configuration — Moving a pin by hand](CONFIGURATION.md#moving-a-pin-by-hand).
The manifest itself, and how a red publish step is re-run, are
[Release tagging — the tool-version manifest](RELEASE-TAGGING.md#the-tool-version-manifest).

The same all-or-nothing refusal covers an unreachable GitHub and a pin the
validator rejects: the command writes all four values or none of them.

### `./run.sh upgrade` or setup warns a release has no verified build provenance

```text
Warning: Release 1.0.8's tool-versions.json has no verified build provenance,
so its tool versions are used as published and a replaced asset would go
unnoticed: gh attestation verify tool-versions.json failed with exit code 1: …
```

The worker checks the release's `tool-versions.json` with
`gh attestation verify` (Issue #5677) and it did not pass. Either the release
carries no attestation — every release minted before #5677 — or the check itself
failed or timed out, for example because the host cannot reach Sigstore's trust
root. The text after the last colon is `gh`'s own account of which.

This is a warning, never a refusal: the pin still proceeds with the versions the
manifest records. To check by hand:

```bash
gh release download <tag> --repo stSoftwareAU/VibeCoder --pattern tool-versions.json
gh attestation verify tool-versions.json --repo stSoftwareAU/VibeCoder \
  --signer-workflow stSoftwareAU/VibeCoder/.github/workflows/release-tag.yml \
  --source-ref refs/heads/main --deny-self-hosted-runners
```

A pass means the manifest is the one `release-tag.yml` minted; a failure on a
host that can reach Sigstore means the asset is not one that workflow attested,
so do not trust the versions.

## 🔐 The worker exits on a credential preflight error

The worker reads credential _files_ and never an interactive login or a host
credential store, so `gh auth login` and an interactive coding-agent login are
not the fix — they are not even on the runtime path. The preflight aborts before
any work with a named cause: `credential-dir-missing`, `credential-dir-empty`,
`credential-dir-unreadable`, `github-credentials-missing`,
`provider-credentials-missing`, `credential-permissions-too-open`, or
`unexpected-credential-material`.

With `github_app_required`, `github-app-key-missing` means the App's key file is
missing, empty or unreadable. Restore the PEM file at
`github_app_private_key_path`, mode `600`.

Re-provision the directory non-interactively from the host:

```bash
VIBE_LAUNCHAGENT_GH_TOKEN="ghp_your_token" \
VIBE_LAUNCHAGENT_ANTHROPIC_API_KEY="sk-ant-your_key" \
./setup.sh
```

The directory (`~/.vibe-coder/credentials`, `0700`, files `0600`) is mounted
read-only into the container one sub-directory at a time. See
[Credential Provisioning](DEPLOYMENT.md#-credential-provisioning-non-interactive).

## 🔧 A worker tool appears to be missing

`gh`, `jq`, `timeout`, the coding-agent CLI and the monitored repositories'
toolchains live **inside the image**, not on the host — installing them on the
host changes nothing. A tool reported missing at run time means the image is
stale or the wrong image is running: compare the running image with the
reference `container-image-hash` prints, then force a rebuild as above.

Host `PATH` still matters for the launcher itself: cron and launchd provide a
minimal environment, and `run.sh` must find `deno` and the container runtime. It
appends `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin` to the
caller's `PATH` and also probes `~/.deno/bin/deno`. When either tool lives
somewhere else, set `PATH` in the crontab entry itself:

```bash
# Linux; on macOS the log directory is ~/Library/Logs/vibe-coder
*/5 * * * * PATH=/opt/custom/bin:/usr/bin:/bin /path/to/VibeCoder/run.sh >> ~/.local/state/vibe-coder/cron.log 2>&1
```

## 📦 Dependency bumps never land on one host

A missing tool on the unattended `PATH` is silent by nature — the run still
succeeds, only the bump is dropped. Symptoms and remedies:

| Symptom                                                                                                                                                                                     | Likely cause                                                                                                                                                                                                                                                                                                                                                                                                                             | Remedy                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bumps land on every host except one; PRs from that host carry no dep bump                                                                                                                   | The repo's `bump-deps.sh` failed its tool pre-flight, so the bump was reverted as `rejected_by_script`                                                                                                                                                                                                                                                                                                                                   | The rejection WARNING is followed by a `bump-deps.sh output tail (last 20 lines)` block in `${LOG_DIR}/worker.log` (secret-redacted) — read it for the cause (e.g. `ERROR: deno is required`), then confirm the tool resolves on that host's unattended `PATH`                                      |
| A repo gets an auto-filed `bump-deps.sh` fails on every run issue                                                                                                                           | The script was rejected on 3 consecutive runs, so bumps are effectively disabled for that repo                                                                                                                                                                                                                                                                                                                                           | Fix the script in that repo — the issue body carries the redacted output tail. Apply `work-on` to schedule it; the streak clears (and the worker stops reporting) as soon as the script exits `0` again                                                                                             |
| `ERROR: deno is required` from `bump-deps.sh` on a launchd/cron host                                                                                                                        | Deno was installed by the official installer into `~/.deno/bin`, which the unattended `PATH` omits                                                                                                                                                                                                                                                                                                                                       | Confirm `~/.deno/bin/deno` exists; the bootstrap adds that directory to the driver and to spawned repo scripts, so a stale checkout of the worker is the usual cause                                                                                                                                |
| PRs into a `milestone/**` branch never carry a dep bump                                                                                                                                     | Expected — the bump phase is skipped on every milestone child run (Issue #1775), recorded as `skipped_milestone_child`                                                                                                                                                                                                                                                                                                                   | Nothing to fix. The default branch's own PRs bump, and the periodic milestone sync carries those bumps down; the child PR body states the skip. Confirm with the `bump-deps: skipped — this run's PR targets a milestone branch` INFO line in `${LOG_DIR}/worker.log`                               |
| PR body says the bump was "applied by the worker's bump-deps.sh after the summary was written", and the PR has a `chore: bump dependencies via bump-deps.sh` commit the agent did not write | Expected — the worker committed an `applied` bump after the agent's turn (Issue #4570)                                                                                                                                                                                                                                                                                                                                                   | Nothing to fix. Review the bump commit like any other change. An audit-reverted bump (`rejected_by_audit`) carries no such note                                                                                                                                                                     |
| A bump is reverted or refused as `rejected_by_quarantine`                                                                                                                                   | `bump-deps.sh` picked an unverified version or one published inside the window, the longer of `VIBE_BUMP_QUARANTINE_HOURS` (default 24h) and the longest configured age (`minimumDependencyAge` in root `deno.json`/`deno.jsonc`, Renovate `minimumReleaseAge`, or `pnpm-workspace.yaml` `minimumReleaseAge`); also raised if one of those files cannot be read or parsed, or its age is unrecognised (no files touched, script not run) | Expected — the embargo held. For a too-young version the reason names its `earliest eligibility <ISO time>`; select an eligible predecessor or retain the saved graph. Unknown registry dates refuse the optional refresh too. For the unreadable case, fix the file or setting named in the reason |
| `[bump-deps] Ignoring VIBE_BUMP_QUARANTINE_HOURS=…` in the log                                                                                                                              | The window was set to `0`, a negative, fractional, or non-numeric value; it fell back to 24h                                                                                                                                                                                                                                                                                                                                             | Set the variable to a positive whole number of hours, or unset it. `0` does **not** disable the embargo — there is deliberately no silent off switch                                                                                                                                                |
| `Refusing screenshot setup: pinned npm package(s) did not clear the dependency-update quarantine window`                                                                                    | Either the pinned Playwright version was published inside the window, or its publish time could not be resolved (registry unreachable, 5xx, unknown version) — the message quotes which                                                                                                                                                                                                                                                  | The gate is fail-closed by design; re-run `setup.sh` once the npm registry is reachable, or wait for / re-pin a version that has aged past the window. There is no opt-out — an unverified version would otherwise be installed under `--allow-all`                                                 |

See
[Deployment — note on cron `PATH`](DEPLOYMENT.md#-recommended-using-cron-5-minute-intervals)
for what the bootstrap covers.

## 🔍 Worker not picking up issues

**Quick diagnosis:** Run the `diagnose-repo` Deno command to get a detailed
report of why each issue is blocked:

```bash
cd worker/deno && deno run --allow-all mod.ts diagnose-repo --repo owner/repo --github-user github_user
```

This analyses all labelled issues in the repository and reports blocking reasons
(assignment, labels, cooldown, PR blocking, dependencies, sub-issues, milestone
occupancy) with actionable suggestions.

**Manual checklist:**

- Check the issue has one of the configured labels (`top-priority` or `claude`
  by default — label order determines priority)
- Check the issue is created by `ALLOWED_AUTHOR`
- Check the issue is not already assigned (unless assigned to the worker itself)
- Check there's no open PR for that repo (worker waits for PR review before
  starting new work)
- A leftover `failed` label no longer blocks pickup: the worker strips it on the
  next scan (Issue #4158). A recently failed issue waits out its cooldown (2 h →
  6 h → 24 h) before it is retried
- Check the issue doesn't have the `needs-human` label (issues escalated to a
  human are skipped until the label is removed — see
  [Worker escalation via `needs-human`](USAGE.md#-worker-escalation-via-needs-human))
- **Check the worker log** at `${LOG_DIR}/worker.log` for diagnostic information
  showing:
  - How many issues were returned from GitHub API
  - How many were filtered out due to being assigned to other users
  - How many still carried a leftover `failed` label (stripped, not skipped)
  - Summary when all issues were filtered out explaining why

### Diagnostic decision tree

Use the following flowchart to quickly identify why the worker is not picking up
an issue:

```mermaid
flowchart TD
    Start["Issue not being picked up"] --> Labels{"Has a configured label?<br/>(claude, top-priority, work-on)"}
    Labels -->|No| AddLabel["Add a configured label<br/>to the issue"]
    Labels -->|Yes| Author{"Created by an<br/>allowed author?"}
    Author -->|No| WorkOn["Add work-on label<br/>(any allowed author can)"]
    Author -->|Yes| Assigned{"Already assigned<br/>to someone else?"}
    Assigned -->|Yes| Unassign["Unassign or wait for<br/>the assignee to finish"]
    Assigned -->|No| NeedsHuman{"Has the<br/>needs-human label?"}
    NeedsHuman -->|Yes| RemoveNeedsHuman["Resolve the blocker,<br/>then remove needs-human"]
    NeedsHuman -->|No| Dependencies{"Has unresolved<br/>dependencies?<br/>(Depends on #N)"}
    Dependencies -->|Yes| ResolveDeps["Close dependency issues<br/>first"]
    Dependencies -->|No| OpenPR{"Open PR for<br/>the same repo?"}
    OpenPR -->|Yes| MergePR["Merge or close the<br/>existing PR first"]
    OpenPR -->|No| Cooldown{"In cooldown?<br/>(recently failed)"}
    Cooldown -->|Yes| WaitCooldown["Wait for cooldown<br/>or remove failed-once label"]
    Cooldown -->|No| RateLimit{"Rate limited?<br/>(check worker.log)"}
    RateLimit -->|Yes| WaitRate["Wait for rate limit<br/>to expire"]
    RateLimit -->|No| CircuitBreaker{"Circuit breaker<br/>active?<br/>(check worker.log)"}
    CircuitBreaker -->|Yes| ResetCB["Fix underlying failures<br/>or delete state file"]
    CircuitBreaker -->|No| RepoConfig{"Repo in .config.json<br/>repos list?"}
    RepoConfig -->|No| AddRepo["Add repo to<br/>.config.json repos"]
    RepoConfig -->|Yes| CheckLog["Check worker.log in the<br/>host log directory<br/>for details"]
    style Start fill:#e0a050,stroke:#8b4500,color:#1a1a1a
    style Labels fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style Author fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style Assigned fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style NeedsHuman fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style Dependencies fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style OpenPR fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style Cooldown fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style RateLimit fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style CircuitBreaker fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style RepoConfig fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style AddLabel fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style WorkOn fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style Unassign fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style RemoveNeedsHuman fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style ResolveDeps fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style MergePR fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style WaitCooldown fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style WaitRate fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style ResetCB fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style AddRepo fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style CheckLog fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
```

### Top-priority issue blocked but fleet works low-priority

**Symptom:** a `top-priority` (or `work-on`) issue sits untouched while the
fleet picks up `low-priority` or `idle-task` work.

**Expected behaviour:** the issue is dependency-blocked, so the ladder skips it
— but discovery then walks its `Depends on` / `Blocked by` chain and
**promotes** the chain members it can work into the blocked issue's own tier for
that scan. If the fleet is working something else instead, the chain produced no
promotable member.

**Step 1 — check the scan log** (`${LOG_DIR}/worker.log`) for a promotion:

```bash
grep -E 'promoted-dependency=|chain-root-in-progress' "${LOG_DIR}/worker.log"
```

`promoted-dependency=` is always written; `chain-root-in-progress` is
**debug-only** and appears only when the host runs with
`ISSUE_FINDER_DEBUG=true`, so do not read its absence as evidence of anything.

A line of the form `[issue-finder] promoted-dependency=owner/repo#412 for #398`
means the chain _was_ promoted: `#412` is being worked at `#398`'s priority, and
nothing is wrong. Where the scan also prints a `selection-reasoning` line, its
`configured-label-blocked=N` still counts `#398` as blocked — that counter is
unaffected by promotion, so a non-zero value beside a promotion line is
expected. It is printed only when the scan selected an issue from below the
`configured-label` tier, so its absence is normal too.

**Step 2 — read the gate comment on the blocked issue.** Every held
`top-priority`/`work-on` issue carries one _Held by the fleet_ comment naming
what holds it: an open PR on its stream, a milestone it waits on, or a
dependency. It changes **no labels** and is edited in place when the gate moves,
so it always names the current one (Issue #2535). When the walk ends at a root
nobody can move, the dependency sentence also names the root and one of four
reasons:

| Reason in the comment                | What it means                                | Fix                                                             |
| ------------------------------------ | -------------------------------------------- | --------------------------------------------------------------- |
| waiting on `@login`, who is assigned | A non-fleet account holds the root issue     | Unassign it, or wait for that person to finish                  |
| carries no discovery label           | The root has none of the configured labels   | Add `top-priority`, `work-on` or the repo's discovery label     |
| is `needs-human`                     | The root was escalated to a human            | Resolve the blocker, then remove `needs-human`                  |
| cross-repo blocker … not monitored   | The root lives in a repo absent from `repos` | Add that repo to `.config.json` `repos`, or resolve it manually |

**Step 3 — the comment names no root and nothing is promoted?** A root assigned
to a **fleet** account is not a fault: a sibling host is already working it, so
the gate comment names the dependency and leaves the root out — and if any
branch of the chain is fleet-held, no root sentence is added at all. With
`ISSUE_FINDER_DEBUG=true` that case prints
`[issue-finder] chain-root-in-progress repo=… issue=#N assignee=…`; without it
there is no line at all, so rerun with the flag before concluding. Wait for that
host to finish. If debug output shows no fleet-held root either, the chain
member is most likely blocked further down — follow its own `Depends on`
references.

Design rationale:
[Design Principles — A blocked issue promotes its chain rather than yielding the fleet](../DESIGN-PRINCIPLES.md#a-blocked-issue-promotes-its-chain-rather-than-yielding-the-fleet).
Internals:
[INTERNALS.md — Dependency-chain promotion](INTERNALS.md#-dependency-chain-promotion).

## 🛰️ Host reports unhealthy — `repos inaccessible`

The per-iteration health gate has a third condition alongside Claude health and
GitHub auth: **can this identity still see the repos it is configured to
monitor?** (incident.) When two consecutive issue-list probes for a repo come
back 404 / permission-denied, the host is marked unhealthy and the repos are
named on two surfaces:

- **Worker log** (`${LOG_DIR}/worker.log`) — one greppable line per iteration:

  ```text
  [repo-access] host=host-3 status=inaccessible repos=TitlePage/bar,TitlePage/foo consecutive=2 — host marked unhealthy; continuing this cycle for the repos that remain accessible
  ```

  ```bash
  grep '\[repo-access\]' "${LOG_DIR}"/worker.log | tail -n 5
  ```

- **Loop result** — the iteration sets `lastHealthCheckPassed` to `false`, so
  the host is recorded as unhealthy rather than green. Built-in fleet health
  reporting was removed in Issue #805: nothing in the worker publishes this to a
  dashboard.

**What it means.** The worker authenticated fine — this condition sits _after_
the Claude and `gh auth` checks — but the account it authenticated as cannot see
the named repos. In the host-3 incident that was identity drift: valid
credentials for the wrong user. Rate limiting is not this condition: a 403
throttling response or a 429 is classified as transient and never counts towards
the threshold.

**What the worker keeps doing.** Unlike the first two conditions, this one does
**not** skip the cycle. The worker carries on scanning and working every repo
that is still accessible; only the health signal changes. Nothing is filed or
escalated automatically.

**Recovery is automatic.** One successful probe clears the repo's counter, so
the next iteration reports healthy again — no operator action, no restart.

**First thing to check — the worker identity** (see
[Switching the Worker GitHub Identity](CONFIGURATION.md#-switching-the-worker-github-identity)):

```bash
# Use the host's configured gh config dir if .config.json sets one.
gh auth status
gh issue list --repo <named repo> --limit 1
```

1. **Wrong identity** — `gh auth status` shows an account other than the
   expected service account, or the named repo 404s for it. On hosts with no
   `gh_config_dir` the ambient `gh` config is used, so a stray `gh auth switch`
   from any tooling on the host silently re-points the worker. Log `gh` back in
   as the service account in the configured `gh_config_dir`, and check the
   container's copy with
   `sed -n 's/^ *user: //p' ~/.vibe-coder/credentials/gh/hosts.yml`; if that
   names the wrong account, replace it as in Steps 3 to 5 of
   [Switching the Worker GitHub Identity](CONFIGURATION.md#-switching-the-worker-github-identity)
   (there is no script for this).
2. **Access never granted** — the repo is private, or newly added, and the
   service account is not a collaborator. Grant access, or remove the repo from
   the `repos` list in `.config.json`.
3. **Org SSO not authorised** — the token exists but has not been authorised for
   the organisation. Authorise it in the GitHub SSO settings for that org.
4. **Repo renamed or deleted** — fix or drop the entry in `.config.json`.

**Two states are themselves defects — raise an issue against the Vibe Coder if
you see either:**

- The host is unhealthy but **no repos are named** on the log or the dashboard
  payload — the operator has nothing to act on.
- The named repos probe successfully again but the host **stays unhealthy** —
  recovery is meant to need no intervention.

## 🎯 Milestone issues not being picked up

- Ensure the milestone is **open** (not closed) on GitHub
- Check each issue is assigned to the milestone via the sidebar
- Check each issue has one of the configured labels (`claude`, `top-priority`,
  or `work-on`)
- The worker processes one milestone issue at a time — if there is an open PR
  targeting the milestone branch, the next issue will wait until it is merged
- Check the worker log at `${LOG_DIR}/worker.log` for milestone-specific
  messages

## ⚠️ Milestone branch has merge conflicts

The worker syncs the milestone branch with the default branch before starting
each new issue. If a merge conflict occurs during sync, the worker aborts the
merge and logs the conflict. To resolve:

1. Manually merge the default branch into the milestone branch and resolve
   conflicts
2. Push the resolved milestone branch
3. The worker will continue processing on the next scan

For more milestone troubleshooting, see the
[Milestone Workflow Guide](workflows/milestones.md#-decision-points-and-exceptions).

## 🤫 Silent failures (Claude completes but produces invalid or empty output)

Sometimes Claude completes without error but produces no useful changes. Common
causes and remedies:

| Symptom                                    | Likely cause                                       | Remedy                                                                                                                                                          |
| ------------------------------------------ | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude exits 0 but no files changed        | Issue is ambiguous or already resolved             | Check issue description for clarity; add more detail                                                                                                            |
| PR created with empty diff                 | Claude misunderstood the task scope                | Review the prompt template version; add `custom_instructions` for the repo                                                                                      |
| `.pr_response_message` is empty            | Claude did not create the summary file             | Check Claude output in `${LOG_DIR}/worker.log` for errors during execution                                                                                      |
| Quality gate passes but CI fails           | Claude fixed the wrong thing                       | Review the annotations in the CI check run; the fix may address a different failure                                                                             |
| Claude output is truncated                 | Hit `claude_timeout` or `claude_no_output_timeout` | Increase timeout values in `.config.json` or simplify the issue scope                                                                                           |
| Commit message present but no code changes | Claude determined no changes were needed           | Check the PR comment — Claude explains why no changes were made                                                                                                 |
| Run fails with `out_of_memory` (OOM)       | Claude exhausted heap memory (exit 137)            | Terminal by design — the worker errors out fast (not a rate-limit pause). Reduce issue scope or increase host memory; see INTERNALS "Out of memory is terminal" |

**Diagnosing silent failures:**

1. Check `${LOG_DIR}/worker.log` for the Claude execution section — look for
   exit code, duration, and output size.
2. Check for rate limit messages (`rate limit`, `429`, `credit`, `quota`) which
   may cause early termination.
3. If the issue recurs, add `custom_instructions` to the repository config with
   hints for Claude.
4. For persistent silent failures on a specific issue, the worker records each
   failure with `failed-once` and an escalating cooldown (2 h → 6 h → 24 h), so
   it retries at most once a day. It never parks the issue (Issue #4158).

## 💳 Rate limits and subscription usage limits

Three different things, handled three different ways:

- **Rate limit / overloaded** (API burst: `rate limit`, `429`, `overloaded`,
  `529`, credit/quota wording): a short jittered back-off, then a retry, then
  the model-fallback ladder. Transient — the right response is to wait a little
  and try again.
- **Usage limit** (the Max subscription's 5-hour / weekly window:
  `Claude
  usage limit reached`, `You've hit your limit`,
  `You've hit your session
  limit`, `5-hour limit`, `weekly limit`,
  `out of extra usage`): **terminal for the call**. The worker does not retry
  and does not fall back to a cheaper model — the window is account-wide, so
  every model bills the same exhausted budget (the one exception is the
  model-scoped limit below, which names a tier). It parses the reset time from
  the message when there is one (`resets 3am`, `|<epoch>`), writes the durable
  `.rate_limit_signal` in `WORK_DIR` for that long (an hour when no time is
  given), and the main loop pauses agent work until the window resets. Every
  other worker on the same volume sees the signal and waits too. The issue is
  **not** blamed: the failure classifies as infrastructure, so it keeps its
  `failed-once` retry rather than being labelled failed.
- **Model-scoped usage limit** (the refusal names one Claude tier, e.g.
  `You've reached your Fable limit. Switch to another model to continue.`,
  `You've hit your Fable weekly limit · resets …`,
  `Opus weekly limit
  reached`): only that tier is exhausted, so the worker
  does **not** pause. `detectModelScopedUsageLimit` matches it before the
  account-wide check, and the phase is retried straight away, with no wait, on
  the next model down on the same provider (`fable → opus → sonnet → haiku`). A
  cooldown is recorded in `WORK_DIR/.model_usage_cooldown.json` until the parsed
  reset, capped at an hour (an hour when the message has no time). No
  `.rate_limit_signal` is written, so Claude-routed work keeps running and no
  provider switch happens. While the cooldown is active a later invocation that
  would run that tier starts on the next rung down and logs an
  `[model-cooldown]` INFO line; the entry clears by expiry. With no cheaper rung
  (already on haiku, or `enable_model_fallback: false`) the call fails as an
  ordinary failure, still with no provider pause. A `weekly limit` that names no
  tier is account-wide and takes the terminal pause above (Issue #5086).

Both stderr and stdout are scanned — the CLI writes refusals to stderr, and a
refused run has no stream-json result on stdout at all.

**Where the work goes when a window runs out mid-issue** (Issue #1670): nothing
is discarded. Before anything else happens the run commits and pushes its
progress to the claim-locked issue branch as a
`wip: execute hit the Claude subscription usage limit …` commit, carrying the
handover note at `docs/archive/handover/issue-<N>.md`, and writes the resume
pointer (session id + branch) under `WORK_DIR/.claude-sessions/resume/`. Only
then does it act: it re-invokes the agent **once** with `--resume` on the same
session, so the pre-spawn quota gate can place it on an eligible credential and
the run carries on. When that gate reports none eligible — or the switch has
already been made, or too little of the execute budget is left for another
invocation to finish — the run parks instead. A parked run fails as
_infrastructure_, so the issue is never blamed, and the claim-release comment
names the branch and links the handover file. The next claim on that issue finds
the pointer, checks the branch out, and resumes the session from where the
window cut it off, so a later attempt continues the work rather than starting
again.

The agent **health check** returns the same classification: a limited probe
writes the signal instead of the loop re-running a billed probe every scan cycle
for the whole window.

Look for `USAGE_LIMIT` / `RATE_LIMIT` security-log lines and
`Rate limit signal
active — pausing until reset …` in the worker log.

## 🩺 `Claude health check failed — skipping cycle`

Before each cycle the worker runs a trivial prompt against the agent; a failed
probe skips the cycle and re-probes after `sleep_interval`. The line carries the
reason after a colon (Issue #3180), so `worker.log` alone says what went wrong:

```
ERROR: Claude health check failed — skipping cycle: Health check error: Read-only file system (os error 30) …
```

- `Health check error: …` — the agent never started: the runner failed before
  spawning it, typically because it could not write its temp or prompt files (a
  read-only or full root filesystem). The same cause is also logged as
  `<agent> health check could not run: …` just above.
- `Claude CLI exited <N>: …` — the agent ran and failed; the preceding
  `Health check details: exit=… stderr=… stdout=…` line has the evidence.
- An authentication message — run the login it names (see
  [the credential preflight section](#-the-worker-exits-on-a-credential-preflight-error)).
- A rate or usage limit — see
  [Rate limits and subscription usage limits](#-rate-limits-and-subscription-usage-limits).

## 🔌 Circuit breaker activated (worker backing off)

The worker includes a rate-limit circuit breaker that activates when all issues
across all repos fail consecutively. When active:

- The worker increases its sleep interval exponentially from `sleep_interval`
  (default `120` s since Issue #2446: 120s → 240s → 300s max, the cap being
  `credit_wait_interval`)
- Log messages include `[CIRCUIT_BREAKER]` prefix
- State persists across restarts via a file at `WORK_DIR/.circuit_breaker_state`

**To resolve:**

- Check `${LOG_DIR}/worker.log` for the underlying failure cause (e.g., rate
  limits, network issues, auth expiry)
- The circuit breaker resets automatically on any successful issue processing
- To force a reset, delete the state file: `rm WORK_DIR/.circuit_breaker_state`
- The threshold before activation is configurable via
  `circuit_breaker_threshold` in `.config.json` (default: 3 cycles)

## 🔁 Worker keeps retrying a failing issue

The worker tracks failure counts per issue using persistent state. If an issue
fails:

1. **Every failure** — a failure record is posted, `failed-once` is kept on the
   issue, the issue is unassigned, and the escalating cooldown starts
2. **Retry** — the worker claims it again when the cooldown ends. It is never
   parked behind `failed` or handed to a human (Issue #4158): an assigned issue
   is completed, and an issue that keeps failing is a Vibe Coder defect to fix

Failure state survives worker crashes and restarts. To see why it keeps failing:

- Check the issue comments for crash reports or error details
- The issue retry cooldown (`issue_retry_cooldown`, default: 600 seconds)
  prevents immediate re-attempts of recently failed issues

Since Issue #1949 this applies to non-transient coding failures too, not just
planning and question runs: a failed quality gate, a run that produced no
changes and no useful output, or an unexplained failure all step the ladder, and
each one also steps an escalating re-claim cooldown (2 h → 6 h → 24 h) instead
of the flat 600 s base. If an issue you expected to be retried is sitting idle,
it is most likely waiting out that cooldown.

Transient infrastructure is deliberately exempt and consumes no attempt. That
covers account state — a rate or usage limit, an out-of-credit account, a run
interrupted before it finished, a scheduled release, a timeout bound by the
cycle deadline — and host state: an out-of-memory kill, a full disk, a worker
crash, a missing tool, an unexplained external kill. All keep the flat cooldown
and are retried as before, and the host-state ones are filed against the worker
rather than the issue. A coding run that dies in the `setup` phase, or on a
recognised host fault (`clone-corrupt`, `clone-failed`, `disk-full`,
`container-build-failed`), is also exempt: it is released unlabelled, with no
`failed-once`/`failed`, no escalating cooldown, and no attempt consumed (Issue
#2954).

**An issue labelled `failed-once` or `failed` for a host fault releases itself**
once the host recovers — no action needed. Since Issue #2954 a coding run is no
longer labelled for a host fault in the first place, so this self-release now
covers labels left by earlier runs or by other run types. A failure comment
caused by a broken worker clone or environment, rather than the issue's own
code, carries a **Host fault:** line naming the kind:

| Kind                     | Meaning                                                                                                              |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `clone-corrupt`          | Broken ref, bad object, or unreadable object in the worker's clone, or a corrupt `.git/config` or lost git directory |
| `clone-failed`           | The clone itself could not be created                                                                                |
| `disk-full`              | The host ran out of disk space                                                                                       |
| `container-build-failed` | The issue's container image failed to build                                                                          |

A worker-authored `Parked as infrastructure (Issue #4360)` message means the
host-disk guard deliberately stopped work after the floor was crossed. It keeps
the `disk-full` host-fault class and does not consume an issue attempt, but it
is not code-fixable and does not create a worker-fault diagnostic issue. An
actual ENOSPC or read-only filesystem error remains code-fixable and can be
recorded against the worker. A worker-authored reason with only
`host disk below its
floor` receives the same protective classification when a
caller quotes the floor check without its park note; the phrase inside formatted
agent output does not. When the park stops an issue run's agent in the execute
phase, it is logged at WARNING and the run is released as `host_disk` (outcome
`no_pr:host_disk:execute`), not `internal_error`. The work stays on the issue
branch in a `wip:` commit with a handover note, so the next claim resumes it
(Issue #5077). A park at the quality gate below the floor, including a
quality-fix agent stopped by the guard, is released the same way, as `host_disk`
with the work kept (Issue #5739), and so is a completion-phase gate whose
recovery turn the guard refuses: the handover note quotes the gate's output for
the next claim (Issue #6086). Above the floor, a quality gate short only of the
cargo headroom is not parked: it records a skipped `cargo builds` stage
(`cargo builds wait for CI`) and the PR is raised. An externally orchestrated
role call parked this way is not retried and is released the same way (Issue
#5618).

A reason that opens with `[GUEST_MEMORY_FLOOR]` means the worker stopped the
agent because the guest's available memory stayed below its floor for two
readings in a row, before the guest stopped answering (Issue #4815). The reading
is guest-wide, so every agent run active in the worker at the time stops with
the same reason, including another slot's verifier pass. Nothing is required:
the work is kept on the issue branch in a `wip:` commit and the next claim
resumes it. If the tree kill cannot stop the agent on a full guest, the worker
logs
`Guest-memory floor sent SIGKILL through the agent's process
handle, PID <pid>`
at WARNING and kills the agent through its own handle (Issue #5638). The worker
starts the tag sweep as the floor fires, beside the tree kill, and logs
`Guest-memory floor SIGKILLed the agent's tagged processes
without spawning: <n> signalled for PID <pid>`
once the sweep finishes (Issues #5638 and #5647), naming how many of the run's
tagged processes it killed. If the stops recur on one repository, its builds or
tests need more memory than the guest has; give the guest more with
`VIBE_CONTAINER_MEMORY`.

A `clone-corrupt` fault is usually self-healing: `setupRepo` moves the broken
clone aside to `<repoPath>.corrupt-<UTC timestamp>` (kept for inspection, not
deleted — any older `.corrupt-*` sibling for that repo is removed first) and
re-clones automatically (Issue #2957). This recovery is capped at one re-clone
per repo per 24 h, tracked in `clone_recoveries_<host>.json` on the work volume.
Once the cap is used, setup fails with the original git error until the 24 h
window elapses; after fixing the underlying corruption, an operator can delete
that repo's entry (or the whole file) to allow another re-clone immediately.

A second corruption of the same repo on the same host inside the window is not
an ordinary setup fault: something keeps damaging the clone. The run's failure
carries a `clone-corrupt-repeat` payload, and the worker backs the repository
off fleet-wide at once and escalates its tally diagnostic issue with a
`needs-human` label and one comment carrying both corruption times, both git
messages and the moved-aside path (Issue #2958). The worker reads that payload
only from a setup-phase failure, and only from a line that begins with the
marker, so a later phase's message that merely quotes it (an agent's PR summary,
quality-gate output) never triggers the back-off (Issue #3446). The comment's
checklist names what to check — disk health, the volume, a manual re-clone — and
closing the diagnostic issue lifts the back-off.

The next time that repository's setup phase successfully creates a feature
branch — proof the host's clone is healthy again — a sweep checks every open
`failed-once` / `failed` issue in the repository. If **every** recorded failure
on an issue was a host fault, the sweep removes the label and posts a short
comment; if the issue also has an ordinary failure (an agent failure, a bad
quality gate, claim churn, a failed question, an invalid base branch, and so on)
mixed in, the label stays, because that failure is not the host's. A `failed`
label stays unless the host-fault run that applied it (its "Second Attempt"
record) is on the issue.

## 🤝 Worker stopped looking at an issue and posted a `needs-human` comment

When the worker cannot complete an issue autonomously, it adds the `needs-human`
label and stops retrying. Typical triggers:

- Credentials or access only a human can grant are required.
- A product or architectural decision only a human can make is blocking
  progress.

**Why the worker is not picking it back up:** discovery excludes any issue
carrying `needs-human` — this is by design so the worker does not loop on a task
it has explicitly handed back. See
[Worker escalation via `needs-human`](USAGE.md#-worker-escalation-via-needs-human).

**To resume work:**

1. Read the worker's escalation comment to understand the blocker.
2. Perform the action the comment requests (e.g. supply credentials, answer the
   product question).
3. Remove the `needs-human` label.
4. Ensure the issue still carries a configured label (`top-priority`, `claude`,
   or `work-on`) and is unassigned (or assigned to the worker). On the next scan
   cycle the worker will pick it up again.

> **📝 Note:** The worker never self-applies `top-priority` as an escalation
> signal — that label is strictly a human scheduling signal. If you see
> `top-priority` on an issue, a human added it.

## ⏱️ Operations timing out

If you see timeout-related errors in the logs, the worker wraps all GitHub CLI
and git operations with configurable timeouts (60 seconds default, 120 seconds
for merge/rebase). If operations are consistently timing out:

- Check your network connection
- Check GitHub's status page (githubstatus.com)
- Consider increasing timeout values if you're on a slow connection

The worker distinguishes timeouts from other failures and logs them clearly, so
you can tell whether an operation hung or genuinely failed.

## ⏳ Why did this run take three hours?

Nothing is wrong. The cycle deadline stops _new_ claims; it does not kill work
already in flight, and `progress_extension_enabled` is **on by default** (Issue
#422), so a claim that keeps progressing keeps running. The whole model — soft
claim gate, untruncated budget, extensions, hard-cap kill with the work in
progress preserved — is on one page:
[The cycle-deadline model](CONFIGURATION.md#%EF%B8%8F-the-cycle-deadline-model).

A run past `claude_timeout` can have an extended deadline or a late watchdog.
Reconstruct what happened from three places:

1. **The grants** — one line per extension in `worker-*.log`:

   ```bash
   grep '\[progress-extension\]' "${LOG_DIR}"/worker-*.log
   ```

   Each names the reason, the elapsed time, the extension count and the new
   deadline. `not extending after …` is the check that finally refused, and it
   names **every** signal the decision saw — `tree advanced, external idle` —
   not only the one that stalled (Issue #767).

2. **The kill line** — states the truth rather than the configured budget:

   ```text
   Claude timed out after 5640s: base budget 3600s extended 4× by 2040s
   (final deadline 5640s); last extension refused: working tree unchanged
   despite tool activity 31s ago — killing process tree (PID 1234)
   ```

   The line is ERROR for a genuine timeout or watchdog kill, but INFO when the
   kill is a scheduled release (finish deadline or run hard cap, see
   [the hard cap](#the-hard-cap-was-what-stopped-it) below), so grep for it at
   either level.

   A `fired at … late` suffix records a delayed watchdog, not a progress
   extension. Compare wall timestamps with the guest process probe's elapsed
   times; a responsive guest with available memory does not explain the delay.
   If `pid-guard` then reports that it cannot prove the process identity, the
   signal was refused. Linux now fingerprints kernel start ticks from
   `/proc/<pid>/stat`, so calendar-clock and timezone shifts do not change the
   identity; other platforms retain `ps -o lstart=`. Missing or malformed
   identity evidence still prevents signalling (Issue #5572).

   The clause after the semicolon is the signal that stalled: a silent agent
   (`tool activity stale (last tool call 483s ago, last agent output 400s ago,
   window 300s)`
   — **both** clocks must be stale before the run is judged dead, Issue #767),
   an unchanged working tree _with no descendant process doing work_
   (`working tree unchanged and no descendant process doing work (external
   idle) despite tool activity 31s ago`,
   Issue #508), or a working-tree probe that could not answer (`unknown` is
   never treated as progress by itself; the `working-tree probe failed` warning
   just before it names the git read and the cause). A trailing `Ns late` is the
   starved-timer signal and is measured against the **final** deadline — an
   extended run that dies on time reports no lateness.

3. **The issue** — the failure comment carries the same extension history, and
   the `## Issue run model stats` comment carries a **Deadline extensions**
   line, so extension frequency is reviewable across issues.

If the count looks unreasonable, lower `progress_extension_grant_seconds` (each
grant is shorter, so a stall is caught sooner), tighten
`progress_extension_stall_seconds`, or set `progress_extension_enabled` to
`false` to restore the unconditional one-hour kill. There is deliberately no
ceiling on the _number_ of grants — the concurrency slot pool bounds the blast
radius to one slot — but there is one on wall clock: every grant is bounded by
the supervisor's cap (Issue #421).

### The hard cap was what stopped it

The cap is the **only** place a still-progressing agent is killed, and it is an
orderly stop: the ceiling holds back a reserve for the kill grace and the WIP
commit-and-push, so the work in progress is committed and pushed before the
supervisor's SIGTERM and the next cycle resumes it. Three log lines, in the
order they appear:

1. **The ceiling, at run start.** Grep `Run hard cap:` — it reports the cap
   _this_ run is under, which is the number to trust rather than any figure
   copied into documentation:

   ```bash
   grep 'Run hard cap:' "${LOG_DIR}"/worker-*.log
   ```

   ```text
   Run hard cap: VIBE_RUN_MAX_SECONDS=10800s from run start; progress
   extensions may not push the deadline past 10650s elapsed (150s reserved
   for the kill grace and the WIP commit-and-push), leaving 10500s of runway
   ```

2. **A clamped grant**, normally the last one granted. The cap does not refuse a
   grant that would cross it — it shortens it, so the run uses the runway it
   has:

   ```bash
   grep 'grant clamped to the run hard cap' "${LOG_DIR}"/worker-*.log
   ```

   ```text
   [progress-extension] extending after <elapsed>s (extensions granted 4):
   grant clamped to the run hard cap: 200s of runway left, not the full 900s
   ```

3. **The refusal.** With no runway left the check refuses and the run stops
   itself:

   ```text
   [progress-extension] not extending after 10650s (extensions granted 5,
   tree advanced, external idle): run hard cap reached — no runway left before
   the supervisor terminates this run, so stopping now to preserve work in
   progress
   ```

Before that refusal the agent is handed its remaining budget so it can stop
waiting deliberately (Issue #508). Grep for it:

```bash
grep 'wind-down notice written' "${LOG_DIR}"/worker-*.log
```

```text
[progress-extension] wind-down notice written: 420s of runway left before the
run hard cap, so the agent can stop waiting and preserve its work in progress
```

The notice itself is `.vibe-run-budget.md` in the agent's checkout, refreshed on
every later check and cleared at the start of the next run. It is hidden, so the
enforced `.gitignore` keeps it out of every commit.

It is written over a **wider** band than the ten-minute wind-down window (Issue
#1138): the full quality gate needs closer to twenty minutes, so the notice
starts refusing the gate while there is still more than ten minutes of runway.
Above the window it says only that — the run continues, and the log line is
`run-budget notice written` rather than `wind-down notice written`:

```bash
grep 'run-budget notice written' ~/logs/worker-*.log
```

The agent is then told to run the targeted checks and record the skip with a
`<!-- vibe-quality-gate-skipped … -->` note in the PR summary. If you see a PR
carrying that note, the full gate was not run in **that agent session**, and the
note does not by itself prove that any other check ran. What covered the PR
depends on its path: issue completion runs the full worker gate before the PR is
raised. A CI fix attempts that gate only when Claude leaves uncommitted changes,
then runs configured pre-flight commands, and may run nothing. PR feedback and
spelling fixes run no full gate (changed-file checks only where pre-flight
commands are configured, plus the PR-review fix verifier for review feedback),
and a custom PR prompt relies on the agent's pre-push hook. The agent's prompt
names that path's checks and asks the agent to name, in the note, the checks it
ran; see
[docs/CONFIGURATION.md → The full gate is conditional on the budget left](CONFIGURATION.md#the-full-gate-is-conditional-on-the-budget-left-issue-1138).
CI covers only the jobs the target repository actually runs, so some of the
skipped checks may have no other copy; treat any coverage you cannot find as
unverified. Because the file now means two things, "was this run warned?" is
answered by its contents: the handover note reports
`Wind-down notice:
delivered` only for a notice that actually ordered one.

If the `Run hard cap:` line instead says the cap is not set, the run was
uncapped and no ceiling applied: `VIBE_RUN_MAX_SECONDS` is `0`, or the worker
was started outside `loop.sh`.

On the issue side such a run reads as a **scheduled release**, not a timeout
(Issue #424): the release comment says
`Released on schedule: … — WIP preserved, resumes next cycle` under the
`scheduled-release` category, no `failed-once` label is applied, and the next
claim resumes the branch. If you see "Claude ran out of time" instead, the run
really did exhaust its own `claude_timeout` — that is the case worth re-scoping.

The `worker-*.log` agrees (Issue #5118). The kill line is at INFO, not ERROR,
and the closing line reads
`Issue <repo>#<n> released on schedule at phase
'<phase>': <reason>` — at INFO
when the work reached a pushed branch, at WARNING when nothing was kept on a
branch. No `failed at phase` ERROR line appears for such a run. A kill that is
not a scheduled release (the run's own budget, a silence watchdog, a call storm)
is still logged at ERROR.

Such a comment then states what the progress extension did (Issue #768) —
`Progress extension: base timeout 3600s, deadline armed at kill 5640s, agent
elapsed 5645s, 4 extensions granted (+2040s); last check refused because …`
— so the grants and the stalled signal are readable off the issue.
`no extensions
granted — last check refused because …` means the very first
check refused and the deadline never moved. The `worker-*.log` kill line carries
the same figures. With `progress_extension_enabled` set to `false` neither
surface says anything about extensions.

When the run preserved work, the comment also names **where** (Issue #770):

```text
**Work in progress:** branch `issue-770-name-the-preserved-branch` holds the
work in progress; the next claim resumes from it. Handover:
[docs/archive/handover/issue-770.md](https://github.com/…).
```

The branch named is always the branch the push targeted — the resumed branch
when a re-claim adopted one, never a name derived from the current title, so
retitling an issue mid-flight cannot send you to a ref that does not exist. The
handover link appears only when that file is committed on the branch (Issue
#769); without it the line still names the branch. A run that preserved nothing
names no branch at all.

The **next** claim reads that same file out of the resumed working tree and
splices it into its execute prompt (Issue #771), so a resume on a different host
— or under a non-Claude provider — is briefed with what the interrupted run
actually did rather than a generic "review `git log`" paragraph. The log line to
look for is `Handover file read from the resumed branch (Issue #771)`, or its
counterpart naming the path when no file was there. The content is fenced as
untrusted prior-run **status**, capped at 8,000 characters, and measured by the
context budget — so an oversized handover shows up as truncated, never as a
silently larger prompt.

## 🎞️ Capturing a full agent transcript

The default observability for a long agent phase is the periodic
`[agent-progress]` line in `worker-*.log`. When that is not enough — a stuck,
failed or misbehaving session you want to diagnose after the fact without
re-running it — set `"agent_transcript_enabled": true` in `.config.json` and the
worker tees the agent's raw stream-json to
`~/logs/agent-<runid>[-<issue>].jsonl`:

- Every line passes through the console secret redaction before hitting disk.
- Appends land per chunk, so a wedged session's transcript is inspectable while
  it is still wedged.
- Transcripts rotate with the other logs and age out with the worker-log
  cleanup; a 100 MB per-invocation cap stops a runaway stream.
- Without the key, nothing extra is written.

Two things to know before switching it on. The transcript is the **raw agent
stream**, including repository content, so read
[Agent transcripts](CONFIGURATION.md#-agent-transcripts) first. And the tee has
to run for **every** run for a _failed_ run to have a transcript — which run
fails is not knowable in advance — so this is a standing setting, not something
to switch on after the failure you wanted to diagnose.

`DEBUG=true` no longer enables the tee (Issue #1141): a debug flag that silently
starts capturing repository content is a surprise. `VIBE_AGENT_TRANSCRIPT` is
internal plumbing the worker settles from the config key on every run, so
exporting it by hand changes nothing.

## 💥 Worker crashed — what happened?

If the worker exits unexpectedly, it does its best to clean up after itself and
let you know:

- **Crash notifications** — if configured, the worker posts a comment on the
  GitHub issue it was working on and optionally fires a webhook. Check the issue
  for a crash report with the exit code, signal name, timestamp, work stage
  (what the worker was doing), elapsed time, system context (uptime, disk free,
  memory pressure), worker log tail (with key errors highlighted), and Claude
  output tail.
- **Automatic cleanup** — the crash cleanup handler unassigns the worker from
  any claimed issue and removes heartbeat files, so the issue becomes available
  for retry on the next run.
- **Persistent state** — failure counts and circuit breaker state survive the
  crash, so the worker won't blindly retry the same failing work on restart.

If crashes repeat on the same issue, the escalating cooldown (2 h → 6 h → 24 h)
spaces the retries out, so a crash loop costs at most one attempt a day; the
issue itself stays queued (Issue #4158).

### Every run on one repository fails in `setup` with `index.lock: File exists`

A run was stopped while git was writing the index, and the lock stayed on the
work volume. The next run on that lane removes a lock older than twice the
longest git limit (`GIT_COMMAND_TIMEOUT` or `GIT_MERGE_TIMEOUT`; four minutes by
default) and logs `[lane_worktree] Warning: removed …/index.lock`. A younger
lock may belong to a running git, so it is left and that run fails once (Issue
#6166).

## 🧊 Issue stuck as "assigned" with no progress

The stuck issue detector runs on every scan cycle. If an issue has been assigned
to the worker but shows no heartbeat activity:

- After the **stuck timeout** (default 2 hours) — the issue is unassigned and
  made available for a fresh attempt.
- After the **no-heartbeat grace period** (default 30 minutes) — issues assigned
  without any heartbeat file at all (e.g., crash between claim and first
  heartbeat) are also recovered.

No manual intervention needed — the worker detects and self-heals these
situations automatically.

## 🛡️ Security scan failure modes

The worker's idle security scanner
([Security Scans — Operator Manual](SECURITY-SCAN.md)) runs as an `idle-task`
issue claimed through the standard priority dispatch. retired the per-host state
files (`security_scan_idle.json`, `security_scan.lock`,
`security-scan-state.json`); the only persistent state is the GitHub `idle-task`
issue itself.

| Symptom                                                   | Likely cause                                                                                           | Remedy                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Logs repeat `[idle-task] action=skipped reason=duplicate` | Every monitored repo already has an open `idle-task` issue, so the filer has nowhere to file a new one | Let the worker claim and close the existing issues, or close stale ones by hand. The filer resumes on the next idle pass.                                                                                                                                                                        |
| Idle-task issue stuck "in progress" after a crash         | Worker died after claiming the idle-task issue                                                         | The standard stuck-issue recovery (see § "Stuck issues") unassigns the issue after the no-heartbeat grace window so a fresh worker can pick it back up.                                                                                                                                          |
| `security-scan-overflow` tracker issue created            | More than six findings in a single run                                                                 | Resolve the six filed issues (close, fix, or add a `security-scan-ignore` comment in source). Wait for the next idle trigger to run another batch.                                                                                                                                               |
| Filed finding is a false positive                         | Scanner over-flagged                                                                                   | Closing the issue does not stop it being filed again: dedup reads only open fleet-authored issues, so a later scan can re-file a closed finding. For a lasting waiver, add `security-scan-ignore: SEC-… — author=<login> expires=<YYYY-MM-DD> reason` at the cited line so future scans skip it. |

## 🔄 Checking if worker is running

```bash
# The driver's PID file lives in the log directory, not the checkout
# (Issue #514): /workspace is mounted read-only inside the container.
cat "${LOG_DIR}"/.run.pid  # Shows PID if running
ps -p $(head -1 "${LOG_DIR}"/.run.pid) 2>/dev/null && echo "Running" || echo "Not running"
```
