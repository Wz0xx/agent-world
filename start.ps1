param(
    [ValidateSet('all', 'agy', 'codex')]
    [string]$Only = 'all',

    [string]$Config = '',

    [switch]$Check
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path

$nodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $nodeExe -and $env:AGENT_WORLD_NODE -and (Test-Path -LiteralPath $env:AGENT_WORLD_NODE)) {
    $nodeExe = $env:AGENT_WORLD_NODE
}
if (-not $nodeExe) {
    $fallbackNode = 'C:\Program Files\DSH NEXT\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe'
    if (Test-Path -LiteralPath $fallbackNode) {
        $nodeExe = $fallbackNode
    } else {
        throw 'Node.js >= 24 not found in PATH. Install Node.js 24+ or set AGENT_WORLD_NODE.'
    }
}

$argsList = @((Join-Path $root 'src\index.ts'))
if ($Only -ne 'all') {
    $argsList += @('--only', $Only)
}
if ($Config) {
    $argsList += @('--config', $Config)
}
if ($Check) {
    $argsList += '--check'
}

& $nodeExe @argsList
exit $LASTEXITCODE
