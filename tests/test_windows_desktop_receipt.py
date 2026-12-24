"""Synthetic controls for the Windows desktop gate."""
from importlib import import_module
import json
import re
import subprocess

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
        self.known = {(row['classname'], row['name']): row for row in receipt.rows(receipt.KNOWN)}
        self.listed = []
        for cls, name in receipt.rows(receipt.REQUIRED):
            case = ET.SubElement(self.suite, 'testcase', classname=cls, name=name)
            row = self.known.get((cls, name))
            if row:
                ET.SubElement(case, 'skipped', type=row['type'], message=row['reason']).text = (
                    r'C:\src\tests\moved.py:7: ' + row['reason'])
                self.listed.append(case)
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

    def receipt_report(self, monkeypatch, accepted, native='0', run=None):
        monkeypatch.setenv('GITHUB_RUN_ID', self.context['run'])
        monkeypatch.setenv('GITHUB_RUN_ATTEMPT', self.context['attempt'])
        monkeypatch.setenv('CONTAINER_PYTHON_VERSION', self.context['runtime'])
        monkeypatch.setattr(receipt.desktop, 'run', run or (lambda: self.desktop))
        self.write_suite()
        output = self.xml.with_suffix('.json')
        code = receipt.main(self.xml, output, self.context['python'], native, self.context['checkout'])
        report = json.loads(output.read_text('utf-8'))
        assert (code, report['accepted']) == (int(not accepted), accepted)
        return report

    def rejected_receipt(self, monkeypatch, native='0', run=None):
        return self.receipt_report(monkeypatch, False, native, run)

    def test_main_accepts_only_listed_nonpasses(self, monkeypatch):
        report = self.receipt_report(monkeypatch, True)
        assert 'error' not in report
        assert report['full_suite_passed'] is False
        assert report['known_nonpass'] == len(self.known) > 0
        assert report['passed'] == report['minimum_passed'] == len(self.suite) - len(self.known) - 19
        dispositions = [entry['disposition'] for entry in report['nonpasses']]
        assert dispositions.count('known-nonpass') == len(self.known)
        assert dispositions.count('paired-windows-desktop') == 19
        assert len(dispositions) == len(self.known) + 19

    def test_main_missing_runtime_keeps_evidence(self, monkeypatch):
        self.context['runtime'] = ''
        report = self.rejected_receipt(monkeypatch)
        assert report['error'] == 'invalid or mismatched desktop runtime'
        assert report['counts']['tests'] == len(self.suite)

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
        assert report['stale'] == []
        assert report['known_nonpass'] == len(self.known)
        assert len(report['nonpasses']) == len(self.known) + 20
        assert report['nonpasses'][-1] == dict(identity=['other', 'test_failed'], outcome='failure',
                                               type='AssertionError')
        blocked = [entry['identity'] for entry in report['nonpasses'][:-1]
                   if entry['disposition'] != 'known-nonpass']
        assert len(blocked) == 19
        assert all(cls.startswith(receipt.desktop.PREFIX) for cls, _ in blocked)

    def verify(self):
        self.write_suite()
        report = dict(self.context, nonpasses=[], native_exit=0, desktop=self.desktop)
        receipt.check(self.xml, report)
        assert report['paired_tk'] == 19
        assert report['known_nonpass'] == len(self.known)
        assert report['passed'] == len(self.suite) - len(self.known) - 19

    def reject(self, message):
        with pytest.raises(ValueError, match=message):
            self.verify()

    def test_exact(self):
        self.verify()

    @pytest.mark.parametrize('mutation', ['empty', 'suffix', 'module', 'line', 'reason'])
    def test_skip_detail_matches_hosted_reason_and_module(self, mutation):
        skip = self.cases[0][0]
        original = str(skip.text)
        skip.text = dict(empty=None, suffix=original + ' ', module=original.replace('tests', 'other'),
                         line=original.replace('115:', '0:'), reason=original.replace('—', '-'))[mutation]
        self.reject('^1 failed or unlisted nonpasses: .*' + re.escape(self.cases[0].attrib['name']))

    def test_missing_proof(self):
        self.desktop = {}
        with pytest.raises(KeyError, match='checkout'):
            self.verify()

    @pytest.mark.parametrize('key,bad', [
        ('run', '13'), ('attempt', '2'), ('checkout', 'b' * 40), ('python', '3.12'),
        ('runtime', '3.11.14'), ('system', 'linux'), ('tk', 'x11'), ('exit', 1), ('exit', False),
    ])
    def test_context_and_native_status(self, key, bad):
        self.desktop[key] = bad
        self.reject(f'invalid or mismatched desktop {key}' if key in self.context
                    else 'Windows desktop run unavailable or failed')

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
        self.reject('not an ordinary pass' if mutation in ('xpass', 'xfailed', 'skip', 'failure')
                    else 'missing, extra or duplicate desktop identity/phase')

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
        self.reject('^1 missing tests: ' if mutation == 'missing'
                    else '^1 failed or unlisted nonpasses: ')

    @pytest.mark.parametrize('mutation', ['unlisted', 'reason', 'type', 'failure', 'error'])
    def test_known_nonpass_needs_exact_match(self, mutation):
        case = self.listed[0]
        if mutation == 'unlisted':
            # A required test that passed before starts to skip for a listed reason.
            case = next(c for c in self.suite if not len(c))
            ET.SubElement(case, 'skipped', self.listed[0][0].attrib)
        elif mutation == 'reason':
            case[0].set('message', case[0].attrib['message'] + ' ')
        elif mutation == 'type':
            case[0].set('type', 'pytest.xfail')
        else:
            case.remove(case[0])
            ET.SubElement(case, mutation, message=self.known[tuple(case.attrib.values())]['reason'])
            self.suite.set({'failure': 'failures', 'error': 'errors'}[mutation], '1')
        self.reject('^1 failed or unlisted nonpasses: .*' + re.escape(case.attrib['name']))

    def test_known_nonpass_that_passes_is_stale(self):
        case = self.listed[0]
        case.remove(case[0])
        self.reject('^1 stale known nonpasses: .*' + re.escape(case.attrib['name']))

    def test_known_nonpass_that_is_absent_is_missing_and_stale(self):
        self.suite.remove(self.listed[0])
        self.reject('^1 missing tests: .*; 1 stale known nonpasses: ')

    @pytest.mark.parametrize('mutation', [
        'duplicate', 'not-required', 'paired-tk', 'empty-reason', 'bad-type', 'extra-field',
    ])
    def test_register_is_validated(self, monkeypatch, tmp_path, mutation):
        rows = receipt.rows(receipt.KNOWN)
        first = dict(rows[0])
        rows.append({
            'duplicate': first, 'not-required': dict(first, name='test_vanished'),
            'paired-tk': dict(first, **self.cases[0].attrib),
            'empty-reason': dict(first, reason=' '), 'bad-type': dict(first, type='failure'),
            'extra-field': dict(first, note='x'),
        }[mutation])
        register = tmp_path / 'register.jsonl'
        register.write_text(''.join(json.dumps(row) + '\n' for row in rows), encoding='utf-8')
        monkeypatch.setattr(receipt, 'KNOWN', register)
        self.reject('duplicate, paired Tk or not required known nonpass'
                    if mutation in ('duplicate', 'not-required', 'paired-tk') else 'invalid known nonpass')

    def test_required_inventory_rejects_duplicates(self, monkeypatch, tmp_path):
        rows = receipt.rows(receipt.REQUIRED)
        inventory = tmp_path / 'required.jsonl'
        inventory.write_text(''.join(json.dumps(row) + '\n' for row in rows + rows[:1]), encoding='utf-8')
        monkeypatch.setattr(receipt, 'REQUIRED', inventory)
        self.reject('^invalid required inventory$')

    def desktop_child(self, monkeypatch, tmp_path, source, timeout):
        script = tmp_path / 'child.py'
        script.write_text(source, encoding='utf-8')
        monkeypatch.setenv('GITHUB_SHA', self.context['checkout'])
        monkeypatch.setattr(receipt.desktop, 'runtime', lambda checkout: self.context['runtime'])
        monkeypatch.setattr(receipt.desktop, 'SCRIPT', str(script))
        monkeypatch.setattr(receipt.desktop, 'TIMEOUT', timeout)

    def test_desktop_child_result(self, monkeypatch, tmp_path):
        self.desktop_child(monkeypatch, tmp_path, (
            'import json, pathlib, sys\n'
            'assert sys.argv[1] == "exercise"\n'
            'pathlib.Path(sys.argv[2]).write_text(json.dumps({"exit": 0, "events": []}))\n'), 60)
        monkeypatch.setenv('GITHUB_RUN_ID', '12')
        monkeypatch.setenv('GITHUB_RUN_ATTEMPT', '3')
        assert receipt.desktop.run() == dict(self.context, exit=0, events=[])

    def test_desktop_hang_keeps_evidence(self, monkeypatch, tmp_path):
        self.desktop_child(monkeypatch, tmp_path, 'import time\ntime.sleep(60)\n', 1)
        report = self.rejected_receipt(monkeypatch, run=receipt.desktop.run)
        assert re.search(r'child\.py.* timed out after ', report['error'])
        assert report['known_nonpass'] == len(self.known)
        assert report['counts']['tests'] == len(self.suite)

    def test_desktop_child_failure(self, monkeypatch, tmp_path):
        self.desktop_child(monkeypatch, tmp_path, 'raise SystemExit(3)\n', 60)
        with pytest.raises(subprocess.CalledProcessError, match='exit status 3'):
            receipt.desktop.run()
