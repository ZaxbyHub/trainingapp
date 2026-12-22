# escape=`
ARG PYTHON_IMAGE=python:3.11-windowsservercore-ltsc2022@sha256:41bf6a86f0d715874bf32fa4aa1bebac02f49c999d29f6d74741a90c041ebb4f
FROM ${PYTHON_IMAGE}

SHELL ["powershell", "-NoLogo", "-NoProfile", "-Command", "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue';"]
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_DISABLE_PIP_VERSION_CHECK=1 `
    MINGIT_URL=https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.1/MinGit-2.56.1-busybox-64-bit.zip `
    MINGIT_SHA256=baa40c1b8d5897826f47c2b819156553b89833bc52cb42cdfca7d1f0faeed34a `
    VS_BUILDTOOLS_URL=https://download.visualstudio.microsoft.com/download/pr/818333a1-5ddd-4c7f-90ab-8c5c9d9fe944/83fd908a87523ed6430a7ab69473ff075ee55f04b69d7c6ee0cee1b9a30aa2f0/vs_BuildTools.exe `
    VS_BUILDTOOLS_SHA256=83fd908a87523ed6430a7ab69473ff075ee55f04b69d7c6ee0cee1b9a30aa2f0

# VS 17.14.47 Build Tools (VC++ x64 workload) — pinned by digest; required by
# source-built wheels such as chroma-hnswlib on CPython 3.12 (no win_amd64 wheel).
RUN New-Item -ItemType Directory -Force C:\Tools | Out-Null; `
    Invoke-WebRequest -UseBasicParsing $env:VS_BUILDTOOLS_URL -OutFile C:\Tools\vs_buildtools.exe; `
    if ((Get-FileHash C:\Tools\vs_buildtools.exe -Algorithm SHA256).Hash.ToLowerInvariant() -ne $env:VS_BUILDTOOLS_SHA256) { throw 'VS Build Tools digest mismatch' }; `
    $p = Start-Process -FilePath C:\Tools\vs_buildtools.exe -ArgumentList '--quiet','--wait','--norestart','--add','Microsoft.VisualStudio.Workload.VCTools','--includeRecommended' -Wait -PassThru; `
    if ($p.ExitCode -ne 0) { throw "VS Build Tools install failed: $($p.ExitCode)" }; `
    Remove-Item -LiteralPath C:\Tools\vs_buildtools.exe -Force; `
    $cl = Get-ChildItem 'C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC\*\bin\Hostx64\x64\cl.exe' -ErrorAction SilentlyContinue | Select-Object -First 1; `
    if (-not $cl) { throw 'cl.exe missing after VS install' }; `
    Write-Host "VS Build Tools OK: $($cl.FullName)"

# Pinned Node 22 (digest-verified): the release-bundle checker and the
# quality harness are Node scripts required by the documented suite.
ENV NODE_URL=https://nodejs.org/dist/v22.22.2/node-v22.22.2-win-x64.zip `
    NODE_SHA256=7c93e9d92bf68c07182b471aa187e35ee6cd08ef0f24ab060dfff605fcc1c57c
RUN Invoke-WebRequest -UseBasicParsing $env:NODE_URL -OutFile C:\Tools\node.zip; `
    if ((Get-FileHash C:\Tools\node.zip -Algorithm SHA256).Hash.ToLowerInvariant() -ne $env:NODE_SHA256) { throw 'Node digest mismatch' }; `
    Expand-Archive C:\Tools\node.zip C:\Tools\node-dist; Move-Item C:\Tools\node-dist\node-v22.22.2-win-x64 C:\Tools\node; `
    Remove-Item -LiteralPath C:\Tools\node.zip -Force; C:\Tools\node\node.exe --version

RUN New-Item -ItemType Directory -Force C:\Tools,C:\src,C:\venv | Out-Null; `
    Invoke-WebRequest -UseBasicParsing $env:MINGIT_URL -OutFile C:\Tools\mingit.zip; `
    if ((Get-FileHash C:\Tools\mingit.zip -Algorithm SHA256).Hash.ToLowerInvariant() -ne $env:MINGIT_SHA256) { throw 'MinGit digest mismatch' }; `
    Expand-Archive C:\Tools\mingit.zip C:\Tools\MinGit; Remove-Item C:\Tools\mingit.zip; `
    python -m venv C:\venv; `
    C:\venv\Scripts\python.exe -m pip install --no-cache-dir --upgrade pip

