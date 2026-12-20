param(
    [string]$Config = '',

    [switch]$Check
)

$ErrorActionPreference = 'Stop'
$startScript = Join-Path $PSScriptRoot 'start.ps1'

$forwardParams = @{
    Only = 'codex'
}
if ($Config) {
    $forwardParams.Config = $Config
}
if ($Check) {
    $forwardParams.Check = $true
}

& $startScript @forwardParams
exit $LASTEXITCODE
