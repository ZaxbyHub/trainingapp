"""Exercise the Windows cold-pull contract without a daemon or a registry."""

from pathlib import Path
import shutil
import subprocess

import pytest


@pytest.mark.skipif(not shutil.which("pwsh"), reason="requires PowerShell Core")
def test_cold_pull_retries():
    script = Path(__file__).with_name("cold_pull_fixture.ps1")
    subprocess.run(
        ["pwsh", "-NoProfile", "-NonInteractive", "-File", str(script)],
        timeout=30,
        check=True,
    )
