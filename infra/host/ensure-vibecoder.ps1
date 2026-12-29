# Host installation decisions live in the shared TypeScript helper.
param(
    [Parameter(Mandatory = $true)][string] $Checkout,
    [Parameter(Mandatory = $true)][string] $BinDirectory,
    [string] $DenoCommand = 'deno'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$helper = Join-Path $PSScriptRoot '../../worker/deno'
& $DenoCommand run --frozen --config (Join-Path $helper 'deno.json') --allow-read --allow-write --allow-run --allow-env (Join-Path $helper 'host_vibecoder_install.ts') $Checkout $BinDirectory
exit $LASTEXITCODE
