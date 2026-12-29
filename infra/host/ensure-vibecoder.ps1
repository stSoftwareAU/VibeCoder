# The executable's version is the installation record: replace both atomically.
param(
    [Parameter(Mandatory = $true)][string] $Checkout,
    [Parameter(Mandatory = $true)][string] $BinDirectory
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

try {
    $manifest = Join-Path $Checkout 'container/vibecoder/Cargo.toml'
    $text = [IO.File]::ReadAllText($manifest)
    $package = [regex]::Match($text, '(?ms)^\[package\]\s*\r?\n(?<body>.*?)(?=^\[|\z)')
    $versions = [regex]::Matches($package.Groups['body'].Value, '(?m)^version\s*=\s*"(?<version>[0-9]+\.[0-9]+\.[0-9]+)"\s*(?:#.*)?$')
    if ($versions.Count -ne 1) { throw "expected a stable package version in $manifest" }
    $version = $versions[0].Groups['version'].Value
    $windows = [Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT
    $name = if ($windows) { 'vibecoder.exe' } else { 'vibecoder' }
    $installed = Join-Path $BinDirectory $name
    if (Test-Path -LiteralPath $installed -PathType Leaf) {
        $reported = @(& $installed --version)
        if ($LASTEXITCODE -eq 0 -and $reported.Count -eq 1 -and $reported[0] -ceq "vibecoder $version") {
            Write-Output $installed
            exit 0
        }
    }
    if (-not (Get-Command cargo -ErrorAction SilentlyContinue) -or -not (Get-Command rustc -ErrorAction SilentlyContinue)) {
        throw 'install Cargo and the pinned Rust toolchain with a C linker before starting this host'
    }
    $tools = Get-Content -Raw -LiteralPath (Join-Path $Checkout 'container/tools.json') | ConvertFrom-Json
    $pins = @($tools.toolchains | Where-Object { $_.id -eq 'rust' })
    if ($pins.Count -ne 1 -or $pins[0].version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$') {
        throw 'invalid Rust pin in container/tools.json'
    }
    $rust = $pins[0].version
    $compiler = & rustc --version
    if ($LASTEXITCODE -ne 0 -or ($compiler -split ' ')[1] -cne $rust) { throw "select Rust $rust before starting this host" }
    $cargo = & cargo --version
    if ($LASTEXITCODE -ne 0 -or ($cargo -split ' ')[1] -cne $rust) { throw "select Cargo $rust before starting this host" }
    [IO.Directory]::CreateDirectory($BinDirectory) | Out-Null
    $stage = Join-Path $BinDirectory ('.vibecoder-build.' + [Guid]::NewGuid().ToString('N'))
    [IO.Directory]::CreateDirectory($stage) | Out-Null
    try {
        $target = Join-Path $stage 'target'
        # Native stdin is detached by the caller, including run.ps1.
        & cargo build --release --locked --manifest-path $manifest --target-dir $target | ForEach-Object { [Console]::Error.WriteLine($_) }
        if ($LASTEXITCODE -ne 0) { throw "build failed; install Rust $rust and a C linker, then retry" }
        $candidate = Join-Path $target "release/$name"
        $reported = @(& $candidate --version)
        if ($LASTEXITCODE -ne 0 -or $reported.Count -ne 1 -or $reported[0] -cne "vibecoder $version") {
            throw "built executable did not report vibecoder $version"
        }
        if ([IO.File]::Exists($installed)) {
            [IO.File]::Replace($candidate, $installed, [NullString]::Value)
        } else {
            [IO.File]::Move($candidate, $installed)
        }
    } finally {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
    Write-Output $installed
} catch {
    [Console]::Error.WriteLine("vibecoder: $($_.Exception.Message) (previous executable preserved)")
    exit 1
}
