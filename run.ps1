################################################################################
# Task Scheduler entrypoint - thin, trusted, host-side container launcher.
#
# The PowerShell twin of run.sh. The worker runs inside a container and nowhere
# else (Issue #4060), so this script is the containment boundary on Windows and
# is deliberately small enough to audit: it asks the Deno
# "container-launch-plan" command what to run, then runs exactly that. Every
# decision - which runtime (Docker or Podman, auto-detected), which image,
# which mounts, which privilege flags - is made in
# worker/deno/lib/container_launch.ts, so the two launchers cannot drift and
# code running inside the container cannot broaden its own mounts by editing
# PowerShell here.
#
# Steps:
#   1. Locate Deno and install the matching host Rust executable.
#   2. Update the worker checkout to origin's default branch (Issue #512).
#      Recheck the host Rust executable after the checkout update.
#   3. Build the launch plan (runtime detection, image reference, mounts).
#   4. Build the image when the content-derived reference is absent.
#   5. Launch the container, stop it if this launcher is terminated, and exit
#      with the container's exit status so Task Scheduler and loop.ps1 see
#      real failures.
#
# Host paths are resolved from $env:USERPROFILE in Windows spelling; the
# in-container paths are identical to the run.sh case, so the worker sees one
# environment regardless of which host started it.
#
# Issue #919:  PowerShell equivalent for cross-platform support.
# Issue #3504: Dropped the run_core.sh shadow-copy.
# Issue #4066: Cut over to a containerised launch. There is no native
#              execution path any more - no supported runtime is a loud
#              non-zero exit, never a fallback to running on the host.
# Issue #4072: Record the phase reached, so the supervisor's self-heal backoff
#              can tell a host that cannot rebuild its environment from a
#              worker that crashed inside a perfectly good container.
# Issue #4147: Windows stays container-only. The run mode is resolved through
#              the "run-mode" command (the host program's since #6367), and
#              an explicit opt-in to the host
#              mode is refused with a non-zero exit and an actionable message
#              rather than silently launching a container instead.
# Issue #4173: Outer kill-and-reap watchdog, the twin of run.sh's. The wait on
#              the runtime client runs under the plan's `watchdog` deadline, a
#              stale worker container is reaped before the launch, and a reaped
#              wedge exits with the named status so the scheduler's next cycle
#              runs instead of the slot staying blocked.
# Issue #512:  The worker checkout is updated here, on the host, before the
#              launch plan is built - the prerequisite for mounting it
#              read-only (Issue #509). A failed update is a warning, never a
#              refused launch, and VIBE_SKIP_CHECKOUT_UPDATE turns it off for
#              a development checkout or a CI tree.
################################################################################

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

# `$IsWindows` only exists in PowerShell Core, and Set-StrictMode makes reading
# an undefined variable a hard error - so the platform is resolved once, here,
# in a way Windows PowerShell 5.1 answers too.
$script:VibeIsWindows =
    ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT)

$BaseDir = if ($PSScriptRoot) {
    $PSScriptRoot
} else {
    Split-Path -Parent $MyInvocation.MyCommand.Definition
}
Set-Location $BaseDir

# Phase marker for the supervisor (loop.ps1 / loop.sh read this alongside the
# exit status). Best-effort by design: an unwritable marker degrades the
# supervisor's attribution, it must not stop the worker from launching - but it
# says so on stderr rather than failing quietly (Issue #3234).
$StateDir = [Environment]::GetEnvironmentVariable("VIBE_STATE_DIR")
if (-not $StateDir) {
    $home_ = [Environment]::GetEnvironmentVariable("USERPROFILE")
    if (-not $home_) { $home_ = [Environment]::GetEnvironmentVariable("HOME") }
    if (-not $home_) { $home_ = [System.IO.Path]::GetTempPath() }
    $StateDir = Join-Path $home_ ".vibe-coder"
}
$LaunchPhaseFile = [Environment]::GetEnvironmentVariable("VIBE_LAUNCH_PHASE_FILE")
if (-not $LaunchPhaseFile) {
    $LaunchPhaseFile = Join-Path $StateDir "last-launch-phase"
}

function Write-LaunchPhase {
    param([Parameter(Mandatory = $true)][string] $Phase)

    try {
        $directory = Split-Path -Parent $LaunchPhaseFile
        if ($directory) {
            New-Item -ItemType Directory -Force -Path $directory | Out-Null
        }
        [System.IO.File]::WriteAllText($LaunchPhaseFile, "$Phase`n")
    } catch {
        [Console]::Error.WriteLine(
            "[run.ps1] warning: cannot record launch phase to $LaunchPhaseFile")
    }
}

Write-LaunchPhase "runtime_detection"

# Keep the host awake for this launch, and only this launch (Issue #5738) - the
# twin of run.sh's `caffeinate -i -w $$`. ES_CONTINUOUS | ES_SYSTEM_REQUIRED
# holds off idle sleep until this process exits, when Windows releases it by
# itself. Best-effort: a failed call says so and never stops the launch.
if ($script:VibeIsWindows) {
    try {
        Add-Type -Namespace VibeCoder -Name PowerState -MemberDefinition @'
[DllImport("kernel32.dll")]
public static extern uint SetThreadExecutionState(uint esFlags);
'@
        $esContinuous = [uint32]2147483648    # ES_CONTINUOUS, 0x80000000
        $esSystemRequired = [uint32]1         # ES_SYSTEM_REQUIRED, 0x00000001
        $esFlags = [uint32]($esContinuous -bor $esSystemRequired)
        if ([VibeCoder.PowerState]::SetThreadExecutionState($esFlags) -eq 0) {
            throw "SetThreadExecutionState returned 0"
        }
        [Console]::Error.WriteLine(
            "[run.ps1] holding an idle-sleep assertion for this launch (ES_SYSTEM_REQUIRED)")
    } catch {
        [Console]::Error.WriteLine(
            "[run.ps1] warning: this launch holds no idle-sleep assertion: $($_.Exception.Message)")
    }
}

<#
.SYNOPSIS
    Run a host command to completion with the launcher's stdin detached.

.DESCRIPTION
    Mirrors run.sh's `</dev/null`: nothing the launcher starts may consume the
    scheduler's stdin. Arguments are passed through ProcessStartInfo's argument
    list, so a host path containing a space or a quote reaches the runtime
    exactly as the launch plan spelled it.

.PARAMETER FilePath
    Executable to run.

.PARAMETER ArgumentList
    Arguments, already framed by the launch plan.

.PARAMETER Capture
    Capture stdout/stderr instead of inheriting this launcher's console.

.OUTPUTS
    An object carrying ExitCode, StdOut and StdErr.
