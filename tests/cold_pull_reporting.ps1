param(
    [ValidateSet('first', 'retry', 'third', 'late', 'build', 'exhaust', 'busy', 'cached', 'readiness')]
    [string]$Scenario,
    [string]$BaseImage,
    [string]$TracePath,
    [string]$SummaryPath,
    [ValidateSet('file', 'missing', 'directory')][string]$Destination = 'file'
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$env:PATH = ''
$env:RUNNER_ENVIRONMENT = 'github-hosted'
$env:DOCKER_HOST = $env:DOCKER_CONTEXT = $null
if ($Destination -eq 'missing') {
    $env:GITHUB_STEP_SUMMARY = $null
} elseif ($Destination -eq 'directory') {
    $env:GITHUB_STEP_SUMMARY = Split-Path -LiteralPath $SummaryPath
} else {
    $env:GITHUB_STEP_SUMMARY = $SummaryPath
}
$state = @{ calls = 0; pulls = 0 }
$failures = (@{
    first = 0; retry = 1; third = 2; late = 3
    build = 0; exhaust = 4
    busy = 1; cached = 0; readiness = 0
})[$Scenario]

function Record-Call([string]$CallName) {
    $state.calls++
    if ($state.calls -gt 64) { throw 'Fixture call limit exceeded' }
    Add-Content -LiteralPath $TracePath -Encoding UTF8 -Value $CallName
}

function Start-Sleep([int]$Seconds) { Record-Call "sleep:$Seconds" }
function Get-Service { throw 'Unexpected service query' }
function Start-Service { throw 'Unexpected service start' }

function docker {
    $global:LASTEXITCODE = 0
    switch -Wildcard ($args -join ' ') {
        'context show' { 'default' }
        'context inspect default *' { 'npipe:////./pipe/docker_engine' }
        '--context default info *' {
            if ($Scenario -eq 'readiness') {
                Record-Call 'wrong-driver'
                'windows/overlay2'
            } else {
                'windows/windowsfilter'
            }
        }
        '--context default ps -aq' {
            Record-Call 'containers'
            if ($Scenario -eq 'busy' -and $state.pulls -eq 1) { 'container-id' }
        }
        '--context default builder prune --all --force' { Record-Call 'builder-prune' }
        '--context default image prune --all --force' { Record-Call 'image-prune' }
        '--context default image ls -aq' { Record-Call 'images' }
        '--context default system df' { Record-Call 'cache'; 'Build Cache 0 0 0B 0B' }
        'logout' { Record-Call 'logout'; $global:LASTEXITCODE = 19 }
        "--context default pull $BaseImage" {
            Record-Call 'pull'
            $state.pulls++
            if ($state.pulls -le $failures) {
                $global:LASTEXITCODE = 23
                'unauthorized: RAW_REGISTRY_CREDENTIAL_SENTINEL'
            } elseif ($Scenario -eq 'cached') {
                'layer: Already exists'
                'fresh: Pull complete'
            } else {
                'fresh: Pull complete'
            }
        }
        'build' {
            Record-Call 'build'
            $global:LASTEXITCODE = 37
            'simulated post-pull build failure'
        }
        default { throw 'Unexpected Docker invocation' }
    }
}

Set-Alias -Name docker.exe -Value docker
& "$PSScriptRoot/../scripts/ci/windows-container/Initialize-ColdDocker.ps1" -BaseImage $BaseImage
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ($Scenario -eq 'build') {
    docker build
    exit $LASTEXITCODE
}
