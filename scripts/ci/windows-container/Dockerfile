# escape=`
ARG PYTHON_IMAGE=python:3.11-windowsservercore-ltsc2022@sha256:41bf6a86f0d715874bf32fa4aa1bebac02f49c999d29f6d74741a90c041ebb4f
FROM ${PYTHON_IMAGE}

SHELL ["powershell", "-NoLogo", "-NoProfile", "-Command", "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue';"]
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_DISABLE_PIP_VERSION_CHECK=1 `
    MINGIT_URL=https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.1/MinGit-2.56.1-busybox-64-bit.zip `
    MINGIT_SHA256=baa40c1b8d5897826f47c2b819156553b89833bc52cb42cdfca7d1f0faeed34a

RUN New-Item -ItemType Directory -Force C:\Tools,C:\src,C:\venv | Out-Null; `
    Invoke-WebRequest -UseBasicParsing $env:MINGIT_URL -OutFile C:\Tools\mingit.zip; `
    if ((Get-FileHash C:\Tools\mingit.zip -Algorithm SHA256).Hash.ToLowerInvariant() -ne $env:MINGIT_SHA256) { throw 'MinGit digest mismatch' }; `
    Expand-Archive C:\Tools\mingit.zip C:\Tools\MinGit; Remove-Item C:\Tools\mingit.zip; `
    python -m venv C:\venv; `
    C:\venv\Scripts\python.exe -m pip install --no-cache-dir --upgrade pip

RUN $containerPath = 'C:\venv\Scripts;C:\Tools\MinGit\cmd;C:\Tools\MinGit\usr\bin;' + $env:PATH; setx /M PATH $containerPath | Out-Null; `
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
WORKDIR C:\src
COPY requirements.txt .github/ci/llama-cpp-constraints.txt .github/ci/llama-cpp-wheel.txt ./
RUN python -m pip install --no-cache-dir --no-deps --only-binary=:all: --require-hashes --index-url https://abetlen.github.io/llama-cpp-python/whl/cpu -r llama-cpp-wheel.txt; `
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; `
    python -m pip install --no-cache-dir -r requirements.txt -c llama-cpp-constraints.txt; `
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; `
    python -m pip install --no-cache-dir pytest pytest-cov pytest-asyncio pytest-timeout; `
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; `
    python -m pip check; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
COPY . .
RUN icacls C:\src /grant '*S-1-5-93-2-2:(OI)(CI)M' /T /C | Out-Null; python -c "import sys, torch, llama_cpp, pytest; print(sys.version); print('torch', torch.__version__); print('llama-cpp-python import OK')"
USER ContainerUser
CMD ["python", "-m", "pytest", "tests/", "-q", "--tb=short", "-ra", "--durations=25", "--timeout=600", "--timeout-method=thread"]
