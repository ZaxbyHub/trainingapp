"""Offline controls: python -m pytest tests/test_slow_disk_probe.py"""

import hashlib
import json
import os
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from unittest.mock import patch

from importlib import import_module

probe = import_module('scripts.ci.windows-container.slow_disk_probe')
receipt = probe.receipt
desktop = receipt.desktop


class ProbeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.xml = self.root / 'pytest-junit.xml'
        self.report = self.root / 'windows-report.json'
        self.context = dict(run='22', attempt='3', checkout='a' * 40, runtime='3.12.10', python='3.12')
        env = patch.dict(os.environ, GITHUB_RUN_ID='22', GITHUB_RUN_ATTEMPT='3',
                         GITHUB_SHA='a' * 40, CONTAINER_PYTHON_VERSION='3.12.10', RUNNER_TEMP=tmp.name)
        env.start()
        self.addCleanup(env.stop)
        self.tree = ET.Element('testsuites')
        self.suite = ET.SubElement(self.tree, 'testsuite', failures='1', errors='0', skipped='0')
        events = []
        for line in Path(receipt.__file__).with_name('required.jsonl').read_text('utf8').splitlines():
            cls, name = json.loads(line)
            case = ET.SubElement(self.suite, 'testcase', classname=cls, name=name)
            if cls.startswith(desktop.PREFIX):
                node = f'{desktop.MODULE}::{cls.split(".")[-1]}::{name}'
                events.extend([node, phase, 'passed', False] for phase in ('setup', 'call', 'teardown'))
            if (cls, name) == ('tests.test_low_end_hardware.TestSlowDisk',
                               'test_large_vector_db_operations_slow_io'):
                self.target = case
                ET.SubElement(case, 'failure')
        self.desktop = dict(self.context, system='win32', tk='win32', exit=0, events=events)
        self.publish()

    def publish(self):
        self.suite.set('tests', str(len(self.suite)))
        ET.ElementTree(self.tree).write(self.xml)
        with patch.object(receipt.desktop, 'run', return_value=self.desktop):
            self.assertEqual(receipt.main(self.xml, self.report, '3.12', '1', 'a' * 40), 1)

    def eligible(self):
        return probe.eligible(self.xml, self.report, '3.12', '3.12.10')

    def test_authentication(self):
        self.assertTrue(self.eligible())
        original = json.loads(self.report.read_bytes())
        self.report.write_text(json.dumps(original, indent=2) + '\n')
        self.assertTrue(self.eligible())
        self.xml.write_bytes(self.xml.read_bytes() + b' ')
        self.assertFalse(self.eligible())

    def _reject_mutation(self, key, bad):
        self.assertTrue(self.eligible())
        original = json.loads(self.report.read_bytes())
        self.report.write_text(json.dumps({**original, key: bad}, indent=2) + '\n')
        self.assertFalse(self.eligible())

    def test_reject_accepted(self):
        self._reject_mutation('accepted', True)

    def test_reject_native_exit_0(self):
        self._reject_mutation('native_exit', 0)

    def test_reject_native_exit_true(self):
        self._reject_mutation('native_exit', True)

    def test_reject_native_exit_2(self):
        self._reject_mutation('native_exit', 2)

    def test_reject_attempt(self):
        self._reject_mutation('attempt', '1')

    def test_reject_run(self):
        self._reject_mutation('run', '1')

    def test_reject_checkout(self):
        self._reject_mutation('checkout', 'b' * 40)

    def test_reject_runtime(self):
        self._reject_mutation('runtime', '3.12.9')

    def test_reject_python(self):
        self._reject_mutation('python', '3.11')

    def test_reject_nonpasses(self):
        self._reject_mutation('nonpasses', [])

    def test_reject_counts(self):
        self._reject_mutation('counts', {})

    def test_reject_paired_tk(self):
        self._reject_mutation('paired_tk', None)

    def test_reject_junit_sha256(self):
        self._reject_mutation('junit_sha256', '0' * 64)

    def test_unusable_evidence(self):
        self.report.write_text('{')
        self.assertFalse(self.eligible())
        self.publish()
        self.xml.write_text('<')
        self.assertFalse(self.eligible())

    def test_wrong_failure(self):
        self.target.remove(self.target[0])
        ET.SubElement(self.suite, 'testcase', {**self.target.attrib, 'name': 'near_match'}).append(
            ET.Element('failure'))
        self.publish()
        self.assertFalse(self.eligible())

    def test_incomplete_or_invalid_suite(self):
        self.suite.set('failures', '2')
        self.publish()
        self.assertFalse(self.eligible())
        self.suite.set('failures', '1')
        self.suite.remove(next(case for case in self.suite if case is not self.target))
        self.publish()
        self.assertFalse(self.eligible())

    def test_probe_lifecycle(self):
        self._check_lifecycle('success')

    def test_probe_lifecycle_bad_digest(self):
        self._check_lifecycle('bad_digest')

    def test_probe_lifecycle_copy_error(self):
        self._check_lifecycle('copy_error')

    def test_probe_lifecycle_pytest_failure(self):
        self._check_lifecycle('pytest_failure')

    def _check_lifecycle(self, mode):
        weights = self.root / 'model.safetensors'
        calls = []

        def run(cmd, **kwargs):
            calls.append(cmd)
            if cmd[:2] == ['docker', 'cp']:
                if mode == 'copy_error':
                    raise OSError('copy')
                if cmd[2].endswith('model.safetensors'):
                    Path(cmd[3]).write_bytes(b'bad' if mode == 'bad_digest' else b'fixture')
            if 'pytest' in cmd:
                self.assertEqual(kwargs['env']['WINDOWS_BENCH_DIAG'], '1')
                self.assertEqual(weights.read_bytes(), b'fixture')
                if mode == 'pytest_failure':
                    raise OSError('pytest')

        with patch.object(probe.subprocess, 'run', run), \
                patch.object(probe, 'SHA256', hashlib.sha256(b'fixture').hexdigest()):
            before = set(self.root.iterdir())
            if mode == 'success':
                probe.observe('3.12', weights)
            else:
                with self.assertRaises((OSError, ValueError)):
                    probe.observe('3.12', weights)
            self.assertEqual(set(self.root.iterdir()), before)
            create, = [cmd for cmd in calls if cmd[:2] == ['docker', 'create']]
            name = create[create.index('--name') + 1]
            self.assertNotEqual(name, 'trainingapp-tests')
            self.assertIn(['docker', 'rm', '-f', name], calls)
            copies = [cmd[2] for cmd in calls if cmd[:2] == ['docker', 'cp']]
            self.assertTrue(copies and all(src.startswith(name + ':') for src in copies))
            tests = [cmd for cmd in calls if 'pytest' in cmd]
            self.assertEqual(len(tests), int(mode in ('success', 'pytest_failure')))
            if tests:
                self.assertEqual(tests[0].count(probe.NODE), 1)


if __name__ == '__main__':
    unittest.main()