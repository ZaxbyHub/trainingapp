"""Synthetic controls for the Windows desktop gate."""
from importlib import import_module
import json
from pathlib import Path
import pytest
import xml.etree.ElementTree as ET

receipt = import_module('scripts.ci.windows-container.receipt')


class TestDesktopProof:
    @pytest.fixture(autouse=True)
    def setup_receipt(self, tmp_path):
        self.xml = tmp_path / 'suite.xml'
        root = ET.Element('testsuites')
        self.suite = ET.SubElement(root, 'testsuite', errors='0', failures='0')
        self.cases = []
        self.events = []
        for line in Path(receipt.__file__).with_name('required.jsonl').read_text('utf8').splitlines():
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

    def write_suite(self):
        self.suite.set('tests', str(len(self.suite)))
        self.suite.set('skipped', str(len(self.suite.findall('testcase/skipped'))))
        self.tree.write(self.xml, encoding='utf-8')

    def rejected_receipt(self, monkeypatch, native='0', run=None):
        monkeypatch.setenv('GITHUB_RUN_ID', self.context['run'])
        monkeypatch.setenv('GITHUB_RUN_ATTEMPT', self.context['attempt'])
        monkeypatch.setenv('CONTAINER_PYTHON_VERSION', self.context['runtime'])
        monkeypatch.setattr(receipt.desktop, 'run', run or (lambda: self.desktop))
        self.write_suite()
        output = self.xml.with_suffix('.json')
        assert receipt.main(self.xml, output, self.context['python'], native, self.context['checkout']) == 1
        report = json.loads(output.read_text('utf-8'))
        assert report['accepted'] is False
        return report

    def test_main_nonzero_native_exit(self, monkeypatch):
        report = self.rejected_receipt(monkeypatch, native='7')
        assert report['native_exit'] == 7
        assert report['paired_tk'] == 19
        assert report['error'] == 'nonzero container exit'

    def test_main_duplicate_junit(self, monkeypatch):
        self.suite.append(self.suite[0])
        report = self.rejected_receipt(monkeypatch)
        assert report['error'].startswith('duplicate or incomplete identity:')

    def test_main_counter_mismatch(self, monkeypatch):
        self.suite.set('failures', '1')
        report = self.rejected_receipt(monkeypatch)
        assert report['counts']['failures'] == 0
        assert report['error'] == 'inconsistent JUnit counters'

    def test_main_preserves_nonpasses_on_desktop_error(self, monkeypatch):
        def unavailable():
            raise RuntimeError('Tk unavailable')

        case = ET.SubElement(self.suite, 'testcase', classname='other', name='test_failed')
        ET.SubElement(case, 'failure', type='AssertionError')
        self.suite.set('failures', '1')
        report = self.rejected_receipt(monkeypatch, run=unavailable)
        assert report['error'] == 'Tk unavailable'
        assert report['counts']['failures'] == 1
        assert report['missing'] == []
        assert len(report['nonpasses']) == 20
        assert report['nonpasses'][-1] == dict(identity=['other', 'test_failed'], outcome='failure',
                                               type='AssertionError')
        assert all(entry['disposition'] == 'blocked' for entry in report['nonpasses'][:-1])

    def verify(self):
        self.write_suite()
        report = dict(self.context, nonpasses=[], native_exit=0, desktop=self.desktop)
        receipt.check(self.xml, report)
        assert report['paired_tk'] == 19
        assert report['passed'] == len(self.suite) - 19

    def test_exact(self):
        self.verify()

    @pytest.mark.parametrize('mutation', ['empty', 'suffix', 'module', 'line', 'reason'])
    def test_skip_detail_matches_hosted_reason_and_module(self, mutation):
        skip = self.cases[0][0]
        original = str(skip.text)
        skip.text = dict(empty=None, suffix=original + ' ', module=original.replace('tests', 'other'),
                         line=original.replace('115:', '0:'), reason=original.replace('—', '-'))[mutation]
        with pytest.raises(ValueError):
            self.verify()

    def test_missing_proof(self):
        self.desktop = {}
        with pytest.raises(KeyError):
            self.verify()

    @pytest.mark.parametrize('key,bad', [
        ('run', '13'), ('attempt', '2'), ('checkout', 'b' * 40), ('python', '3.12'),
        ('runtime', '3.11.14'), ('system', 'linux'), ('tk', 'x11'), ('exit', 1), ('exit', False),
    ])
    def test_context_and_native_status(self, key, bad):
        self.desktop[key] = bad
        with pytest.raises(ValueError):
            self.verify()

    @pytest.mark.parametrize('mutation', [
        'xpass', 'xfailed', 'skip', 'failure', 'duplicate', 'unknown',
        'empty', 'missing-phase', 'missing-case', 'extra-case',
    ])
    def test_ordinary_pass_only(self, mutation):
        node = self.events[1][0]
        replacements = {
            'xpass': [node, 'call', 'passed', True], 'xfailed': [node, 'call', 'skipped', True],
            'skip': [node, 'call', 'skipped', False], 'failure': [node, 'call', 'failed', False],
            'duplicate': self.events[4], 'unknown': ['unknown', 'call', 'passed', False],
        }
        if mutation in replacements:
            self.events[1] = replacements[mutation]
        else:
            self.desktop['events'] = {
                'empty': [], 'missing-phase': self.events[:-1], 'missing-case': self.events[3:],
                'extra-case': self.events + self.events[:3],
            }[mutation]
        with pytest.raises(ValueError):
            self.verify()

    @pytest.mark.parametrize('mutation', ['message', 'type', 'extra', 'missing'])
    def test_container_identity_reason_and_type(self, mutation):
        case = self.cases[0]
        if mutation in ('message', 'type'):
            case[0].set(mutation, 'pytest.xfail')
        elif mutation == 'extra':
            extra = ET.SubElement(self.suite, 'testcase', classname='other', name='test_other')
            ET.SubElement(extra, 'skipped', case[0].attrib)
        else:
            self.suite.remove(case)
        with pytest.raises(ValueError):
            self.verify()
