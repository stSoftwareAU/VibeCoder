# Host installation decisions live in the Python bootstrap helper.
param(
    [Parameter(Mandatory = $true)][string] $Checkout,
    [Parameter(Mandatory = $true)][string] $BinDirectory,
    # A launcher from before Issue #6238's Deno-free installer passes Deno's path during the launch that updates the checkout; remove once no host runs one.
    [Parameter(ValueFromRemainingArguments = $true)][object[]] $Ignored
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# rustup's default location may be missing from a scheduled task's PATH; append
# it so the caller's PATH still wins (PR #6321 review).
$cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } elseif ($HOME) { Join-Path $HOME '.cargo' } else { $null }
if ($cargoHome) {
    $env:PATH = $env:PATH + [IO.Path]::PathSeparator + (Join-Path $cargoHome 'bin')
}
# Interpreter discovery must not provision a runtime or merely print a dry run.
$env:PYTHON_MANAGER_AUTOMATIC_INSTALL = 'false'
foreach ($name in @('PYLAUNCHER_ALLOW_INSTALL', 'PYLAUNCHER_ALWAYS_INSTALL', 'PYLAUNCHER_DRYRUN')) {
    if (Test-Path -LiteralPath "Env:$name") {
        Remove-Item -LiteralPath "Env:$name" -ErrorAction Stop
    }
}
function Get-PythonArgument([string] $Command) {
    if ([IO.Path]::GetFileNameWithoutExtension($Command) -eq 'py') { '-3' }
}
function Test-PythonVersion([string] $Command) {
    # Windows PowerShell 5.1 throws on redirected native stderr under Stop.
    $ErrorActionPreference = 'Continue'
    $pythonArgs = @(Get-PythonArgument $Command)
    try {
        $global:LASTEXITCODE = 1
        & $Command @pythonArgs -I -B -c 'import tomllib' 2>&1 | Out-Null
        return $LASTEXITCODE -eq 0
    } catch {
        return $false
    }
}
$pythonCommand = $null
# Prefer the Windows launcher over the Store's python.exe aliases.
$candidates = if ([Environment]::OSVersion.Platform -eq 'Win32NT') { @('py', 'python', 'python3') } else { @('python3', 'python', 'py') }
# A scheduled task's PATH may list an older Python first, so take the first one new enough.
foreach ($python in @(Get-Command $candidates -CommandType Application -All -ErrorAction SilentlyContinue)) {
    if (Test-PythonVersion $python.Source) {
        $pythonCommand = $python.Source
        break
    }
}
if (-not $pythonCommand) {
    [Console]::Error.WriteLine('vibecoder: install Python 3.11 or newer (previous executable preserved)')
    exit 1
}
$pythonArgs = @(Get-PythonArgument $pythonCommand)
# The helper always emits UTF-8, independent of Windows' legacy code page.
$previousOutputEncoding = [Console]::OutputEncoding
try {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    & $pythonCommand @pythonArgs -I -B (Join-Path $PSScriptRoot 'ensure_vibecoder.py') $Checkout $BinDirectory
    $status = $LASTEXITCODE
} finally {
    [Console]::OutputEncoding = $previousOutputEncoding
}
exit $status
