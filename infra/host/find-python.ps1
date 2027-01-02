# Python discovery shared by ensure-vibecoder.ps1 and setup.ps1. Dot-sourced:
# nothing happens until Find-VibecoderPython is called.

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

# The path of the first Python 3.11 or newer, or $null.
function Find-VibecoderPython {
    # Interpreter discovery must not provision a runtime or merely print a dry run.
    $env:PYTHON_MANAGER_AUTOMATIC_INSTALL = 'false'
    foreach ($name in @('PYLAUNCHER_ALLOW_INSTALL', 'PYLAUNCHER_ALWAYS_INSTALL', 'PYLAUNCHER_DRYRUN')) {
        if (Test-Path -LiteralPath "Env:$name") {
            Remove-Item -LiteralPath "Env:$name" -ErrorAction Stop
        }
    }
    # Prefer the Windows launcher over the Store's python.exe aliases.
    $candidates = if ([Environment]::OSVersion.Platform -eq 'Win32NT') { @('py', 'python', 'python3') } else { @('python3', 'python', 'py') }
    # A scheduled task's PATH may list an older Python first, so take the first one new enough.
    foreach ($python in @(Get-Command $candidates -CommandType Application -All -ErrorAction SilentlyContinue)) {
        if (Test-PythonVersion $python.Source) {
            return $python.Source
        }
    }
    return $null
}
