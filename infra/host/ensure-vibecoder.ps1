# Host installation decisions live in the Python bootstrap helper.
param(
    [Parameter(Mandatory = $true)][string] $Checkout,
    [Parameter(Mandatory = $true)][string] $BinDirectory,
    [string] $PythonCommand = ''
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# rustup's default location may be missing from a scheduled task's PATH; append
# it so the caller's PATH still wins (PR #6321 review).
$cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } elseif ($HOME) { Join-Path $HOME '.cargo' } else { $null }
if ($cargoHome) {
    $env:PATH = $env:PATH + [IO.Path]::PathSeparator + (Join-Path $cargoHome 'bin')
}
if (-not $PythonCommand) {
    # Prefer the Windows launcher over the Store's python.exe aliases.
    $candidates = if ([Environment]::OSVersion.Platform -eq 'Win32NT') { @('py', 'python', 'python3') } else { @('python3', 'python', 'py') }
    $python = Get-Command $candidates -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($python) { $PythonCommand = $python.Source }
}
if (-not $PythonCommand -or -not (Get-Command $PythonCommand -ErrorAction SilentlyContinue)) {
    [Console]::Error.WriteLine('vibecoder: install Python 3.11 or newer (previous executable preserved)')
    exit 1
}
$pythonArgs = @()
if ([IO.Path]::GetFileNameWithoutExtension($PythonCommand) -eq 'py') { $pythonArgs = @('-3') }
& $PythonCommand @pythonArgs -I -B (Join-Path $PSScriptRoot 'ensure_vibecoder.py') $Checkout $BinDirectory
exit $LASTEXITCODE
