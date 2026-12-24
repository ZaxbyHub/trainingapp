# escape=`
ARG PYTHON_IMAGE=python:3.11-windowsservercore-ltsc2022@sha256:41bf6a86f0d715874bf32fa4aa1bebac02f49c999d29f6d74741a90c041ebb4f
FROM ${PYTHON_IMAGE}

SHELL ["powershell", "-NoLogo", "-NoProfile", "-Command", "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue';"]
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_DISABLE_PIP_VERSION_CHECK=1 `
    MINGIT_URL=https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.1/MinGit-2.56.1-busybox-64-bit.zip `
    MINGIT_SHA256=baa40c1b8d5897826f47c2b819156553b89833bc52cb42cdfca7d1f0faeed34a `
    VC_REDIST_URL=https://download.visualstudio.microsoft.com/download/pr/ced55bd0-7b56-4221-832d-ba87f2f40e8c/CC0FF0EB1DC3F5188AE6300FAEF32BF5BEEBA4BDD6E8E445A9184072096B713B/VC_redist.x64.exe `
    VC_REDIST_SHA256=cc0ff0eb1dc3f5188ae6300faef32bf5beeba4bdd6e8e445a9184072096b713b

# Only the runtime (including OpenMP) belongs in the test image.
RUN New-Item -ItemType Directory -Force C:\Tools | Out-Null; `
    Invoke-WebRequest -UseBasicParsing $env:VC_REDIST_URL -OutFile C:\Tools\redist.exe; `
    if ((Get-FileHash C:\Tools\redist.exe -Algorithm SHA256).Hash -ne $env:VC_REDIST_SHA256) { throw 'VC runtime digest mismatch' }; `
    $p = Start-Process -FilePath C:\Tools\redist.exe -ArgumentList '/install','/quiet','/norestart' -Wait -PassThru; `
    if ($p.ExitCode -notin 0,3010) { throw "VC runtime install failed: $($p.ExitCode)" }; `
    Remove-Item -LiteralPath C:\Tools\redist.exe -Force; `
    foreach ($dll in 'msvcp140.dll','vcruntime140.dll','vcomp140.dll') { if (-not (Test-Path -PathType Leaf C:\Windows\System32\$dll)) { throw "Missing VC runtime: $dll" } }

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
COPY hnsw/ C:/hnsw/
RUN python -m pip install --no-cache-dir --force-reinstall --no-deps --no-index --find-links=C:/hnsw --only-binary=:all: --require-hashes -r C:/hnsw/hnsw.txt; `
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
ENV PIP_ONLY_BINARY=chroma-hnswlib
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
RUN C:\venv\Scripts\python.exe -I scripts/ci/windows-container/smoke_hnsw.py; `
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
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
ENV RUN_EVAL_INTEGRATION=1 WINDOWS_BENCH_DIAG=1 OMP_NUM_THREADS=4 MKL_NUM_THREADS=4
ENV INGEST_BENCH_LANE=servercore
CMD ["python", "-m", "pytest", "tests/", "-q", "--tb=short", "-ra", "--durations=25", "--timeout=600", "--timeout-method=thread"]
