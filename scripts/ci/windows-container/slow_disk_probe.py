"""One same-host observation after a rejected Windows run. Never writes receipts."""

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path
from xml.etree.ElementTree import ParseError

if __package__:
    from . import receipt
else:
    import receipt

# Same public model pin as stage_bge.py; host Python need not have certifi.
SHA256 = '3c9f31665447c8911517620762200d2245a2518d6e7208acc78cd9db317e21ad'
TARGET = ('tests.test_low_end_hardware.TestSlowDisk', 'test_large_vector_db_operations_slow_io')
NODE = f'tests/test_low_end_hardware.py::TestSlowDisk::{TARGET[1]}'


def eligible(xml, output, python, runtime):
    # Replay the producer's inventory, JUnit, digest and desktop checks without
    # running Tk again. Compare the entire producer serialization (including
    # types and duplicate keys), not merely an error string or failure count.
    replay: dict = dict(
        accepted=False, python=python, native_exit=1, checkout=os.environ['GITHUB_SHA'],
        run=os.environ['GITHUB_RUN_ID'], attempt=os.environ['GITHUB_RUN_ATTEMPT'],
        nonpasses=[], runtime=runtime,
    )
    try:
        text = output.read_text('utf-8')
        saved = json.loads(text)
        receipt.check(xml, replay, run_desktop=lambda: saved['desktop'])
    except (KeyError, TypeError, ParseError, OSError, json.JSONDecodeError):
        return False
    except ValueError as exc:
        if 'paired_tk' not in replay or replay['missing']:
            return False
        replay['error'] = str(exc)
    else:
        return False
    return (text == json.dumps(replay, indent=2) + '\n'
            and any(row['identity'] == TARGET and row['outcome'] == 'failure'
                    for row in replay['nonpasses']))


def observe(python, weights):
    with tempfile.TemporaryDirectory(dir=os.environ['RUNNER_TEMP'], prefix='slow-') as tmp:
        env = Path(tmp) / 'venv'
        subprocess.run([sys.executable, '-I', '-m', 'venv', '--without-pip', str(env)], check=True)
        staged = Path(tmp) / weights.name
        name = 'slow-' + uuid.uuid4().hex
        subprocess.run(['docker', 'create', '--isolation', 'process', '--name', name,
                        f'trainingapp-windows-tests:{python}'], check=True)
        try:
            subprocess.run(['docker', 'cp', rf'{name}:C:\venv\Lib\site-packages',
                            str(env / 'Lib')], check=True)
            subprocess.run(['docker', 'cp', rf'{name}:C:\src\models\bge-small-en-v1.5\model.safetensors',
                            str(staged)], check=True)
        finally:
            subprocess.run(['docker', 'rm', '-f', name], check=True)

        # The unchanged embedder resolves weights relative to the checkout.
        # Never replace or remove a pre-existing file.
        with staged.open('rb') as source:
            if hashlib.file_digest(source, 'sha256').hexdigest() != SHA256:
                raise ValueError('BGE weights digest mismatch')
        dest = weights.open('xb')
        try:
            with dest, staged.open('rb') as source:
                shutil.copyfileobj(source, dest)
            print(f'Diagnostic only: BGE sha256={SHA256} node={NODE}', flush=True)
            subprocess.run([str(env / 'Scripts/python.exe'), '-B', '-m', 'pytest', NODE,
                            '-p', 'no:cacheprovider', '--basetemp', str(Path(tmp) / 'pytest'),
                            '-q', '--tb=short', '-ra', '--timeout=600', '--timeout-method=thread'],
                           env=dict(os.environ, WINDOWS_BENCH_DIAG='1', PYTHONPATH='',
                                    PYTEST_ADDOPTS='', HF_HUB_OFFLINE='1'), check=True)
        finally:
            weights.unlink()


def main(python):
    xml, report = Path('pytest-junit.xml'), Path('windows-report.json')
    if not (xml.is_file() and report.is_file()):
        print('No complete Windows evidence; no diagnostic')
        return
    runtime = receipt.desktop.runtime(os.environ['GITHUB_SHA'])
    if runtime != os.environ['CONTAINER_PYTHON_VERSION'] or not eligible(xml, report, python, runtime):
        print('No matching rejected SlowDisk failure; no diagnostic')
        return
    import winreg

    with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r'HARDWARE\DESCRIPTION\System\CentralProcessor\0') as cpu:
        model = winreg.QueryValueEx(cpu, 'ProcessorNameString')[0]
    print(f'Diagnostic only: Python={runtime} CPU={model} logical_threads={os.cpu_count()}', flush=True)
    observe(python, Path('models/bge-small-en-v1.5/model.safetensors'))


if __name__ == '__main__':
    main(sys.argv[1])
