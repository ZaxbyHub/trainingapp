# This process must never invoke a real Docker CLI.
$ErrorActionPreference = 'Stop'
$env:PATH = ''
$env:RUNNER_ENVIRONMENT = 'github-hosted'
$env:GITHUB_STEP_SUMMARY = $null  # Simulated failures must stay out of the runner summary.
$env:DOCKER_HOST = $env:DOCKER_CONTEXT = $null
function Start-Sleep { param($Seconds) $state.sleeps += $Seconds }
function docker {
    $global:LASTEXITCODE = 0
    switch -Wildcard ($args -join ' ') {
        'context show' { if ($case -eq 'remote') { 'other' } else { 'default' } }
        'context inspect *' { 'npipe:////./pipe/docker_engine' }
        'logout' { $global:LASTEXITCODE = 1 }
        '--context default info *' {
            $state.probes++
            if ($case -eq 'wrong') { 'linux/overlay2' }
            elseif ($case -eq 'denied') { $global:LASTEXITCODE = 1; 'access denied' }
            elseif ($case -in 'Stopped','StartPending','Disabled','Running' -and $state.probes -le 4) {
                $global:LASTEXITCODE = 1
                'open //./pipe/docker_engine: The system cannot find the file specified.'
            } else { 'windows/windowsfilter' }
        }
        '--context default ps -aq' {
            if ($case -eq 'busy' -and $state.pulls) { 'busy-container' }
        }
        '--context default builder prune --all --force' { $state.builder++ }
        '--context default image prune --all --force' { $state.images++ }
        '--context default image ls -aq' {}
        '--context default system df' { 'Build Cache 0 0 0B 0B' }
        '--context default pull fixture' {
            $state.pulls++
            if ($case -eq 'cached' -or $state.pulls -gt $state.images) { 'old: Already exists' }
            'fresh: Pull complete'
            if ($case -eq 'exhaust' -or ($case -ne 'cached' -and $state.pulls -eq 1)) {
                $global:LASTEXITCODE = 1
            }
        }
        default { throw "Unexpected Docker call $args" }
    }
}
function Get-Service {
    param($Name)
    if ($Name -ne 'docker') { throw 'Wrong service' }
    if ($case -eq 'Disabled') { return @{Status='Stopped'; StartType='Disabled'} }
    return @{Status=$case; StartType='Automatic'}
}
function Start-Service {
    param($Name)
    if ($Name -ne 'docker') { throw 'Wrong service' }
    $state.starts++
}
foreach ($case in 'Stopped','StartPending','Disabled','Running','remote','wrong','denied') {
    $state = @{pulls=0; images=0; builder=0; sleeps=@(); probes=0; starts=0}
    $failure = ''
    try {
        & "$PSScriptRoot/../scripts/ci/windows-container/Initialize-ColdDocker.ps1" -BaseImage fixture
    } catch { $failure = $_.Exception.Message }
    if ($case -in 'remote','wrong','denied') {
        if (!$failure -or $state.starts -or $state.builder -or $state.pulls -or $state.sleeps.Count) { throw "Unsafe $case" }
    } elseif ($failure -or $state.starts -ne [int]($case -eq 'Stopped') -or $state.probes -ne 5 -or $state.pulls -ne 2) {
        throw "Readiness: $case starts=$($state.starts) probes=$($state.probes) failure=$failure"
    }
}
foreach ($case in 'partial', 'busy', 'cached', 'exhaust') {
    $state = @{pulls=0; images=0; builder=0; sleeps=@(); probes=0; starts=0}
    $failure = ''
    try {
        & "$PSScriptRoot/../scripts/ci/windows-container/Initialize-ColdDocker.ps1" -BaseImage fixture
    } catch { $failure = $_.Exception.Message }
    $expected = @{
        partial = '2/30/'
        busy = '1/30/Refusing to clear a Docker graph with existing containers'
        cached = '1//Expected fresh base layers, found cached content'
        exhaust = '4/30,60,90/Pinned base pull did not complete'
    }
    $actual = "$($state.pulls)/$($state.sleeps -join ',')/$failure"
    if ($actual -ne $expected[$case] -or $state.pulls -ne $state.images -or $state.pulls -ne $state.builder) {
        throw "$case failed with $actual"
    }
}