#>
function Invoke-HostCommand {
    param(
        [Parameter(Mandatory = $true)][string] $FilePath,
        [Parameter(Mandatory = $true)][AllowEmptyCollection()][string[]] $ArgumentList,
        [switch] $Capture,
        # Stop a captured command that runs longer than this. 0 waits for ever.
        [int] $TimeoutSeconds = 0
    )

    $timedOut = $false
    $info = [System.Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $FilePath
    foreach ($argument in $ArgumentList) { [void]$info.ArgumentList.Add($argument) }
    $info.UseShellExecute = $false
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = [bool]$Capture
    $info.RedirectStandardError = [bool]$Capture

    $process = [System.Diagnostics.Process]::Start($info)
    $process.StandardInput.Close()

    $stdout = ""
    $stderr = ""
    if ($Capture) {
        # Read both streams concurrently: a child blocked on a full pipe
        # would otherwise never exit.
        $outTask = $process.StandardOutput.ReadToEndAsync()
        $errTask = $process.StandardError.ReadToEndAsync()
        if ($TimeoutSeconds -gt 0 -and
            -not $process.WaitForExit($TimeoutSeconds * 1000)) {
            $timedOut = $true
            # The whole tree: a surviving child would hold the pipes open.
            $process.Kill($true)
        }
        $process.WaitForExit()
        $stdout = $outTask.GetAwaiter().GetResult()
        $stderr = $errTask.GetAwaiter().GetResult()
    } else {
        $process.WaitForExit()
    }

    return [pscustomobject]@{
        ExitCode = $process.ExitCode
        StdOut   = $stdout
        StdErr   = $stderr
        TimedOut = $timedOut
    }
}

# Locate Deno
$DenoCmd = $null
foreach ($candidate in @(
        "deno",
        "$env:USERPROFILE\.deno\bin\deno.exe",
        "$env:HOME/.deno/bin/deno",
        "/opt/homebrew/bin/deno",
        "/usr/local/bin/deno"
    )) {
    $found = Get-Command $candidate -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($found) {
        $DenoCmd = $found.Source
        break
    }
}

if (-not $DenoCmd) {
    [Console]::Error.WriteLine("Error: Deno not found")
    exit 1
}

# The log the outcome recorder quotes as evidence in its escalation (Issues
# #709, #720). Set only on a path that is about to fail with a diagnosable
# cause - a successful build's output is not what a later failure was caused
# by, and an alert that quoted it would point the reader at the wrong thing.
$EvidenceLog = ""

# The container run client's own stderr, kept beside the console (Issue #720).
# Created just before the container starts and removed by Exit-Launcher, after
# the outcome recorder has had its chance to quote it.
$RunLog = ""

# container-build-heal's own output (Issue #1019). When the heal is what
# failed, this is the only account of why: the host log used to record the
# status it exited with and discard everything it said. Same lifetime as
# $RunLog - quoted by the outcome recorder, then removed by Exit-Launcher.
$HealLog = ""

# The pre-build egress probe's hop table and routing evidence (Issue #997).
# Same lifetime as $RunLog: written before the build, quoted by the outcome
# recorder when the host is parked, removed by Exit-Launcher afterwards.
$EgressLog = ""

# The launch plan's path, named once the plan is about to be built. Empty until
# then: Exit-Launcher reads it on every exit, and StrictMode throws on a name
# not yet assigned, which cut an early refusal's cleanup short (Issue #6533).
$PlanFile = ""

<#
.SYNOPSIS
    Record this launcher's outcome for the self-heal backoff (Issue #4072).

.DESCRIPTION
    Under Task Scheduler there is no supervising process between runs, so the
    launcher records its own outcome: consecutive failures grow the backoff
    and, past the phase's threshold, escalate through the host's own
    callbacks.host_failure hook - never GitHub (Issue #2108). loop.ps1 (and
    loop.sh) set VIBE_SUPERVISOR_RECORDS_OUTCOME because they record the same
    outcome themselves - one failure must be counted once, not twice.
    Best-effort: a recorder that cannot run says so on stderr and never
    changes this launcher's exit status.

    --allow-sys=hostname: this record is what escalates, and the escalation
    names the host it is about. Without the permission Deno.hostname() throws
    and the report says "unknown-host", so every host in the fleet reports as
    the same machine and no report can be traced to one (Issues #633, #709,
    #710).

    $EvidenceLog carries the failing step's own output - the build's, when a
    build is what failed (Issue #709), or the container capture, for every
    launch that started one and did not exit 0 (Issues #720, #1029): the run
    client's refusal when the container never started, and the worker's own
    error lines when it started and the worker stopped itself - so the
    escalation names a cause instead of only naming the phase and the exit
    status.
#>
function Write-RestartOutcome {
    param([Parameter(Mandatory = $true)][int] $Status)

    if ([Environment]::GetEnvironmentVariable("VIBE_SUPERVISOR_RECORDS_OUTCOME")) {
        return
    }
    $recordArgs = @(
        "run",
        "--frozen", "--lock=$BaseDir/worker/deno/deno.lock",
        "--allow-env", "--allow-read", "--allow-write", "--allow-run", "--allow-net",
        "--allow-sys=hostname",
        "$BaseDir/worker/deno/mod.ts", "container-restart-backoff",
        "--exit-status", "$Status"
    )
    if ($EvidenceLog) {
        $recordArgs += @("--launch-log", "$EvidenceLog")
    }
    try {
        Invoke-HostCommand -FilePath $DenoCmd -Capture -ArgumentList $recordArgs |
            Out-Null
    } catch {
        [Console]::Error.WriteLine(
            "[run.ps1] warning: could not record launcher outcome $Status")
    }
}

<#
.SYNOPSIS
    Exit with a status, recording the outcome on the way out.
#>
function Start-EgressSidecar {
    if ($NetworkCreateArgs.Count -eq 0 -or $NetworkRemoveArgs.Count -eq 0 -or
        $NetworkConnectArgs.Count -eq 0 -or $ProxyRunArgs.Count -eq 0 -or
        $ProxyStopArgs.Count -eq 0 -or -not $ProxyName -or -not $ProxyBundle) {
        [Console]::Error.WriteLine(
            "Error: launch plan declares egress enforcement but is missing a network or proxy key - refusing to launch")
        Exit-Launcher 1
    }
    # A crashed launch leaves the name behind. Ignore a remove of a network
    # that is not there; a create that fails is fatal.
    & $Runtime @($NetworkRemoveArgs) *> $null
    & $Runtime @($NetworkCreateArgs)
    if ($LASTEXITCODE -ne 0) {
        [Console]::Error.WriteLine(
            "Error: could not create the egress network - refusing to launch")
        Exit-Launcher 1
    }
    $script:EgressNetworkCreated = $true
    & $Runtime @($ProxyStopArgs) *> $null
    $script:EgressProxyBundleFile = Join-Path ([System.IO.Path]::GetTempPath()) "vibe-egress-$PID.tar"
    & tar -C $ProxyBundle --no-xattrs --exclude=worker/deno/tests --exclude=._* -cf $script:EgressProxyBundleFile worker/deno
    if ($LASTEXITCODE -ne 0) {
        [Console]::Error.WriteLine(
            "Error: could not pack the egress proxy source - refusing to launch")
        Exit-Launcher 1
    }
    # The client's own output goes to files, never the launcher's handles. A
    # client that inherited them would hold the launcher's stdout open after
    # the launcher was terminated, and whoever reads it (loop.ps1, Task
    # Scheduler, the launcher tests) would wait out the proxy's lifetime. The
    # proxy's log is read with `<runtime> logs`, not from these files.
    $script:EgressProxyClientOut = "$($script:EgressProxyBundleFile).out"
    $script:EgressProxyClientErr = "$($script:EgressProxyBundleFile).err"
    $script:EgressProxyProcess = Start-Process -FilePath $Runtime `
        -ArgumentList ([string[]]$ProxyRunArgs.ToArray()) `
        -RedirectStandardInput $script:EgressProxyBundleFile `
        -RedirectStandardOutput $script:EgressProxyClientOut `
        -RedirectStandardError $script:EgressProxyClientErr `
        -PassThru -NoNewWindow
    $script:EgressProxyStarted = $true
    $ready = $false
    for ($i = 0; $i -lt 450; $i++) {
        $logs = & $Runtime logs $ProxyName 2>&1 | Out-String
        if ($logs.Contains("[EGRESS_PROXY] listening")) {
            $ready = $true
            break
        }
        if ($script:EgressProxyProcess.HasExited) { break }
        Start-Sleep -Milliseconds 200
    }
    if (-not $ready) {
        [Console]::Error.WriteLine(
            "Error: egress proxy did not start listening - refusing to launch")
        Exit-Launcher 1
    }
    & $Runtime @($NetworkConnectArgs)
    if ($LASTEXITCODE -ne 0) {
        [Console]::Error.WriteLine(
            "Error: could not connect the egress proxy to the internal network - refusing to launch")
        Exit-Launcher 1
    }
}

function Get-VibeVar {
    param([Parameter(Mandatory = $true)][string] $Name)
    # StrictMode throws on a name that has not been assigned yet. The EXIT
    # path runs before the plan variables exist when the launch fails early.
    $found = Get-Variable -Name $Name -ErrorAction SilentlyContinue
    if ($null -eq $found) { return $null }
    return $found.Value
}

function Remove-EgressSidecar {
    $appleProcess = Get-VibeVar AppleEgressProcess
    if ($appleProcess) {
        if (-not $appleProcess.HasExited) {
            & /bin/kill -TERM $appleProcess.Id 2>$null
            if (-not $appleProcess.WaitForExit(60000)) { $appleProcess.Kill() }
        }
        Remove-Item -LiteralPath "$PlanFile.apple-ready" -Force -ErrorAction SilentlyContinue
    }
    $runtime = Get-VibeVar Runtime
    $proxyName = Get-VibeVar ProxyName
    $logDir = Get-VibeVar LogDir_
    $proxyStop = Get-VibeVar ProxyStopArgs
    $networkRemove = Get-VibeVar NetworkRemoveArgs
    $started = Get-VibeVar EgressProxyStarted
    $created = Get-VibeVar EgressNetworkCreated
    $process = Get-VibeVar EgressProxyProcess
    $bundle = Get-VibeVar EgressProxyBundleFile
    $clientOut = Get-VibeVar EgressProxyClientOut
    $clientErr = Get-VibeVar EgressProxyClientErr
    if ($started -and $runtime -and $proxyName) {
        if ($logDir) {
            try {
                $logs = & $runtime logs $proxyName 2>&1 | Out-String
                Add-Content -LiteralPath (Join-Path $logDir "egress-proxy.log") -Value $logs
            } catch {
                [Console]::Error.WriteLine(
                    "[run.ps1] warning: could not capture egress proxy logs")
            }
        }
        if ($proxyStop -and $proxyStop.Count -gt 0) {
            & $runtime @($proxyStop) *> $null
        }
    }
    if ($process -and -not $process.HasExited) {
        try { $process.Kill() } catch { }
    }
    if ($created -and $runtime -and $networkRemove -and $networkRemove.Count -gt 0) {
        & $runtime @($networkRemove) *> $null
    }
    foreach ($leftover in @($bundle, $clientOut, $clientErr)) {
        if ($leftover) {
            Remove-Item -LiteralPath $leftover -Force -ErrorAction SilentlyContinue
        }
    }
}

function Remove-StagedCredentials {
    # StrictMode throws on a name not yet assigned; this runs from early exits.
    if (-not (Test-Path variable:CredentialStageDir) -or -not (Test-Path variable:ContainerName)) { return }
    if ($CredentialStageDir -and $ContainerName -and
        $ContainerName -match '^[A-Za-z0-9][A-Za-z0-9_.-]*$' -and
        $ContainerName -ne '.' -and $ContainerName -ne '..') {
        $stagedCopy = Join-Path $CredentialStageDir $ContainerName
        # An absent copy is the normal case; a copy that will not go away is
        # a credential left on disk and must be reported (path only, never
        # contents), without throwing out of Exit-Launcher (Issue #5973).
        if (-not (Test-Path -LiteralPath $stagedCopy)) { return }
        try {
            Remove-Item -LiteralPath $stagedCopy -Recurse -Force -ErrorAction Stop
        } catch {
            # Fall through to the leftover check below.
        }
        if (Test-Path -LiteralPath $stagedCopy) {
            [Console]::Error.WriteLine(
                "[run.ps1] warning: could not remove staged provider credential copy $stagedCopy - remove it by hand (Issue #5973)")
        }
    }
}

function Exit-Launcher {
    param([Parameter(Mandatory = $true)][int] $Code)

    Remove-EgressSidecar
    Write-RestartOutcome -Status $Code
    # The comment-stripped Containerfile beside the plan file (Issue #4393)
    # must not outlive the launcher on any exit path.
    if ($PlanFile) {
        Remove-Item -LiteralPath $PlanFile -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath "$PlanFile.Containerfile" -Force -ErrorAction SilentlyContinue
    }
    # Only this launcher's own staged provider token (Issue #5973).
    Remove-StagedCredentials
    # Removed after the record, never before it: the recorder quotes this
    # capture as the refused start's evidence, and deleting it first is what
    # left Issue #711 reporting a start it could say nothing about (Issue #720).
    if ($RunLog) {
        Remove-Item -LiteralPath $RunLog -Force -ErrorAction SilentlyContinue
    }
    # Same ordering, same reason (Issue #997): a parked host's escalation IS
    # the hop table, so the evidence outlives the record and nothing else.
    if ($EgressLog) {
        Remove-Item -LiteralPath $EgressLog -Force -ErrorAction SilentlyContinue
    }
    # Same ordering, same reason (Issue #1019): a failed heal's own output is
    # what the escalation quotes when the heal is what failed. The excerpt and
    # the preserved copy under the log directory outlive both.
    if ($HealLog) {
        Remove-Item -LiteralPath $HealLog -Force -ErrorAction SilentlyContinue
    }
    exit $Code
}

# Bootstrap before run-mode/log-dir; log-dir is answered by it (Issue #6365).
# Returns whether the install succeeded; a failure only warns (see the recheck).
$VibecoderCmd = $null
function Use-HostVibecoder([string] $Path) {
    $script:VibecoderCmd = $Path
    $env:PATH = (Split-Path -Parent $Path) + [IO.Path]::PathSeparator + $env:PATH
}
function Install-HostVibecoder {
    $hostPowerShell = Get-Command pwsh, powershell -ErrorAction SilentlyContinue | Select-Object -First 1
    $hostBinary = Invoke-HostCommand -FilePath $hostPowerShell.Source -Capture -ArgumentList @(
        "-NoProfile", "-NonInteractive", "-File", "$BaseDir/infra/host/ensure-vibecoder.ps1",
        "-Checkout", $BaseDir, "-BinDirectory", (Join-Path $StateDir 'bin')
    )
    if ($hostBinary.StdErr) { [Console]::Error.Write($hostBinary.StdErr) }
    if ($hostBinary.ExitCode -ne 0) { return $false }
    Use-HostVibecoder $hostBinary.StdOut.Trim()
    return $true
}
# A failed install here is only a warning: the checkout update below may bring
# the version that builds on this host. Until then the program already
# installed answers; the recheck after the update is fatal.
if (-not (Install-HostVibecoder)) {
    [Console]::Error.WriteLine(
        "[run.ps1] warning: could not install the host vibecoder executable before the checkout update - retrying after it")
    $installedName = if ($script:VibeIsWindows) { 'vibecoder.exe' } else { 'vibecoder' }
    $installedVibecoder = Join-Path (Join-Path $StateDir 'bin') $installedName
    if (Test-Path -LiteralPath $installedVibecoder -PathType Leaf) {
        Use-HostVibecoder $installedVibecoder
    }
}

# Run mode (Issues #4146, #4). Container is the only run mode everywhere now,
# as Windows always was (Issue #4145): a configuration naming a removed mode
# (native, seatbelt) must fail loudly rather than quietly launching a
# container the operator never asked for (Issue #3234). The mode is resolved
# by the host program's "run-mode" command (Issue #6367), so no shell parses
# .config.json.
if (-not $VibecoderCmd) {
    [Console]::Error.WriteLine(
        "Error: cannot resolve the run mode: run-mode needs the host vibecoder executable, and none is installed (see above)")
    Exit-Launcher 1
}
$mode = Invoke-HostCommand -FilePath $VibecoderCmd -Capture -ArgumentList @("run-mode")
if ($mode.StdErr) { [Console]::Error.Write($mode.StdErr) }
if ($mode.ExitCode -ne 0) {
    [Console]::Error.WriteLine("Error: cannot resolve the run mode: $VibecoderCmd run-mode failed (see above)")
    Exit-Launcher 1
}
$RunMode = $mode.StdOut.Trim()
# Container is the only run mode (Issue #4); a removed or unrecognised value
# has already failed loud above, so this is a contract check, not a branch.
if ($RunMode -ne "container") {
    [Console]::Error.WriteLine("Error: unrecognised run mode: $RunMode")
    Exit-Launcher 1
}

$HomeDir_ = [Environment]::GetEnvironmentVariable("USERPROFILE")
if (-not $HomeDir_) { $HomeDir_ = [Environment]::GetEnvironmentVariable("HOME") }

# Where this host's logs go (Issues #872, #873, #1388). Asked for rather than
# spelled here: the host program's log-dir owns the one resolution (Issue #6365) - the .config.json log_dir
# key, then the platform's own standard location; LAUNCH_LOG_DIR and LOG_DIR
# are ignored - so this launcher, run.sh, loop.sh and the container mount
# cannot disagree, and the default moves in one place. The command prints the
# one-off legacy-location notice, and any ignored variable, on stderr.
if (-not $VibecoderCmd) {
    [Console]::Error.WriteLine(
        "Error: cannot resolve the log directory: log-dir needs the host vibecoder executable, and none is installed (see above)")
    Exit-Launcher 1
}
$logDirResult = Invoke-HostCommand -FilePath $VibecoderCmd -Capture -ArgumentList @("log-dir")
if ($logDirResult.StdErr) { [Console]::Error.Write($logDirResult.StdErr) }
# Only the last stdout line: the directory.
$LogDir_ = ($logDirResult.StdOut -split "`n" | ForEach-Object { $_.Trim() } |
    Where-Object { $_ } | Select-Object -Last 1)
if (($logDirResult.ExitCode -ne 0) -or (-not $LogDir_)) {
    [Console]::Error.WriteLine("Error: cannot resolve the log directory: $VibecoderCmd log-dir failed (see above)")
    Exit-Launcher 1
}

<#
.SYNOPSIS
    Append one line to the worker's own host log, best-effort.
.DESCRIPTION
    A fleet host that keeps failing a launcher step is visible in run_core.log
    without anyone reading launcher stderr (Issues #4441, #512). An unwritable
    log must never fail a launch.
#>
function Write-RunCoreLog {
    param([Parameter(Mandatory = $true)][string] $Message)

    try {
        # The log directory is created by the launch plan later in the run, so
        # it may not exist yet at the first line written (Issue #512).
        New-Item -ItemType Directory -Force -Path $LogDir_ | Out-Null
        # The backslashes escape the literal T and Z for .NET's custom
        # date-format parser, so the stamp matches run.sh's `date -u` exactly.
        $stamp = [DateTime]::UtcNow.ToString("yyyy-MM-dd\THH:mm:ss\Z")
        Add-Content -LiteralPath (Join-Path $LogDir_ "run_core.log") `
            -Value "$stamp $Message" -ErrorAction Stop
    } catch {
        # Best-effort by design.
    }
}

# A failed build's own output, kept where a later reader can find it (Issue
# #1019). The captures the heal classifies are temporary files the launcher
# removes on its way out, so run_core.log recorded that a build had failed and
# nothing whatsoever about why. These are the bounded, named copies the log
# line points at, in their own sub-directory so the size-based rotation of
# run_core.log and friends leaves them alone.
# Under the resolved log directory, not $HOME/logs: Issue #873 moved the
# default onto the platform's own location and this line was left behind, so
# a host that logged anywhere else preserved its build failures where neither
# run_core.log's pointer nor the operator would look. run.sh derives it the
# same way (BUILD_FAILURE_LOG_DIR).
$BuildFailureLogDir = Join-Path $LogDir_ "build-failures"
# Diagnostics, not an archive: an unbounded directory on a host already
# fighting for disk would be a regression, not a fix (Issues #478, #633).
$BuildFailureLogKeep = 20
# How much of the output goes into run_core.log itself, so the answer to "why"
# is in the log an operator already reads.
$BuildFailureExcerptLines = 40

<#
.SYNOPSIS
    Drop all but the newest $BuildFailureLogKeep preserved logs (Issue #1019).
#>
function Remove-OldBuildFailureLogs {
    try {
        # The UTC stamp leads the filename, so name order IS chronological
        # order - no reliance on the filesystem's modification times.
        $logs = @(Get-ChildItem -LiteralPath $BuildFailureLogDir -Filter "*.log" `
                -File -ErrorAction Stop | Sort-Object -Property Name)
        for ($i = 0; $i -lt ($logs.Count - $BuildFailureLogKeep); $i++) {
            Remove-Item -LiteralPath $logs[$i].FullName -Force `
                -ErrorAction SilentlyContinue
        }
    } catch {
        # Best-effort by design - reclaiming disk must never fail a launch -
        # but never silent: a directory that stops being trimmed says so.
        [Console]::Error.WriteLine(
            "[run.ps1] warning: cannot prune $BuildFailureLogDir - $($_.Exception.Message)")
    }
}

<#
.SYNOPSIS
    Copy a failed step's captured output to a stable, timestamped path.
.OUTPUTS
    The preserved path, or an empty string when there was nothing to preserve
    - so the caller says so rather than naming a path that does not exist. A
    failure to preserve names its own cause on stderr: a change made to stop
    discarding the account of why must not discard the account of why *it*
    could not keep one.
#>
function Save-BuildFailureLog {
    param(
        [Parameter(Mandatory = $true)][string] $Source,
        [Parameter(Mandatory = $true)][string] $Slug
    )

    try {
        if (-not (Test-Path -LiteralPath $Source)) { return "" }
        if ((Get-Item -LiteralPath $Source).Length -eq 0) { return "" }
        New-Item -ItemType Directory -Force -Path $BuildFailureLogDir | Out-Null
        # The backslashes escape the literal T and Z, so the stamp matches
        # run.sh's `date -u +%Y%m%dT%H%M%SZ` exactly; the PID keeps two
        # launches that failed in the same second apart.
        $stamp = [DateTime]::UtcNow.ToString("yyyyMMdd\THHmmss\Z")
        $preserved = Join-Path $BuildFailureLogDir "$stamp-$Slug-$PID.log"
        Copy-Item -LiteralPath $Source -Destination $preserved -Force `
            -ErrorAction Stop
        Remove-OldBuildFailureLogs
        return $preserved
    } catch {
        [Console]::Error.WriteLine(
            "[run.ps1] warning: cannot preserve $Source under $BuildFailureLogDir - $($_.Exception.Message)")
        return ""
    }
}

<#
.SYNOPSIS
    Append a bounded excerpt of a captured log to run_core.log (Issue #1019).
#>
function Write-RunCoreExcerpt {
    param(
        [Parameter(Mandatory = $true)][string] $Label,
        [Parameter(Mandatory = $true)][string] $Source
    )

    $lines = @()
    try {
        $lines = @(Get-Content -LiteralPath $Source -ErrorAction Stop)
    } catch {
        # An unreadable capture is reported as an absent one, below.
        $lines = @()
    }
    if ($lines.Count -eq 0) {
        # Emptiness is evidence too: a step that wrote nothing died before it
        # reached anything that reports, which is a different fault from one
        # that explained itself (Issue #633).
        Write-RunCoreLog "${Label}: no output was captured"
        return
    }
    Write-RunCoreLog "$Label (last $BuildFailureExcerptLines lines):"
    try {
        $tail = @($lines | Select-Object -Last $BuildFailureExcerptLines)
        # $LogDir_, the same file Write-RunCoreLog wrote the header to. This
        # said $HomeDir_/logs (Issue #873's old default), so the header landed
        # in one file and the excerpt under it in another - the excerpt read
        # as empty, which is the one thing Issue #1019 exists to prevent.
        Add-Content -LiteralPath (Join-Path $LogDir_ "run_core.log") `
            -Value ($tail | ForEach-Object { "  | $_" }) -ErrorAction Stop
    } catch {
        # Best-effort by design, exactly as Write-RunCoreLog is.
    }
}

<#
.SYNOPSIS
    Record a failed build step with the step's own words (Issue #1019).
.DESCRIPTION
    The decision, where the full output was kept, and an excerpt of it - so
    the host log answers "why" without a second run.
#>
function Write-BuildFailureEvidence {
    param(
        [Parameter(Mandatory = $true)][string] $Message,
        [Parameter(Mandatory = $true)][string] $Source,
        [Parameter(Mandatory = $true)][string] $Label
    )

    $preserved = Save-BuildFailureLog -Source $Source -Slug ($Label -replace " ", "-")
    if ($preserved) {
        Write-RunCoreLog "$Message - full output preserved at $preserved"
    } else {
        Write-RunCoreLog "$Message - no output could be preserved"
    }
    Write-RunCoreExcerpt -Label $Label -Source $Source
}

<#
.SYNOPSIS
    Pre-create a run-scoped temporary file owner-only, before its first write.

.DESCRIPTION
    The twin of setup.ps1's New-VibeCredentialDirectory (Issue #3057): on
    non-Windows, [System.IO.Path]::GetTempPath() is shared by every local
    account, and a file later opened or written there takes the umask default
    - commonly 0644, world-readable - until something narrows it. Creating it
    here, owner-only from the instant it exists, closes that window; the
    writer that follows (Deno's writeTextFile, .NET's WriteAllText, or an
    explicit FileMode.Open) truncates the content but keeps the mode.

    A no-op on Windows: the launcher's temp path there already sits under the
    per-user %TEMP%, which setup.ps1's own default (Get-VibeHomeDirectory)
    shares.
#>
function New-VibePrivateTempFile {
    param([Parameter(Mandatory = $true)][string] $Path)

    if ($script:VibeIsWindows) { return }
    # umask 077 makes it 0600; noclobber (set -C) refuses a file or symlink
    # already planted at the path. The path travels as $1, never
    # interpolated.
    & sh -c 'umask 077; set -C; : > "$1"' sh $Path
    if ($LASTEXITCODE -ne 0) {
        throw "Could not create private temporary file $Path (sh exited $LASTEXITCODE)"
    }
}

# Update the worker checkout on the host, before the container is launched
# (Issue #512). This is the only update of that checkout since Issue #513
# retired the in-container reset: nothing inside the container writes to
# /workspace, which is what lets that mount be read-only (Issue #509) - and it
# has to be, because the fleet self-update rewrites the launchers, code the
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
$checkoutUpdate = Invoke-HostCommand -FilePath $DenoCmd -Capture -ArgumentList @(
    "run",
    "--frozen", "--lock=$BaseDir/worker/deno/deno.lock",
    "--allow-env", "--allow-read", "--allow-write", "--allow-run", "--allow-sys=hostname",
    "--allow-net=api.github.com",
    "$BaseDir/worker/deno/mod.ts", "worker-checkout-update",
    "--base-dir", $BaseDir
)
if ($checkoutUpdate.StdOut) { [Console]::Error.Write($checkoutUpdate.StdOut) }
if ($checkoutUpdate.StdErr) { [Console]::Error.Write($checkoutUpdate.StdErr) }
if ($checkoutUpdate.ExitCode -ne 0) {
    [Console]::Error.WriteLine(
        "[run.ps1] warning: could not update the worker checkout (status $($checkoutUpdate.ExitCode)) - launching on the existing checkout")
    Write-RunCoreLog "worker-checkout-update: failed (status $($checkoutUpdate.ExitCode)) - launching on the existing checkout"
}

# Recheck after checkout update, which may change the required version. The
# launcher's own commands run the program from here on (Issue #6365), and setup
# installs what it needs to build (Issue #6364), so a program that is not the
# checkout's version stops the launch, as in run.sh.
if (-not (Install-HostVibecoder)) {
    [Console]::Error.WriteLine(
        "Error: the host vibecoder executable is not this checkout's version and could not be installed (see above) - refusing to launch")
    Write-RunCoreLog "host-vibecoder: install failed after the checkout update - refusing to launch"
    Exit-Launcher 1
}

# Tell a pinned host when a newer release exists, as run.sh does (Issues #690,
# #4119). A frozen host behind the newest release is degraded but continuing,
# so the one-line notice is a WARNING, once per launch, on stderr and in the
# run-core log. The host program's release-notice holds all the logic and
# bounds every `git` and `gh` call itself (Issue #6369); stdout is the notice
# or empty. A failed check warns and the launch proceeds.
$releaseNotice = Invoke-HostCommand -FilePath $VibecoderCmd -Capture -ArgumentList @(
    "release-notice", "--base-dir", $BaseDir
)
$releaseNoticeText = $releaseNotice.StdOut.Trim()
if ($releaseNotice.ExitCode -ne 0) {
    $releaseNoticeDetail = ($releaseNotice.StdErr -replace '\s+', ' ').Trim()
    if (-not $releaseNoticeDetail) { $releaseNoticeDetail = "no explanation given" }
    [Console]::Error.WriteLine(
        "[run.ps1] warning: could not check for a newer release (status $($releaseNotice.ExitCode)) - $releaseNoticeDetail")
    Write-RunCoreLog "release-notice: failed (status $($releaseNotice.ExitCode)) - $releaseNoticeDetail"
} elseif ($releaseNoticeText) {
    [Console]::Error.WriteLine("[run.ps1] WARNING: $releaseNoticeText")
    Write-RunCoreLog "WARNING: $releaseNoticeText"
}

$ContainerName = "vibe-coder-$PID"
$PlanFile = Join-Path ([System.IO.Path]::GetTempPath()) `
    ("vibe-launch-plan-" + [System.Guid]::NewGuid().ToString("N"))

# Issue #3057: both plan-file artefacts are pre-created owner-only before
# Deno's container-launch-plan writes them, so neither is briefly
# world-readable under a permissive umask.
try {
    New-VibePrivateTempFile $PlanFile
    New-VibePrivateTempFile "$PlanFile.Containerfile"
} catch {
    [Console]::Error.WriteLine("Error: $_")
    Exit-Launcher 1
}

$Runtime = ""
$Image = ""
# The launch's image dependency chain, comma separated (Issue #1059).
$KeepImages = ""
$WatchdogSeconds = ""
$EnsureDirs = [System.Collections.Generic.List[string]]::new()
$VolumeNames = [System.Collections.Generic.List[string]]::new()
# The volumes a disk reset may destroy (Issue #2216). Windows has no
# counterpart to the low-disk heal, so this is parsed and carried rather than
# acted on here - exactly as the claiming floor below is.
$ResettableVolumeNames = [System.Collections.Generic.List[string]]::new()
$InitArgs = [System.Collections.Generic.List[string]]::new()
$VolumeRemoveArgs = [System.Collections.Generic.List[string]]::new()
# The runtime's own "remove one image" verb (Issue #1956), used on a container
# that failed its toolchain self-check so the next launch rebuilds.
$ImageRemoveArgs = [System.Collections.Generic.List[string]]::new()
# Issue #732: the claiming floor rides the plan so both launchers and the
# worker agree on it. Windows has no counterpart to the low-disk heal, so the
# floor is acted on here only by the host build-cache reclaim (Issue #4498).
$ClaimFloorGb = ""
$ClaimFloorPercent = ""
$ClaimFloorOrigin = ""
$ExistsArgs = [System.Collections.Generic.List[string]]::new()
$BuildArgs = [System.Collections.Generic.List[string]]::new()
# The operator's private layer, built after the standard image (Issue #980).
# Empty for every deployment that configures no container_extension.
$ExtensionBuildArgs = [System.Collections.Generic.List[string]]::new()
$BuilderStopArgs = [System.Collections.Generic.List[string]]::new()
$BuilderAbsentPatterns = [System.Collections.Generic.List[string]]::new()
$RunArgs = [System.Collections.Generic.List[string]]::new()
# Egress sidecar (Issue #4047). Empty unless the plan says this runtime
# enforces it. A missing piece on an enforcing plan is a refusal.
$EgressEnforced = ""
$NetworkCreateArgs = [System.Collections.Generic.List[string]]::new()
$NetworkRemoveArgs = [System.Collections.Generic.List[string]]::new()
$NetworkConnectArgs = [System.Collections.Generic.List[string]]::new()
$ProxyRunArgs = [System.Collections.Generic.List[string]]::new()
$ProxyStopArgs = [System.Collections.Generic.List[string]]::new()
$ProxyName = ""
$ProxyBundle = ""
$script:EgressNetworkCreated = $false
$script:EgressProxyStarted = $false
$script:EgressProxyProcess = $null
$script:EgressProxyBundleFile = ""
$script:EgressProxyClientOut = ""
$script:EgressProxyClientErr = ""

try {
    # The plan resolves and validates the container runtime, computes the
    # content-derived image reference, and constructs the fixed
    # least-privilege mount set. A missing runtime, config file or credential
    # directory exits non-zero here with an actionable message (Issue #3234).
    #
    # --frozen + --lock fail closed on dependency drift (Issue #2896).
    #
    # The plan is written to a file rather than stdout because the worker's
    # console secret redaction (Issue #3661) would mangle a mount value that
    # looks like a credential; --allow-write is scoped to that file plus the
    # read-only config staging directory the plan mounts (Apple container
    # cannot mount a single file, so the command stages a copy there) plus the
    # credential staging directory for the selected provider token (Issue #5973).
    # The plan probes the Claude pool's budgets to pick the one token it stages
    # (Issue #5973); --allow-net names only api.anthropic.com.
    $ConfigStageDir = Join-Path $HomeDir_ ".vibe-coder/run-config"
    $CredentialStageDir = Join-Path $HomeDir_ ".vibe-coder/run-credentials"
    $plan = Invoke-HostCommand -FilePath $DenoCmd -Capture -ArgumentList @(
        "run",
        "--frozen", "--lock=$BaseDir/worker/deno/deno.lock",
        "--allow-env", "--allow-read", "--allow-run", "--allow-sys=hostname,systemMemoryInfo", "--allow-write=$PlanFile,$PlanFile.Containerfile,$ConfigStageDir,$CredentialStageDir",
        "--allow-net=api.anthropic.com",
        "$BaseDir/worker/deno/mod.ts", "container-launch-plan",
        "--base-dir", $BaseDir,
        "--container-name", $ContainerName,
        "--out", $PlanFile
    )
    # Both streams go to stderr so this launcher's stdout stays the worker's.
    if ($plan.StdOut) { [Console]::Error.Write($plan.StdOut) }
    if ($plan.StdErr) { [Console]::Error.Write($plan.StdErr) }
    if ($plan.ExitCode -ne 0) {
        [Console]::Error.WriteLine(
            "Error: cannot launch the Vibe Coder container (see above)")
        Exit-Launcher 1
    }

    # Read the NUL-delimited "key=value" plan into the argument lists it names.
    foreach ($token in [System.IO.File]::ReadAllText($PlanFile).Split([char]0)) {
        if ($token -eq "") { continue }
        $separator = $token.IndexOf("=")
        if ($separator -lt 0) {
            [Console]::Error.WriteLine("Error: malformed launch-plan token")
            Exit-Launcher 1
        }
        $key = $token.Substring(0, $separator)
        $value = $token.Substring($separator + 1)
        switch -CaseSensitive ($key) {
            "runtime" { $Runtime = $value }
            "image" { $Image = $value }
            "keep" { $KeepImages = $value }
            "name" { $ContainerName = $value }
            "watchdog" { $WatchdogSeconds = $value }
            "ensure" { $EnsureDirs.Add($value) }
            "volume" { $VolumeNames.Add($value) }
            "volume-resettable" { $ResettableVolumeNames.Add($value) }
            "init" { $InitArgs.Add($value) }
            "volume-remove" { $VolumeRemoveArgs.Add($value) }
            "image-remove" { $ImageRemoveArgs.Add($value) }
            "claim-floor-gb" { $ClaimFloorGb = $value }
            "claim-floor-percent" { $ClaimFloorPercent = $value }
            "claim-floor-origin" { $ClaimFloorOrigin = $value }
            "exists" { $ExistsArgs.Add($value) }
            "build" { $BuildArgs.Add($value) }
            "extension-build" { $ExtensionBuildArgs.Add($value) }
            "builder-stop" { $BuilderStopArgs.Add($value) }
            "builder-absent" { $BuilderAbsentPatterns.Add($value) }
            "egress-enforced" { $EgressEnforced = $value }
            "network-create" { $NetworkCreateArgs.Add($value) }
            "network-remove" { $NetworkRemoveArgs.Add($value) }
            "network-connect" { $NetworkConnectArgs.Add($value) }
            "proxy-run" { $ProxyRunArgs.Add($value) }
            "proxy-stop" { $ProxyStopArgs.Add($value) }
            "proxy-name" { $ProxyName = $value }
            "proxy-bundle" { $ProxyBundle = $value }
            "run" { $RunArgs.Add($value) }
            default {
                [Console]::Error.WriteLine(
                    "Error: unrecognised launch-plan key: $key")
                Exit-Launcher 1
            }
        }
    }
} finally {
    # The Apple supervisor consumes the same plan immediately before launch.
    if (-not ($EgressEnforced -eq "false" -and $ProxyName)) {
        Remove-Item -LiteralPath $PlanFile -Force -ErrorAction SilentlyContinue
    }
}

if (-not $Runtime -or -not $Image -or -not $KeepImages -or
    $RunArgs.Count -eq 0 -or
    $BuildArgs.Count -eq 0 -or $ExistsArgs.Count -eq 0 -or
    $VolumeNames.Count -eq 0 -or $InitArgs.Count -eq 0 -or
    $VolumeRemoveArgs.Count -eq 0 -or $ImageRemoveArgs.Count -eq 0) {
    [Console]::Error.WriteLine(
        "Error: incomplete container launch plan - refusing to launch")
    Exit-Launcher 1
}

# The watchdog deadline is what stops a wedged container blocking this launcher
# for ever (Issue #4173), so a plan without a usable one is a loud failure
# rather than a launch with no deadline at all.
if ($WatchdogSeconds -notmatch '^[1-9][0-9]*$') {
    [Console]::Error.WriteLine(
        "Error: launch plan carries no usable watchdog deadline (got " +
        "`"$WatchdogSeconds`") - refusing to launch")
    Exit-Launcher 1
}
# WaitForExit takes int32 milliseconds, so a deadline beyond ~24 days is
# clamped rather than overflowing into an immediate reap.
$WatchdogMs = [int][Math]::Min([double]$WatchdogSeconds * 1000, 2147483000)

# Exit status this launcher reports after reaping a wedged container - a named
# reason rather than a bare failure, and deliberately outside the runtime CLI's
# own 125/126/127 range. Kept in step with CONTAINER_WEDGED_EXIT_STATUS in
# worker/deno/lib/container_watchdog.ts by the launcher tests (Issue #4173).
$ContainerWedgedExitStatus = 87

# Only the read/write mounts are created here; a missing config file or
# credential directory already failed the plan above.
foreach ($dir in $EnsureDirs) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
}

# Pre-launch reaper (Issue #4173), before the image build so a leaked VM is not
# still holding the host's memory through it. Any `vibe-coder-*` container
# older than the watchdog deadline - or with no live launcher process behind it,
# which is how a wedge that outlived a host reboot is caught - is killed here.
# Best-effort by design: a reaper that cannot run says so and the launch
# continues, because a leaked container from a previous cycle must not stop
# this one.
$reaped = Invoke-HostCommand -FilePath $DenoCmd -Capture -ArgumentList @(
    "run",
    "--frozen", "--lock=$BaseDir/worker/deno/deno.lock",
    "--allow-env", "--allow-read", "--allow-write", "--allow-run",
    "$BaseDir/worker/deno/mod.ts", "container-reap",
    "--runtime", $Runtime,
    "--stale",
    "--max-age-seconds", $WatchdogSeconds,
    "--exclude", $ContainerName,
    "--refuse-live"
)
if ($reaped.StdOut) { [Console]::Error.Write($reaped.StdOut) }
if ($reaped.StdErr) { [Console]::Error.Write($reaped.StdErr) }
# One worker per host (Issue #26): the work volumes are per-host singletons,
# so a worker container somebody else is running stops this launch here,
# plainly, rather than in the runtime's storage-attachment error. Kept in
# step with ANOTHER_WORKER_RUNNING_EXIT in container_reap.ts.
#
# The status is carried out of the launcher unchanged (Issue #1056). It used
# to collapse to 1, which the outcome recorder reads as "a bootstrap, config
# or loop failure the worker reported itself" - a healthy host describing
# itself as a crashed one, and climbing the escalation ladder for behaving
# exactly as designed. Exiting on the reaper's own status lets the recorder
# recognise the condition and treat it as the non-failure it is.
$AnotherWorkerRunningExit = 4
if ($reaped.ExitCode -eq $AnotherWorkerRunningExit) {
    [Console]::Error.WriteLine(
        "[run.ps1] another worker is already running on this host - one worker per host; not launching (Issue #26)")
    Exit-Launcher $AnotherWorkerRunningExit
}
if ($reaped.ExitCode -ne 0) {
    [Console]::Error.WriteLine(
        "[run.ps1] warning: the pre-launch container reaper did not complete")
}

# Container egress probe (Issue #997), before the build and before the launch.
#
# GRQ-23 spent hours reporting `image_build` for a fault in its own routing:
# the build was simply the first thing to notice, 135 seconds into a `curl`,
# and the report sent every reader to an image that was never broken. One
# short container run answers it in seconds, against a literal address (never
# a name: the host bridge IS a resolver, so DNS succeeds while every packet
# past the gateway is dropped). The host is probed too, because that is what
# separates the three conditions:
#
#   container reaches it            -> carry on
#   container blocked, host reaches -> this host cannot route out of a
#                                      container: park, and tell a person once
#   both blocked                    -> the link is down: wait, escalate nothing
#
# Exit statuses kept in step with EGRESS_BLOCKED_EXIT and NETWORK_DOWN_EXIT in
# worker/deno/commands/container_egress_probe.ts, and with
# HOST_EGRESS_BLOCKED_EXIT_STATUS in worker/deno/lib/container_egress_probe.ts,
# by the launcher tests.
$EgressBlockedExit = 3
$EgressNetworkDownExit = 4
$HostEgressBlockedExitStatus = 88

<#
.SYNOPSIS
    Print what the probe found, on this launcher's own stderr (Issue #997).
.DESCRIPTION
    The evidence has two readers and only one of them reads the file. On a
    supervised host loop.ps1 sets VIBE_SUPERVISOR_RECORDS_OUTCOME, this
    launcher's own recorder returns immediately, and the supervisor records the
    outcome from the launch log it captures this launcher's output into — so
    anything written only to $EgressLog never reaches the escalation, and the
    network-unavailable marker never reaches the classifier that keeps a link
    outage off the failure ladder (Issue #949).
#>
function Write-EgressEvidence {
    $text = ""
    if (Test-Path -LiteralPath $EgressLog) {
        $text = (Get-Content -LiteralPath $EgressLog -Raw -ErrorAction SilentlyContinue)
    }
    if ($text) {
        [Console]::Error.Write($text)
        if (-not $text.EndsWith("`n")) { [Console]::Error.WriteLine("") }
    } else {
        [Console]::Error.WriteLine(
            "[run.ps1] warning: the egress probe wrote no evidence to $EgressLog - the report will name the fault with no cause attached")
    }
}

$EgressLog = Join-Path ([System.IO.Path]::GetTempPath()) `
    ("vibe-egress-" + [System.Guid]::NewGuid().ToString("N") + ".log")
# Issue #3057: owner-only before container-egress-probe's first write.
New-VibePrivateTempFile $EgressLog
$egress = Invoke-HostCommand -FilePath $DenoCmd -Capture -ArgumentList @(
    "run",
    "--frozen", "--lock=$BaseDir/worker/deno/deno.lock",
    "--allow-env", "--allow-read", "--allow-run", "--allow-net",
    "--allow-write=$EgressLog",
    "$BaseDir/worker/deno/mod.ts", "container-egress-probe",
    "--runtime", $Runtime,
    "--base-dir", $BaseDir,
    "--image", $Image,
    "--name", "$($ContainerName)-egress",
    "--out", $EgressLog
)
if ($egress.StdOut) { [Console]::Error.Write($egress.StdOut) }
if ($egress.StdErr) { [Console]::Error.Write($egress.StdErr) }
if ($egress.ExitCode -eq $EgressBlockedExit) {
    # Parked, not retried: the reject route is host networking state a
    # non-root process cannot change, so rebuilding an image that is fine
    # would burn minutes per cycle for ever. The phase marker is what stops
    # the outcome recorder attributing this to the build.
    Write-LaunchPhase "container_egress"
    Write-EgressEvidence
    [Console]::Error.WriteLine(
        "[run.ps1] parking this host: a container cannot reach the network while the host itself can - this is host networking, not the image build (Issue #997); see the hop table above")
    Write-RunCoreLog "container-egress-probe: parked - container_egress_blocked; a container cannot reach the network while the host can (Issue #997)"
    $EvidenceLog = $EgressLog
    Exit-Launcher $HostEgressBlockedExitStatus
} elseif ($egress.ExitCode -eq $EgressNetworkDownExit) {
    # The host cannot reach it either, so there is nothing here for a person
    # to fix. The probe's evidence carries the network-unavailable marker,
    # which is what keeps this off the failure ladder (Issue #949).
    Write-EgressEvidence
    [Console]::Error.WriteLine(
        "[run.ps1] the network is unreachable from this host as well as from a container - not building; the next cycle retries (Issue #997)")
    Write-RunCoreLog "container-egress-probe: the network is unreachable from the host too - waiting at the base cadence, escalating nothing (Issues #949, #997)"
    $EvidenceLog = $EgressLog
    Exit-Launcher 1
} elseif ($egress.ExitCode -ne 0) {
    [Console]::Error.WriteLine(
        "[run.ps1] warning: the container egress probe did not complete (status $($egress.ExitCode)) - launching anyway")
    Write-RunCoreLog "container-egress-probe: did not complete (status $($egress.ExitCode)) - launching anyway"
}

# Exit status container-build-heal reports for a build failure it does not
# cover, as opposed to 0 (healed - retry) or any other status (the heal itself
# failed). Kept in step with BUILD_NOT_HEALABLE_EXIT in
# worker/deno/commands/container_build_heal.ts by the launcher tests.
$BuildNotHealableExit = 3

# Longest one image build may take; run.sh explains why it is bounded.
$ImageBuildTimeoutSeconds = 3600
if ($env:VIBE_IMAGE_BUILD_TIMEOUT_SECONDS -match '^[1-9][0-9]{0,5}$') {
    $ImageBuildTimeoutSeconds = [int]$env:VIBE_IMAGE_BUILD_TIMEOUT_SECONDS
}
$BuildTimedOut = $false

<#
.SYNOPSIS
    Build the image, capturing its output for the builder heal.
.DESCRIPTION
    The output is captured rather than inherited so container-build-heal can
    classify a failure from the build's own diagnostics (Issue #4441); it is
    written straight back out to stderr, so nothing is lost from the host log.

    The argument list defaults to the standard image's build; the operator's
    private layer (Issue #980) passes its own and is reported the same way.
.OUTPUTS
    The build's exit status.
#>
function Invoke-ImageBuild {
    param(
        [Parameter(Mandatory = $true)][string] $LogPath,
        [System.Collections.Generic.List[string]] $ArgumentList = $BuildArgs
    )

    $build = Invoke-HostCommand -FilePath $Runtime -ArgumentList $ArgumentList -Capture `
        -TimeoutSeconds $ImageBuildTimeoutSeconds
    $script:BuildTimedOut = $build.TimedOut
    $text = "$($build.StdOut)$($build.StdErr)"
    if ($build.TimedOut) {
        $text += "`n[run.ps1] the image build did not finish within " +
            "$($ImageBuildTimeoutSeconds)s and was stopped`n"
        Write-RunCoreLog "container-build: $Image build stopped after $($ImageBuildTimeoutSeconds)s without finishing"
    }
    [System.IO.File]::WriteAllText($LogPath, $text)
    if ($text) { [Console]::Error.Write($text) }
    # 124 is what run.sh's bound reports; a killed process has no status of
    # its own that every platform agrees on.
    if ($build.TimedOut) { return 124 }
    return $build.ExitCode
}

<#
.SYNOPSIS
    Classify a failed build and restart the runtime's builder when it is the
    builder's storage that failed (Issue #4441).
.OUTPUTS
    0 healed (retry the build), 3 not a healable failure, anything else the
    heal itself failed.
#>
function Invoke-BuildHeal {
    param(
        [Parameter(Mandatory = $true)][string] $LogPath,
        [Parameter(Mandatory = $true)][int] $Attempt
    )

    $timedOutArgs = @()
    if ($BuildTimedOut) { $timedOutArgs = @("--timed-out") }
    $healed = Invoke-HostCommand -FilePath $DenoCmd -Capture -ArgumentList (@(
        "run",
        "--frozen", "--lock=$BaseDir/worker/deno/deno.lock",
        "--allow-env", "--allow-read", "--allow-run",
        "$BaseDir/worker/deno/mod.ts", "container-build-heal",
        "--runtime", $Runtime,
        "--log", $LogPath,
        "--attempt", "$Attempt"
    ) + $timedOutArgs)
    # Kept as well as streamed (Issue #1019): when the heal itself fails, what
    # it said is the whole account of why, and the launcher used to keep only
    # the status it exited with.
    if (-not $HealLog) {
        $script:HealLog = Join-Path ([System.IO.Path]::GetTempPath()) `
            ("vibe-heal-" + [System.Guid]::NewGuid().ToString("N") + ".log")
        # Issue #3057: owner-only before the WriteAllText below.
        New-VibePrivateTempFile $script:HealLog
    }
    $text = "$($healed.StdOut)$($healed.StdErr)"
    [System.IO.File]::WriteAllText($HealLog, $text)
    if ($text) { [Console]::Error.Write($text) }
    return $healed.ExitCode
}

# Content-derived identity: a changed container definition is a different
# reference, so an absent reference is exactly the rebuild signal (#4062).
$present = Invoke-HostCommand -FilePath $Runtime -ArgumentList $ExistsArgs -Capture
if ($present.ExitCode -ne 0) {
    [Console]::Error.WriteLine("[run.ps1] building $Image")
    Write-LaunchPhase "image_build"
    $BuildLog = Join-Path ([System.IO.Path]::GetTempPath()) `
        ("vibe-build-" + [System.Guid]::NewGuid().ToString("N") + ".log")
    # Issue #3057: owner-only before Invoke-ImageBuild's WriteAllText.
    New-VibePrivateTempFile $BuildLog
    try {
        $buildStatus = Invoke-ImageBuild -LogPath $BuildLog
        # Set once the build's own output has reached run_core.log, so the
        # failing exit below records it exactly once (Issue #1019).
        $buildOutputRecorded = $false

        # Builder self-heal (Issue #4441). A build that ran the builder's
        # store out of space leaves it unusable until it is restarted, and
        # every later launch then fails before it builds anything. Exactly one
        # heal and one retry per launch: a build that failed for its own
        # reasons still fails here, exactly as it always has.
        if ($buildStatus -ne 0) {
            $healStatus = Invoke-BuildHeal -LogPath $BuildLog -Attempt 1
            if ($healStatus -eq 0) {
                [Console]::Error.WriteLine(
                    "[run.ps1] retrying the build of $Image after a builder restart (Issue #4441)")
                Write-RunCoreLog "container-build-heal: builder restarted after a builder failure - retrying $Image"
                $buildStatus = Invoke-ImageBuild -LogPath $BuildLog
                if ($buildStatus -eq 0) {
                    Write-RunCoreLog "container-build-heal: retry of $Image succeeded"
                } else {
                    # A second failure in the same launch escalates to a
                    # builder recreate, so the next launch starts clean. This
                    # launch still fails - it never loops.
                    Write-RunCoreLog "container-build-heal: retry of $Image failed (status $buildStatus) - recreating the builder"
                    if ((Invoke-BuildHeal -LogPath $BuildLog -Attempt 2) -ne 0) {
                        [Console]::Error.WriteLine(
                            "[run.ps1] warning: could not recreate the $Runtime builder")
                    }
                }
            } elseif ($healStatus -eq $BuildNotHealableExit) {
                # Classifying the failure as not-healable is the right
                # decision; logging the classification *instead of* the
                # evidence is what left an operator reproducing by hand a
                # failure the machine had already observed (Issue #1019).
                Write-BuildFailureEvidence `
                    -Message "container-build-heal: $Image build failed for a reason the builder heal does not cover" `
                    -Source $BuildLog -Label "build output"
                $buildOutputRecorded = $true
            } else {
                # The heal's own output, for the same reason: a status code
                # says which step failed and nothing about what it found.
                Write-BuildFailureEvidence `
                    -Message "container-build-heal: could not heal the $Runtime builder (status $healStatus)" `
                    -Source $HealLog -Label "heal output"
            }
        }

        if ($buildStatus -ne 0) {
            [Console]::Error.WriteLine("Error: failed to build $Image")
            if (-not $buildOutputRecorded) {
                Write-BuildFailureEvidence `
                    -Message "container-build: $Image build failed (status $buildStatus)" `
                    -Source $BuildLog -Label "build output"
            }
            # The build's own diagnostics are the only account of why this host
            # cannot reconstruct its environment, so the escalation carries
            # them (Issue #709) - and the heal's alongside them, which the
            # auto-filed image_build issues used to reduce to a status code
            # (Issue #1019). Exit-Launcher records the outcome before it
            # exits, so the log is still there when the recorder reads it.
            # An empty capture is appended as nothing at all, exactly as
            # run.sh's `[[ -s ]]` guard does: a bare heading with no output
            # under it would read as evidence and carry none.
            if ($HealLog -and (Test-Path -LiteralPath $HealLog) -and
                (Get-Item -LiteralPath $HealLog).Length -gt 0) {
                try {
                    Add-Content -LiteralPath $BuildLog -ErrorAction Stop `
                        -Value ("`n--- container-build-heal output ---`n" +
                            [System.IO.File]::ReadAllText($HealLog))
                } catch {
                    # Best-effort: the build's own output still stands.
                }
            }
            $EvidenceLog = $BuildLog
            Exit-Launcher $buildStatus
        }

        # The operator's private layer (Issue #980), built FROM the standard
        # image the step above just produced. It is reached only when that
        # build succeeded - a `FROM` naming a tag that does not exist cannot
        # build - and a deployment that configures no extension carries no
        # arguments here at all.
        if ($ExtensionBuildArgs.Count -gt 0) {
            [Console]::Error.WriteLine(
                "[run.ps1] building the container extension for $Image")
            $extensionStatus = Invoke-ImageBuild -LogPath $BuildLog `
                -ArgumentList $ExtensionBuildArgs
            # A build that never returned gets the same one heal and one retry.
            if ($BuildTimedOut -and
                (Invoke-BuildHeal -LogPath $BuildLog -Attempt 1) -eq 0) {
                $extensionStatus = Invoke-ImageBuild -LogPath $BuildLog `
                    -ArgumentList $ExtensionBuildArgs
            }
            if ($extensionStatus -ne 0) {
                [Console]::Error.WriteLine(
                    "Error: failed to build the container extension for $Image")
                $EvidenceLog = $BuildLog
                Exit-Launcher $extensionStatus
            }
        }
    } finally {
        Remove-Item -LiteralPath $BuildLog -Force -ErrorAction SilentlyContinue
    }
}

# Prune the tags this reference superseded (Issue #4162). The content-derived
# tag rebuilds on every container-definition change and nothing used to delete
# the tag it replaced, so each merged change to container/ leaked a
# multi-gigabyte image until the disk filled. $Image is the only reference a
# future launch of this checkout can use, so every other vibe-coder tag goes - a
# rollback rebuilds from the builder cache, which is deliberately left alone.
# $KeepImages is the plan's whole image dependency chain, not just $Image: a
# deployment with a private extension layer runs an image built FROM the
# standard one, and keeping only the leaf untagged that base on every launch
# (Issue #1059). Runs on every launch, not only after a build, so a host
# already carrying a backlog reclaims it now. Best-effort by design: a prune
# that cannot run says so and the launch continues, because reclaiming disk
# must never block the worker.
$pruned = Invoke-HostCommand -FilePath $DenoCmd -Capture -ArgumentList @(
    "run",
    "--frozen", "--lock=$BaseDir/worker/deno/deno.lock",
    "--allow-env", "--allow-read", "--allow-run",
    "$BaseDir/worker/deno/mod.ts", "container-image-prune",
    "--runtime", $Runtime,
    "--keep", $KeepImages
)
if ($pruned.StdOut) { [Console]::Error.Write($pruned.StdOut) }
if ($pruned.StdErr) { [Console]::Error.Write($pruned.StdErr) }
if ($pruned.ExitCode -ne 0) {
    [Console]::Error.WriteLine(
        "[run.ps1] warning: could not prune superseded $Image tags")
}

# Reclaim the host container store (Issue #227): leaked `vibe-test-*`
# volumes, dangling image layers, and the stopped builder when the store is
# short of room. Mirrors run.sh; best-effort, never blocks a launch.
$storePruned = Invoke-HostCommand -FilePath $DenoCmd -Capture -ArgumentList @(
    "run",
    "--frozen", "--lock=$BaseDir/worker/deno/deno.lock",
    "--allow-env", "--allow-read", "--allow-run",
    "$BaseDir/worker/deno/mod.ts", "container-store-prune",
    "--runtime", $Runtime
)
if ($storePruned.StdOut) { [Console]::Error.Write($storePruned.StdOut) }
if ($storePruned.StdErr) { [Console]::Error.Write($storePruned.StdErr) }
if ($storePruned.ExitCode -ne 0) {
    [Console]::Error.WriteLine(
        "[run.ps1] warning: could not reclaim the $Runtime store")
}

# Stop the runtime's persistent build helper (Issue #4331). The plan carries
# the arguments only for runtimes that keep one running after a build
# (Apple container's builder VM); Docker and Podman - what run.ps1 launches -
# supply none, so this is normally a no-op here and exists for plan parity
# with run.sh.
#
# Runs after the store prune, which deletes the builder outright when the
# host is below the floor, and "nothing to stop" is success (Issue #492):
# the builder only exists after a build, so most launches find none. A stop
# that fails for any other reason warns with the runtime's own explanation.
if ($BuilderStopArgs.Count -gt 0) {
    $builderStop = Invoke-HostCommand -FilePath $Runtime -Capture -ArgumentList $BuilderStopArgs
    if ($builderStop.ExitCode -ne 0) {
        $stopDetail = ($builderStop.StdErr -replace "\s+", " ").Trim()
        $absent = $false
        foreach ($pattern in $BuilderAbsentPatterns) {
            if ($pattern -and $stopDetail.ToLowerInvariant().Contains($pattern.ToLowerInvariant())) {
                $absent = $true
                break
            }
        }
        if ($absent) {
            Write-RunCoreLog "builder-stop: no $Runtime builder to stop"
        } else {
            if (-not $stopDetail) { $stopDetail = "no explanation given" }
            [Console]::Error.WriteLine(
                "[run.ps1] warning: could not stop the $Runtime builder helper: $stopDetail")
            Write-RunCoreLog "builder-stop: failed: $stopDetail"
        }
    }
}

# Work-volume preparation (Issue #710). Everything from here to the launch
# below drives the container runtime - `volume create`, and the ownership init,
# which is itself a `run`. Those failures used to reach the supervisor still
# carrying the `runtime_detection` marker written on this script's first page,
# so an init container that never started (the runtime's own 125) was reported
# as a runtime-detection failure. The marker now names the phase the launcher
# is really in. Mirrors run.sh.
Write-LaunchPhase "volume_init"

# Named volumes (Issue #4186): the work dir and its approval-state sibling
# live on runtime-managed volumes, not host directories. `volume inspect` /
# `volume create` are spelled identically on Docker and Podman; removal is
# not (Apple `container` says `volume delete`), so the plan carries that verb
# too (Issue #731). The plan
# supplies the names. The ownership init runs on every launch - an idempotent
# root chown of the mount roots, so a first launch that dies between create
# and chown heals on the next one.
foreach ($volume in $VolumeNames) {
    $inspected = Invoke-HostCommand -FilePath $Runtime `
        -ArgumentList @("volume", "inspect", $volume) -Capture
    if ($inspected.ExitCode -ne 0) {
        [Console]::Error.WriteLine("[run.ps1] creating volume $volume")
        $created = Invoke-HostCommand -FilePath $Runtime `
            -ArgumentList @("volume", "create", $volume) -Capture
        if ($created.ExitCode -ne 0) {
            [Console]::Error.WriteLine("Error: failed to create volume $volume")
            Exit-Launcher $created.ExitCode
        }
    }
}
$initialised = Invoke-HostCommand -FilePath $Runtime -ArgumentList $InitArgs -Capture
if ($initialised.ExitCode -eq 3) {
    # Issue #229: the init names volumes it could not repair; recreate them
    # (clones are disposable) and run the init once more. Docker/Podman
    # bind-mount host directories, so this is plan parity with run.sh.
    $recreated = $false
    foreach ($line in ($initialised.StdOut -split "`n")) {
        if ($line -notmatch '^VOLUME_UNREPAIRABLE (.+)$') { continue }
        $target = $Matches[1].Trim()
        $volume = $null
        foreach ($candidate in $VolumeNames) {
            if ($InitArgs -contains "$($candidate):$target") { $volume = $candidate }
        }
        if (-not $volume) { continue }
        [Console]::Error.WriteLine("[run.ps1] recreating volume $volume - filesystem unrepairable (Issue #229)")
        # The removal verb is the runtime's, from the plan, never this
        # script's guess (Issue #731) — and a removal that fails is reported
        # rather than followed by a create that is certain to fail on a name
        # that is still taken.
        $removed = Invoke-HostCommand -FilePath $Runtime `
            -ArgumentList ($VolumeRemoveArgs + $volume) -Capture
        if ($removed.ExitCode -ne 0) {
            [Console]::Error.WriteLine(
                "[run.ps1] could not remove volume $volume - " +
                $(if ($removed.StdErr) { $removed.StdErr.Trim() }
                    else { "no explanation given" }))
            continue
        }
        $created = Invoke-HostCommand -FilePath $Runtime `
            -ArgumentList @("volume", "create", $volume) -Capture
        if ($created.ExitCode -ne 0) {
            [Console]::Error.WriteLine(
                "[run.ps1] could not create volume $volume - " +
                $(if ($created.StdErr) { $created.StdErr.Trim() }
                    else { "no explanation given" }))
            continue
        }
        $recreated = $true
    }
    if ($recreated) {
        $initialised = Invoke-HostCommand -FilePath $Runtime -ArgumentList $InitArgs -Capture
    }
}
if ($initialised.ExitCode -ne 0) {
    [Console]::Error.WriteLine(
        "Error: the volume init failed (Issues #4186, #229)")
    Exit-Launcher $initialised.ExitCode
}
# Issue #478 (the `VOLUME_TRIM_REFUSED` self-heal) has no counterpart here on
# purpose: it exists for the Apple container runtime, which mounts a named
# volume as a thin-provisioned ext4 image and refuses FITRIM on it. Docker and
# Podman - the runtimes this launcher drives - bind-mount a host directory, so
# volume-init's block-device branch never runs and no refusal is ever
# reported. Should one be, run.sh is the launcher to mirror. The host build-
# cache reclaim (Issue #4498) is the counterpart that does exist here, below.

# Host build-cache reclaim (Issue #4498). Mirrors run.sh's reclaim_host_caches:
# a host short of its claiming floor - the larger of ClaimFloorGb and
# ClaimFloorPercent of the drive - plus the cargo build headroom (Issue #4540,
# EPHEMERAL_CARGO_HEADROOM_BYTES in worker/deno/lib/heavy_build_gate.ts) first
# asks reclaim-host-caches to remove the regenerable build caches that are
# old, unused and tagged CACHEDIR.TAG. It runs on every launch (Issue #5744):
# a drive with room gets the command's routine sweep, which removes only caches
# idle past host_cache_reclaim_routine_age_hours, and the command alone judges
# the floor plus the cargo build headroom. Its
# lines go to the console and run_core.log; a failed reclaim is said loudly and
# the launch carries on, because a host that cannot reclaim must still run and
# report. The hard floor below re-measures the drive, so it judges what the
# reclaim left behind.
$cacheFloorGb = 20
if ($ClaimFloorGb -match '^\d+$') { $cacheFloorGb = [int]$ClaimFloorGb }
$cacheFloorPercent = 10
if ($ClaimFloorPercent -match '^\d+$' -and [int]$ClaimFloorPercent -le 100) {
    $cacheFloorPercent = [int]$ClaimFloorPercent
}
try {
    $cacheDriveRoot = [System.IO.Path]::GetPathRoot((Resolve-Path $HOME).Path)
    $cacheDrive = [System.IO.DriveInfo]::new($cacheDriveRoot)
    $cacheFreeBytes = [int64]$cacheDrive.AvailableFreeSpace
    $cacheTotalBytes = [int64]$cacheDrive.TotalSize
    $cacheByPercent = [int64][math]::Floor($cacheTotalBytes * $cacheFloorPercent / 100)
    $cacheFloorBytes = [math]::Max([int64]$cacheFloorGb * 1GB, $cacheByPercent)
    $cacheFreeKb = [int64][math]::Floor($cacheFreeBytes / 1KB)
    $cacheFloorKb = [int64][math]::Floor($cacheFloorBytes / 1KB)
    $reclaim = Invoke-HostCommand -FilePath $DenoCmd -Capture -ArgumentList @(
        "run",
        "--frozen", "--lock=$BaseDir/worker/deno/deno.lock",
        "--allow-env", "--allow-read", "--allow-write", "--allow-run",
        "$BaseDir/worker/deno/mod.ts", "reclaim-host-caches",
        "--base-dir", $BaseDir,
        "--free-kb", "$cacheFreeKb",
        "--floor-kb", "$cacheFloorKb",
        "--disk-path", $cacheDriveRoot,
        "--protect", $BaseDir
    )
    foreach ($line in ($reclaim.StdOut -split "`r?`n")) {
        if ($line -eq "") { continue }
        [Console]::Error.WriteLine($line)
        Write-RunCoreLog $line
    }
    if ($reclaim.StdErr) { [Console]::Error.Write($reclaim.StdErr) }
    if ($reclaim.ExitCode -ne 0) {
        $failed = "[HOST_CACHE_RECLAIM] failed - reclaim-host-caches exited $($reclaim.ExitCode); the launch carries on without the host cache reclaim (Issue #4498)"
        [Console]::Error.WriteLine("[run.ps1] $failed")
        Write-RunCoreLog $failed
    }
} catch {
    $failed = "[HOST_CACHE_RECLAIM] failed - reclaim-host-caches could not be run: $_; the launch carries on (Issue #4498)"
    [Console]::Error.WriteLine("[run.ps1] $failed")
    Write-RunCoreLog $failed
}

# Hard free-disk floor (Issue #226). Mirrors run.sh: a host whose drive is
# below the floor must not start a worker that would fill it. Best-effort
# measurement; an unreadable drive does not block the launch.
#
# The gate runs AFTER the volume init (Issue #384), because the init is what
# trims the work volume and that trim is the only thing that returns the
# guest's freed blocks to the host. Gating first made the floor unreachable
# by construction: a host below it refused the launch and the volume was
# never trimmed.
$diskHardFloorGb = 5
if ($env:VIBE_HOST_DISK_HARD_FLOOR_GB -match '^\d+$') {
    $diskHardFloorGb = [int]$env:VIBE_HOST_DISK_HARD_FLOOR_GB
}
try {
    $driveRoot = [System.IO.Path]::GetPathRoot((Resolve-Path $HOME).Path)
    $freeBytes = ([System.IO.DriveInfo]::new($driveRoot)).AvailableFreeSpace
    if ($freeBytes -lt ($diskHardFloorGb * 1GB)) {
        [Console]::Error.WriteLine(
            "[run.ps1] refusing to launch: $driveRoot has $([math]::Round($freeBytes / 1MB)) MB free, below the $diskHardFloorGb GB hard floor (Issue #226)")
        # What used the space, for the retained record (Issue #6114). Mirrors
        # run.sh: the launch is already refused, the command bounds itself, and
        # a reading that fails is logged as unknown.
        $storeUse = "images=unknown containers=unknown volumes=unknown"
        try {
            $storeRead = Invoke-HostCommand -FilePath $DenoCmd -Capture -ArgumentList @(
                "run",
                "--frozen", "--lock=$BaseDir/worker/deno/deno.lock",
                "--allow-env", "--allow-read", "--allow-run",
                "$BaseDir/worker/deno/mod.ts", "container-store-usage",
                "--runtime", $Runtime
            )
            if ("$($storeRead.StdOut)".Trim() -match '^images=(\d+|unknown) containers=(\d+|unknown) volumes=(\d+|unknown)$') {
                $storeUse = $Matches[0]
            }
        } catch {
            [Console]::Error.WriteLine("[run.ps1] warning: could not measure the container store: $_")
        }
        Write-RunCoreLog "container-store at refusal: $storeUse (bytes)"
        exit 1
    }
} catch {
    [Console]::Error.WriteLine("[run.ps1] warning: could not measure free disk: $_")
}

Write-LaunchPhase "container_run"

# How long the capture is given to drain once the client has exited, before it
# is quoted as far as it got. Seconds, because end-of-file arrives with the
# client's last write; the bound is only there so a runtime helper still
# holding the pipe cannot stall this launcher.
$RunDrainSeconds = 10

# How long each read of the client's stderr is waited on before the pump looks
# up: short enough that the client's exit and the watchdog deadline are both
# noticed promptly, long enough that an idle container costs nothing.
$RunPumpPollMs = 250

<#
.SYNOPSIS
    Wait for the runtime client, copying its stderr to the console and to the
    capture as it arrives (Issue #720).

.DESCRIPTION
    The Windows counterpart of run.sh's tee (Issue #711). A container_start
    escalation filed from a Windows host used to name the phase and the exit
    status and nothing about why, because the client's stderr was inherited by
    the console and kept nowhere.

    The copy is driven from this thread rather than from a background reader:
    `Register-ObjectEvent` handlers do not run while the runspace is blocked in
    `WaitForExit`, so an event-based tee would hold the container's output back
    until the run ended, and `ReadToEnd` would deadlock a long run outright.
    Reading in bounded slices keeps the output live AND keeps the watchdog
    deadline enforced, because the pump is what the launcher waits in.

    Bytes, not lines: the console gets exactly what the client wrote, when it
    wrote it, so a progress line without a trailing newline is not held back.

.PARAMETER Process
    The runtime client, started with its standard error redirected.

.PARAMETER Capture
    Open stream the copy is written to. Closed before this returns, so the
    outcome recorder can read the file behind it.

.PARAMETER DeadlineMs
    The watchdog deadline, in milliseconds.

.OUTPUTS
    True when the client exited within the deadline, false when it did not -
    the wedge the caller reaps.
#>
function Wait-ContainerExit {
    param(
        [Parameter(Mandatory = $true)][System.Diagnostics.Process] $Process,
        [Parameter(Mandatory = $true)][System.IO.Stream] $Capture,
        [Parameter(Mandatory = $true)][int] $DeadlineMs
    )

    # Never disposed: this is the launcher's own stderr handle, and closing it
    # would take the console away from everything that reports after the run.
    $console = [Console]::OpenStandardError()
    $source = $Process.StandardError.BaseStream
    $buffer = [byte[]]::new(8192)
    $elapsed = [System.Diagnostics.Stopwatch]::StartNew()
    $sinceExit = $null
    $pending = $null
    $truncated = $false

    try {
        while ($true) {
            # Wall-clock, and tested before anything is read: the deadline is
            # how long the client may run, not how long it may stay quiet. A
            # container writing steadily must not be able to postpone its own
            # reaping - that is the wedge this watchdog exists to end (Issue
            # #4173). The copy stops here; the reaper's own report is what the
            # wedge is then documented by.
            if (-not $Process.HasExited -and
                $elapsed.ElapsedMilliseconds -ge $DeadlineMs) {
                break
            }

            if ($null -eq $pending) {
                $pending = $source.ReadAsync($buffer, 0, $buffer.Length)
            }
            # -1 means "nothing arrived in this slice"; 0 means end of stream.
            $read = -1
            try {
                if ($pending.Wait($RunPumpPollMs)) {
                    $read = $pending.Result
                    $pending = $null
                }
            } catch {
                # The stream ended in a way this launcher did not choose. Said
                # aloud rather than swallowed: the capture stops mid-refusal,
                # and evidence that ends early must not read as evidence that
                # ended.
                [Console]::Error.WriteLine(
                    "[run.ps1] warning: the container's stderr could not be " +
                    "read to the end ($($_.Exception.Message)) - the " +
                    "captured evidence is incomplete (Issue #720)")
                $read = 0
                $pending = $null
            }

            if ($read -eq 0) { break }
            if ($read -gt 0) {
                # Flushed per slice: evidence half-held in a buffer is evidence
                # a killed launcher never wrote.
                $console.Write($buffer, 0, $read)
                $console.Flush()
                $Capture.Write($buffer, 0, $read)
                $Capture.Flush()
            }

            if ($Process.HasExited) {
                # The client is gone but its stderr is still open, which means
                # a runtime helper inherited it. Bounded, so that helper cannot
                # become the wedge the watchdog exists to end.
                if ($null -eq $sinceExit) {
                    $sinceExit = [System.Diagnostics.Stopwatch]::StartNew()
                }
                if ($sinceExit.Elapsed.TotalSeconds -ge $RunDrainSeconds) {
                    $truncated = $true
                    break
                }
            }
        }
    } finally {
        $Capture.Dispose()
    }

    if ($truncated) {
        [Console]::Error.WriteLine(
            "[run.ps1] warning: the container's stderr was still being " +
            "written ${RunDrainSeconds}s after the client exited - the " +
            "captured evidence is incomplete (Issue #720)")
    }

    $remaining = [int][Math]::Max(
        0, [double]$DeadlineMs - $elapsed.ElapsedMilliseconds)
    return $Process.WaitForExit($remaining)
}

# Capture the client's stderr while it still reaches the console (Issue #720).
# Opened before the container starts, because a capture armed after the launch
# would miss the refusal it exists to record. A host that cannot open one
# launches without it and says so: evidence is what a failure would be reported
# with, and the worker run itself is what the host is for - so an unwritable
# temporary directory costs the report its cause, never the run.
$RunCapture = $null
try {
    $captureCandidate = Join-Path ([System.IO.Path]::GetTempPath()) `
        ("vibe-run-" + [System.Guid]::NewGuid().ToString("N") + ".log")
    # Issue #3057: owner-only before the capture is opened; on non-Windows
    # the file already exists afterwards, so it is opened rather than
    # created anew.
    if ($script:VibeIsWindows) {
        $RunCapture = [System.IO.File]::Open(
            $captureCandidate,
            [System.IO.FileMode]::CreateNew,
            [System.IO.FileAccess]::Write,
            [System.IO.FileShare]::ReadWrite)
    } else {
        New-VibePrivateTempFile $captureCandidate
        $RunCapture = [System.IO.File]::Open(
            $captureCandidate,
            [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::Write,
            [System.IO.FileShare]::ReadWrite)
    }
    $RunLog = $captureCandidate
} catch {
    [Console]::Error.WriteLine(
        "[run.ps1] warning: could not open a capture for the container's " +
        "stderr ($($_.Exception.Message)) - a refused container start will " +
        "be reported without the runtime's own explanation (Issue #720)")
}

# Start the container rather than waiting on it blindly, so this launcher
# survives to report the container's exit status.
#
# Termination: on Windows a console control event (Ctrl+C, console close) is
# delivered by the OS to every process attached to this console - the runtime
# CLI included - so the CLI proxies the stop to the container and the Deno
# driver's graceful shutdown runs. The finally block below covers the other
# path, a stopped PowerShell pipeline, by stopping the container by name. A
# hard TerminateProcess (Task Scheduler "End task") runs no cleanup anywhere,
# which is why the container is started with --rm under a per-run name.
# The proxy has to be listening before the worker starts. A failure here
# exits non-zero and Exit-Launcher removes whatever was created. There is no
# fallback onto the runtime's open network (Issue #4047).
if ($EgressEnforced -eq "true") {
    Start-EgressSidecar
} elseif ($ProxyName) {
    $appleInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $appleInfo.FileName = $DenoCmd
    $appleInfo.UseShellExecute = $false
    foreach ($argument in @(
        "run", "--frozen", "--lock=$BaseDir/worker/deno/deno.lock",
        "--allow-env", "--allow-read", "--allow-write", "--allow-run", "--allow-net", "--allow-sys",
        "$BaseDir/worker/deno/apple_egress_launch_main.ts",
        $PlanFile, "$PlanFile.apple-ready", $LogDir_, "$PID"
    )) { [void]$appleInfo.ArgumentList.Add($argument) }
    $script:AppleEgressProcess = [System.Diagnostics.Process]::Start($appleInfo)
    for ($i = 0; $i -lt 1500; $i++) {
        if (Test-Path -LiteralPath "$PlanFile.apple-ready") { break }
        if ($script:AppleEgressProcess.HasExited) {
            [Console]::Error.WriteLine("Error: Apple egress setup failed; refusing to launch")
            Exit-Launcher 90
        }
        Start-Sleep -Milliseconds 200
    }
    if (-not (Test-Path -LiteralPath "$PlanFile.apple-ready")) {
        [Console]::Error.WriteLine("Error: Apple egress setup timed out; refusing to launch")
        Exit-Launcher 90
    }
    $RunArgs.Clear()
    $readyArgs = [System.IO.File]::ReadAllText("$PlanFile.apple-ready").Split([char]0)
    for ($i = 0; $i -lt $readyArgs.Length - 1; $i++) { $RunArgs.Add($readyArgs[$i]) }
}

$runInfo = [System.Diagnostics.ProcessStartInfo]::new()
$runInfo.FileName = $Runtime
foreach ($argument in $RunArgs) { [void]$runInfo.ArgumentList.Add($argument) }
foreach ($argument in $args) { [void]$runInfo.ArgumentList.Add([string]$argument) }
$runInfo.UseShellExecute = $false
$runInfo.RedirectStandardInput = $true
# Standard output stays inherited: it is the worker's own console and nothing
# reads it here. Only the stream a refused start explains itself on is
# redirected, and it is copied straight back out (Issue #720).
$runInfo.RedirectStandardError = $null -ne $RunCapture

$container = [System.Diagnostics.Process]::Start($runInfo)
$container.StandardInput.Close()

$wedged = $false
try {
    # The outer watchdog (Issue #4173): the runtime client is waited on under
    # the plan's deadline instead of for ever, because a wedged container VM
    # leaves that client waiting on it indefinitely. With a capture open, the
    # wait happens inside the stderr pump so the console stays live (#720).
    $exitedInTime = if ($RunCapture) {
        Wait-ContainerExit -Process $container -Capture $RunCapture `
            -DeadlineMs $WatchdogMs
    } else {
        $container.WaitForExit($WatchdogMs)
    }
    if (-not $exitedInTime) {
        $wedged = $true
        [Console]::Error.WriteLine(
            "[run.ps1] watchdog: $ContainerName is still running after " +
            "${WatchdogSeconds}s - reaping it (Issue #4173)")

        $reap = Invoke-HostCommand -FilePath $DenoCmd -Capture -ArgumentList @(
            "run",
            "--frozen", "--lock=$BaseDir/worker/deno/deno.lock",
            "--allow-env", "--allow-read", "--allow-write", "--allow-run",
            "$BaseDir/worker/deno/mod.ts", "container-reap",
            "--runtime", $Runtime,
            "--name", $ContainerName,
            "--client-pid", "$($container.Id)",
            "--reason", "the launcher's ${WatchdogSeconds}s watchdog deadline expired"
        )
        if ($reap.StdOut) { [Console]::Error.Write($reap.StdOut) }
        if ($reap.StdErr) { [Console]::Error.Write($reap.StdErr) }
        if ($reap.ExitCode -ne 0) {
            [Console]::Error.WriteLine(
                "[run.ps1] warning: the container reaper did not clear " +
                $ContainerName)
        }

        # Last resort, whatever the reaper managed: the client must not outlive
        # its own reaping, or this launcher - and the scheduler slot behind it -
        # waits for ever, which is the failure this watchdog exists to end.
        if (-not $container.WaitForExit(60000)) {
            try {
                $container.Kill($true)
            } catch {
                [Console]::Error.WriteLine(
                    "[run.ps1] warning: could not kill the runtime client " +
                    "$($container.Id): $($_.Exception.Message)")
            }
            [void]$container.WaitForExit(30000)
        }
    }
} finally {
    # Best-effort by design: this covers the case where this launcher is
    # stopped and the runtime CLI is not.
    if (-not $container.HasExited) {
        Invoke-HostCommand -FilePath $Runtime -Capture `
            -ArgumentList @("stop", $ContainerName) | Out-Null
        # Bounded: a runtime that cannot stop its own container must not wedge
        # the scheduler slot for ever.
        [void]$container.WaitForExit(60000)
    }
}

if (-not $container.HasExited) {
    [Console]::Error.WriteLine(
        "Error: $Runtime could not stop container $ContainerName")
    Exit-Launcher 1
}

if ($wedged) {
    [Console]::Error.WriteLine(
        "Error: container $ContainerName wedged past the ${WatchdogSeconds}s " +
        "watchdog deadline and was reaped - exiting " +
        "$ContainerWedgedExitStatus so the next cycle runs (Issue #4173)")
    Exit-Launcher $ContainerWedgedExitStatus
}

# The image did not provide the toolchains the checkout pins (Issue #1956).
#
# The worker probes every toolchain `container/tools.json` pins before it
# claims anything, so this status means the run was refused rather than
# charged. The container named the toolchains on its own stderr, which the
# capture above holds, so the host log names them too - and the cached tag is
# removed, because the content-derived reference is exactly the rebuild signal
# the launch above reads (Issue #4062).
#
# Exactly one rebuild per reference: the tag is derived from the definition, so
# a rebuild produces the same tag, and a fault the rebuild cannot clear would
# otherwise have this launcher removing and rebuilding a multi-gigabyte image
# on every cycle for ever.
#
# Kept in step with TOOLCHAIN_SELFCHECK_EXIT_STATUS and
# TOOLCHAIN_SELFCHECK_FAILURE_MARKER in
# worker/deno/lib/toolchain_selfcheck.ts by the launcher tests.
$ToolchainSelfCheckExitStatus = 89
$ToolchainSelfCheckFailureMarker = "[TOOLCHAIN-SELFCHECK-FAILED]"
$ToolchainRebuildState = [Environment]::GetEnvironmentVariable(
    "VIBE_TOOLCHAIN_REBUILD_STATE")
if (-not $ToolchainRebuildState) {
    $ToolchainRebuildState = Join-Path $StateDir "toolchain-selfcheck-rebuild"
}

# Did this host already remove this reference over a failed self-check?
#
# An unreadable record reads as "no" deliberately: the bound it carries is a
# guard against a rebuild loop, and refusing the first removal because the
# record could not be read would leave a genuinely broken image in place.
function Test-ToolchainRebuildRecorded {
    param([Parameter(Mandatory = $true)][string] $Reference)

    try {
        if (-not (Test-Path -LiteralPath $ToolchainRebuildState)) { return $false }
        $recorded = (Get-Content -LiteralPath $ToolchainRebuildState -Raw).Trim()
        return $recorded -eq $Reference
    } catch {
        return $false
    }
}

$runStatus = $container.ExitCode
if ($runStatus -eq $ToolchainSelfCheckExitStatus) {
    $failedDetail = "a toolchain the container did not name"
    if ($RunLog -and (Test-Path -LiteralPath $RunLog)) {
        foreach ($line in (Get-Content -LiteralPath $RunLog)) {
            $index = $line.IndexOf($ToolchainSelfCheckFailureMarker)
            if ($index -lt 0) { continue }
            $ids = $line.Substring(
                $index + $ToolchainSelfCheckFailureMarker.Length).Trim()
            if ($ids) { $failedDetail = ($ids -split '\s+') -join ' ' }
        }
    }

    [Console]::Error.WriteLine(
        "[run.ps1] $Image failed its toolchain self-check ($failedDetail) - " +
        "the worker claimed nothing (Issue #1956)")
    Write-RunCoreLog ("toolchain-selfcheck: $Image does not provide " +
        "$failedDetail as pinned in container/tools.json - no issue was " +
        "claimed (Issue #1956)")

    if (Test-ToolchainRebuildRecorded -Reference $Image) {
        [Console]::Error.WriteLine(
            "[run.ps1] [TOOLCHAIN_SELFCHECK_UNRECOVERED] $Image still fails " +
            "the self-check after a rebuild - not removing it again " +
            "(Issue #1956)")
        Write-RunCoreLog ("[TOOLCHAIN_SELFCHECK_UNRECOVERED] $Image still " +
            "does not provide $failedDetail after a rebuild - the " +
            "definition, not the cached tag, is what is wrong (Issue #1956)")
    } else {
        $removedImage = Invoke-HostCommand -FilePath $Runtime `
            -ArgumentList ($ImageRemoveArgs + $Image) -Capture
        if ($removedImage.ExitCode -eq 0) {
            Write-RunCoreLog ("toolchain-selfcheck: removed $Image - the " +
                "next launch rebuilds it rather than reusing the cached tag " +
                "(Issue #1956)")
            try {
                New-Item -ItemType Directory -Force `
                    -Path (Split-Path -Parent $ToolchainRebuildState) | Out-Null
                Set-Content -LiteralPath $ToolchainRebuildState -Value $Image
            } catch {
                # Best-effort: an unrecorded removal costs the bound, never
                # the launch.
            }
        } else {
            # The runtime's own words are kept: a removal that failed for want
            # of a running container, or a reference another tag still holds,
            # is the whole account of why the next launch reuses this image.
            $removeDetail = if ($removedImage.StdErr) {
                $removedImage.StdErr.Trim()
            } elseif ($removedImage.StdOut) {
                $removedImage.StdOut.Trim()
            } else { "no explanation given" }
            [Console]::Error.WriteLine(
                "[run.ps1] warning: could not remove $Image ($removeDetail) - " +
                "the next launch will reuse the image that just failed its " +
                "self-check")
            Write-RunCoreLog ("toolchain-selfcheck: could not remove $Image" +
                ": $removeDetail - the next launch reuses the image that just " +
                "failed (Issue #1956)")
        }
    }
} elseif ($runStatus -eq 0 -and (Test-ToolchainRebuildRecorded -Reference $Image)) {
    # This reference ran clean, so it got past the self-check and the rebuild
    # worked: the record must not go on suppressing a removal for a later
    # fault. Only a CLEAN run clears it - a crashed worker, a refused container
    # start or a failed rebuild says nothing about the self-check, and clearing
    # on those would hand the rebuild loop back the cycle this bound took.
    Remove-Item -LiteralPath $ToolchainRebuildState -Force `
        -ErrorAction SilentlyContinue
}

# The egress self-check did not prove the policy (Issue #4048).
#
# The worker exits with this before it claims anything. The image stays: the
# fault is the network, not the cached tag, and removing it would rebuild a
# multi-gigabyte image that would fail the same check.
#
# Kept in step with EGRESS_SELFCHECK_EXIT_STATUS and
# EGRESS_SELFCHECK_FAILURE_MARKER in worker/deno/lib/egress_selfcheck.ts by
# the launcher tests.
$EgressSelfCheckExitStatus = 90
$EgressSelfCheckFailureMarker = "[EGRESS-SELFCHECK-FAILED]"
if ($runStatus -eq $EgressSelfCheckExitStatus) {
    [Console]::Error.WriteLine(
        "[run.ps1] egress self-check failed - the worker claimed nothing (Issue #4048)")
    Write-RunCoreLog ("egress-selfcheck: $EgressSelfCheckFailureMarker " +
        "the container's egress policy was not enforced - no issue was " +
        "claimed (Issue #4048)")
}

# A launch that failed hands this capture over as its evidence, whatever the
# status (Issue #1029).
#
# Issue #720 restricted it to the three statuses only the runtime client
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
if ($RunLog -and $runStatus -ne 0) {
    $EvidenceLog = $RunLog
}

Exit-Launcher $runStatus
