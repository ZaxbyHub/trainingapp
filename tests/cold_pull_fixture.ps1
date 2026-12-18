# This process must never invoke a real Docker CLI.
$ErrorActionPreference = 'Stop'
$env:PATH = ''
$env:RUNNER_ENVIRONMENT = 'github-hosted'
$env:DOCKER_HOST = $env:DOCKER_CONTEXT = $null
function Start-Sleep { param($Seconds) $state.sleeps += $Seconds }
function docker {
    $global:LASTEXITCODE = 0
    switch -Wildcard ($args -join ' ') {
        'context inspect *' { 'npipe:////./pipe/docker_engine' }
        'logout' { $global:LASTEXITCODE = 1 }
        '--context default info *' { 'windows/windowsfilter' }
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
foreach ($case in 'partial', 'busy', 'cached', 'exhaust') {
    $state = @{pulls=0; images=0; builder=0; sleeps=@()}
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
