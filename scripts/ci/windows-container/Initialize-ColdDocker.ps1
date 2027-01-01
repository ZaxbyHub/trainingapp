# Cold proof is valid only on a disposable GitHub-hosted runner.
param([Parameter(Mandatory = $true)][string]$BaseImage)
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -cne 'github-hosted') { throw 'Refusing cache operations outside a GitHub-hosted VM' }
if ($env:DOCKER_HOST -or $env:DOCKER_CONTEXT) { throw 'Unexpected Docker environment override' }
$active = docker context show
if ($LASTEXITCODE -ne 0 -or $active -cne 'default') { throw 'Expected active default Docker context' }
$endpoint = docker context inspect default --format '{{.Endpoints.docker.Host}}'
if ($LASTEXITCODE -ne 0 -or $endpoint -cne 'npipe:////./pipe/docker_engine') { throw 'Expected local Docker named pipe' }
# The hosted VM can start executing the job before dockerd publishes its pipe.
# Start a stopped service once. Do not retry builds or tests.
$maxReadinessProbes = 24
$PSNativeCommandUseErrorActionPreference = $false
for ($probe = 1; $probe -le $maxReadinessProbes; $probe++) {
    $savedErrorActionPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $output = @(docker --context default info --format '{{.OSType}}/{{.Driver}}' 2>&1)
    $probeExit = $LASTEXITCODE
    $ErrorActionPreference = $savedErrorActionPreference
    $engine = $output -join "`n"
    if ($probeExit -eq 0 -and $engine -ceq 'windows/windowsfilter') { break }
    if ($probeExit -eq 0 -or $engine -notmatch 'open //\./pipe/docker_engine: The system cannot find the file specified\.' -or $probe -eq $maxReadinessProbes) {
        throw "Expected Windows local layer store (probe $probe, exit $probeExit): $engine"
    }
    if ($probe -eq 3) {
        $service = Get-Service -Name docker -ErrorAction Stop
        Write-Host "Docker service: $($service.Status), start type: $($service.StartType)"
        if ($service.Status -eq 'Stopped' -and $service.StartType -in 'Automatic', 'Manual') {
            Start-Service -Name docker -ErrorAction Stop
        }
    }
    Write-Host "Waiting for the local Docker named pipe (probe $probe/$maxReadinessProbes)"
    Start-Sleep -Seconds 5
}
function Reset-ColdDockerStore {
    $containerIds = @(docker --context default ps -aq)
    if ($LASTEXITCODE -ne 0 -or $containerIds.Count) { throw 'Refusing to clear a Docker graph with existing containers' }
    docker --context default builder prune --all --force
    if ($LASTEXITCODE -ne 0) { throw 'Build cache cleanup failed' }
    docker --context default image prune --all --force
    if ($LASTEXITCODE -ne 0) { throw 'Preloaded images cleanup failed' }
    $imageIds = @(docker --context default image ls -aq)
    if ($LASTEXITCODE -ne 0 -or $imageIds.Count) { throw 'Docker image graph is not empty' }
    $diskUsage = @(docker --context default system df)
    if ($LASTEXITCODE -ne 0) { throw 'Docker disk usage query failed' }
    $buildCacheRows = @($diskUsage | Where-Object { $_ -match '^Build Cache\s+' })
    if ($buildCacheRows.Count -ne 1 -or $buildCacheRows[0] -notmatch '^Build Cache\s+0\s+0\s+0B\s+0B\s*$') {
        throw "Cannot prove build cache is empty: $($diskUsage -join ' | ')"
    }
    Write-Host 'cold_before_pull: containers=0 images=0 build_cache=0'
}

function Get-PullFailureCategory {
    param([object[]]$PullOutput)

    # Only fixed labels may leave this function. A response can contain credentials.
    $text = ($PullOutput -join "`n").ToLowerInvariant()
    $patterns = [ordered]@{
        'disk-full' = @('no space left on device', 'not enough space on the disk', 'disk full')
        'rate-limit' = @('too many requests', 'toomanyrequests', 'rate limit')
        'network' = @(
            'i/o timeout', 'tls handshake timeout', 'connection reset', 'connection refused',
            'no such host', 'network is unreachable', 'context deadline exceeded'
        )
        'registry-auth' = @('unauthorized', 'authentication required', 'pull access denied')
    }
    foreach ($category in $patterns.Keys) {
        foreach ($phrase in $patterns[$category]) {
            if ($text.Contains($phrase)) { return $category }
        }
    }
    return 'unknown'
}

# The same pinned manifest has intermittently returned 401. Logout is
# best effort. Every retry must independently prove a cold store.
for ($attempt = 1; $attempt -le 4; $attempt++) {
    Reset-ColdDockerStore
    if ($attempt -eq 1) { docker logout 2>$null | Out-Null }
    $savedErrorActionPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        $output = @(docker --context default pull $BaseImage 2>&1)
        $pullExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $savedErrorActionPreference
    }
    if ($pullExit -eq 0 -or $attempt -eq 4) { break }
    Write-Host "Pinned base pull attempt $attempt failed (exit $pullExit); backing off before retry"
    Start-Sleep -Seconds (30 * $attempt)
}
if ($pullExit -ne 0) {
    $category = Get-PullFailureCategory -PullOutput $output
    if ($env:GITHUB_STEP_SUMMARY) {
        try {
            Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Encoding UTF8 -ErrorAction Stop `
                -Value "Pull of the pinned Docker Hub Python image failed after $attempt attempts ($category)."
        } catch {
            Write-Warning 'Could not write the pull failure to the job summary.' -WarningAction Continue
        }
    }
    Write-Host "Pinned base pull attempt $attempt failed (exit $pullExit)"
    Write-Host "Pull failure category: $category"
    throw 'Pinned base pull did not complete'
}
$output | ForEach-Object { Write-Host $_ }
if ($output -match 'Already exists|Already present|up to date') { throw 'Expected fresh base layers, found cached content' }
if (@($output -match '^\w+: Pull complete\s*$').Count -lt 1) { throw 'Expected at least one freshly downloaded base layer' }
