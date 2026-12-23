"""Synthetic controls: python -m unittest discover -s scripts/ci/windows-container."""
import json
from pathlib import Path
import tempfile
import unittest
import xml.etree.ElementTree as ET

import receipt


class DesktopProof(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.xml = Path(tmp.name) / 'suite.xml'
        root = ET.Element('testsuites')
        self.suite = ET.SubElement(root, 'testsuite', errors='0', failures='0')
        self.cases = []
        self.events = []
        for line in Path(__file__).with_name('required.jsonl').read_text('utf8').splitlines():
            cls, name = json.loads(line)
            case = ET.SubElement(self.suite, 'testcase', classname=cls, name=name)
            if cls.startswith('tests.test_progress_animation_wm_delete.'):
                ET.SubElement(case, 'skipped', type='pytest.skip', message='Tests require real tkinter/Tcl display — fragile in CI full-suite due to tkinter state pollution from prior test modules')
                case[0].text = (r'C:\src\tests\test_progress_animation_wm_delete.py:115: '
                                + case[0].attrib['message'])
                self.cases.append(case)
                node = 'tests/test_progress_animation_wm_delete.py::' + cls.split('.')[-1] + '::' + name
                for phase in ('setup', 'call', 'teardown'):
                    self.events.append([node, phase, 'passed', False])
        self.tree = ET.ElementTree(root)
        self.context = dict(run='12', attempt='3', checkout='a' * 40, runtime='3.11.15', python='3.11')
        self.desktop = dict(self.context, system='win32', tk='win32', exit=0, events=self.events)

    def verify(self):
        self.suite.set('tests', str(len(self.suite)))
        self.suite.set('skipped', str(len(self.suite.findall('testcase/skipped'))))
        self.tree.write(self.xml, encoding='utf-8')
        report = dict(self.context, nonpasses=[], native_exit=0, desktop=self.desktop)
        receipt.check(self.xml, report)
        self.assertEqual(report['paired_tk'], 19)
        self.assertEqual(report['passed'], len(self.suite) - 19)

    def test_exact(self):
        self.verify()

    def test_skip_detail_matches_hosted_reason_and_module(self):
        skip = self.cases[0][0]
        original = str(skip.text)
        for detail in (None, original + ' ', original.replace('tests', 'other'),
                       original.replace('115:', '0:'), original.replace('—', '-')):
            with self.subTest(detail=detail), self.assertRaises(ValueError):
                skip.text = detail
                self.verify()

    def test_missing_proof(self):
        self.desktop = {}
        with self.assertRaises(KeyError):
            self.verify()

    def test_context_and_native_status(self):
        for key, bad in [('run', '13'), ('attempt', '2'), ('checkout', 'b' * 40),
                         ('python', '3.12'), ('runtime', '3.11.14'), ('system', 'linux'),
                         ('tk', 'x11'), ('exit', 1), ('exit', False)]:
            original = self.desktop[key]
            with self.subTest(key=key, bad=bad), self.assertRaises(ValueError):
                self.desktop[key] = bad
                self.verify()
            self.desktop[key] = original

    def test_ordinary_pass_only(self):
        node = self.events[1][0]
        for event in ([node, 'call', 'passed', True], [node, 'call', 'skipped', True],
                      [node, 'call', 'skipped', False], [node, 'call', 'failed', False],
                      self.events[4], ['unknown', 'call', 'passed', False]):
            with self.subTest(event=event), self.assertRaises(ValueError):
                self.desktop['events'] = [self.events[0], event, *self.events[2:]]
                self.verify()
        for events in ([], self.events[:-1], self.events[3:], self.events + self.events[:3]):
            with self.subTest(count=len(events)), self.assertRaises(ValueError):
                self.desktop['events'] = events
                self.verify()

    def test_container_identity_reason_and_type(self):
        case = self.cases[0]
        for attr in ('message', 'type'):
            original = case[0].attrib[attr]
            case[0].set(attr, 'pytest.xfail')
            with self.subTest(attr=attr), self.assertRaises(ValueError):
                self.verify()
            case[0].set(attr, original)
        extra = ET.SubElement(self.suite, 'testcase', classname='other', name='test_other')
        ET.SubElement(extra, 'skipped', case[0].attrib)
        with self.assertRaises(ValueError):
            self.verify()
        self.suite.remove(extra)
        self.suite.remove(case)
        with self.assertRaises(ValueError):
            self.verify()
