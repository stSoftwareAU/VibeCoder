# Host installation decisions live in the Python bootstrap helper.
param(
    [Parameter(Mandatory = $true)][string] $Checkout,
    [Parameter(Mandatory = $true)][string] $BinDirectory,
    # A launcher from before Issue #6238's Deno-free installer passes Deno's path during the launch that updates the checkout; remove once no host runs one.
    [Parameter(ValueFromRemainingArguments = $true)][object[]] $Ignored
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'find-python.ps1')
$pythonCommand = Find-VibecoderPython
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