# test_windows_cold_pull.py runs its Docker stub under PowerShell Core.
ENV PWSH_URL=https://github.com/PowerShell/PowerShell/releases/download/v7.7.1/PowerShell-7.7.1-win-x64.zip `
    PWSH_SHA256=8f4c3878c8da9a5a599c23294fd585ab3c4269a4ec140cf18b7904cdca132a48
RUN Invoke-WebRequest -UseBasicParsing $env:PWSH_URL -OutFile C:\Tools\pwsh.zip; `
    if ((Get-FileHash C:\Tools\pwsh.zip -Algorithm SHA256).Hash.ToLowerInvariant() -ne $env:PWSH_SHA256) { throw 'PowerShell digest mismatch' }; `
    Expand-Archive C:\Tools\pwsh.zip C:\Tools\pwsh; Remove-Item C:\Tools\pwsh.zip

RUN $containerPath = 'C:\Tools\node;C:\venv\Scripts;C:\Tools\MinGit\cmd;C:\Tools\MinGit\usr\bin;C:\Tools\pwsh;' + $env:PATH; setx /M PATH $containerPath | Out-Null; `
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
WORKDIR C:\src
COPY src/requirements.txt src/.github/ci/llama-cpp-constraints.txt src/.github/ci/llama-cpp-wheel.txt ./
RUN python -m pip install --no-cache-dir --no-deps --only-binary=:all: --require-hashes --index-url https://abetlen.github.io/llama-cpp-python/whl/cpu -r llama-cpp-wheel.txt; `
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; `
    python -m pip install --no-cache-dir -r requirements.txt -c llama-cpp-constraints.txt; `
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; `
    python -m pip install --no-cache-dir pytest==9.2.0 pytest-cov==7.1.0 pytest-asyncio==1.5.0 pytest-timeout==2.4.0 httpx==0.29.0; `
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
COPY wheelhouse/ C:/wheelhouse/
RUN python -m pip install --no-cache-dir --force-reinstall --no-deps --no-index --find-links=C:/wheelhouse --only-binary=:all: --require-hashes -r C:/wheelhouse/av.txt; `
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; `
    python -m pip check; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
COPY src/ .
RUN icacls C:\src /grant '*S-1-5-93-2-2:(OI)(CI)M' /T /C | Out-Null
USER ContainerUser
RUN C:\venv\Scripts\python.exe scripts/ci/windows-container/stage_bge.py; `
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
RUN $version = pwsh.exe -NoProfile -NonInteractive -Command '$PSVersionTable.PSVersion.ToString()'; `
    if ($LASTEXITCODE -ne 0 -or $version -cne '7.7.1') { throw 'Expected PowerShell Core 7.7.1' }; `
    python -c 'import av, httpx'; if ($LASTEXITCODE -ne 0) { `
        $importExit = $LASTEXITCODE; python scripts/ci/windows-container/diagnose_av.py; exit $importExit `
    }
# Compile from the lockfile without Electron/native install hooks. The seam uses pure JS.
RUN C:\Tools\node\npm.cmd --prefix desktop ci --ignore-scripts --no-audit --no-fund; `
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; `
    C:\Tools\node\npm.cmd --prefix desktop run compile; `
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; `
    if (-not (Test-Path desktop\dist\main\backend\dev-server.js -PathType Leaf)) { throw 'Desktop compile missing output' }
ENV RUN_EVAL_INTEGRATION=1
CMD ["python", "-m", "pytest", "tests/", "-q", "--tb=short", "-ra", "--durations=25", "--timeout=600", "--timeout-method=thread"]
