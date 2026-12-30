# Host installation decisions live in the shared TypeScript helper.
param(
    [Parameter(Mandatory = $true)][string] $Checkout,
    [Parameter(Mandatory = $true)][string] $BinDirectory,
    [string] $DenoCommand = 'deno'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# rustup's default location may be missing from a scheduled task's PATH; append
# it so the caller's PATH still wins (PR #6321 review).
$cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } elseif ($HOME) { Join-Path $HOME '.cargo' } else { $null }
if ($cargoHome) {
    $env:PATH = $env:PATH + [IO.Path]::PathSeparator + (Join-Path $cargoHome 'bin')
}
$helper = Join-Path $PSScriptRoot '../../worker/deno'
& $DenoCommand run --frozen --config (Join-Path $helper 'deno.json') --allow-read --allow-write --allow-run --allow-env (Join-Path $helper 'host_vibecoder_install.ts') $Checkout $BinDirectory
exit $LASTEXITCODE
