"""Probe the built image or run the Tk module for the host receipt process."""
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
import tempfile

SCRIPT = str(Path(__file__).resolve())
TIMEOUT = 600  # Seconds.
MODULE = 'tests/test_progress_animation_wm_delete.py'
PREFIX = 'tests.test_progress_animation_wm_delete.'
REASON = 'Tests require real tkinter/Tcl display — fragile in CI full-suite due to tkinter state pollution from prior test modules'


def runtime(checkout):
    head = subprocess.check_output(
        ['git', '-c', f'safe.directory={Path.cwd().as_posix()}', 'rev-parse', 'HEAD'],
        text=True,
    ).strip()
    if head != checkout or not re.fullmatch('[0-9a-f]{40}', checkout):
        raise ValueError('Tk checkout mismatch')
    if sys.platform != 'win32' or sys.implementation.name != 'cpython' or sys.maxsize != 2**63 - 1:
        raise ValueError('expected Windows x64 CPython')
    return platform.python_version()


class Phases:
    # JUnit alone represents non-strict XPASS as a pass.
    def __init__(self):
        self.events = []

    def pytest_runtest_logreport(self, report):
        self.events.append([report.nodeid, report.when, report.outcome, hasattr(report, 'wasxfail')])


def exercise():
    import pytest
    import tkinter as tk

    sys.path.insert(0, str(Path.cwd()))
    root = tk.Tk()
    try:
        window_system = root.tk.call('tk', 'windowingsystem')
        patchlevel = root.tk.call('info', 'patchlevel')
    finally:
        root.destroy()
    phases = Phases()
    os.environ['TRAIN_TK_DESKTOP'] = '1'
    status = pytest.main([MODULE, '-q', '--tb=short', '-ra'], plugins=[phases])
    return dict(system=sys.platform, tk=window_system, tcl=patchlevel,
                exit=int(status), events=phases.events)


def run():
    # No downloaded receipts or cross-attempt reuse: run synchronously here.
    checkout = os.environ['GITHUB_SHA']
    version = runtime(checkout)
    with tempfile.TemporaryDirectory() as tmp:
        output = Path(tmp) / 'desktop.json'
        # A child process: a hung Tk loop must not take the receipt with it.
        subprocess.run([sys.executable, '-B', SCRIPT, 'exercise', str(output)],
                       check=True, timeout=TIMEOUT)
        result = json.loads(output.read_text('utf-8'))
    return dict(result, checkout=checkout, runtime=version,
                python='.'.join(version.split('.')[:2]), run=os.environ['GITHUB_RUN_ID'],
                attempt=os.environ['GITHUB_RUN_ATTEMPT'])


def identities(required):
    keys = {(cls, name) for cls, name in required if cls.startswith(PREFIX)}
    if len(keys) != 19:
        raise ValueError('expected exactly 19 required Tk cases')
    return keys


def verify(report, required):
    desktop = report['desktop']
    for field, pattern in [('checkout', '[a-f0-9]{40}'), ('run', '[1-9][0-9]*'),
                           ('attempt', '[1-9][0-9]*'), ('python', r'3\.1[12]'),
                           ('runtime', re.escape(report['python']) + r'\.[0-9]+')]:
        if not re.fullmatch(pattern, report[field] or '') or desktop[field] != report[field]:
            raise ValueError(f'invalid or mismatched desktop {field}')
    if (desktop['system'] != 'win32' or desktop['tk'] != 'win32'
            or type(desktop['exit']) is not int or desktop['exit'] != 0):
        raise ValueError('Windows desktop run unavailable or failed')
    keys = identities(required)
    expected = {f'{MODULE}::{cls.removeprefix(PREFIX)}::{name}' for cls, name in keys}
    phases = {}
    for node, phase, outcome, xfail in desktop['events']:
        if outcome != 'passed' or xfail is not False:
            raise ValueError(f'not an ordinary pass: {node} {phase}')
        phases.setdefault(node, []).append(phase)
    if phases != {node: ['setup', 'call', 'teardown'] for node in expected}:
        raise ValueError('missing, extra or duplicate desktop identity/phase')
    return keys


if __name__ == '__main__':
    if sys.argv[1] == 'exercise':
        Path(sys.argv[2]).write_text(json.dumps(exercise()), encoding='utf-8')
    else:
        print(runtime(sys.argv[1]))
