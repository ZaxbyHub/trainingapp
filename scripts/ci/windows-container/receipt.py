"""Check the full Windows JUnit. No Linux-backed exceptions established.

required.jsonl = unique (classname, name) pairs. Origin: the pairs common to
both Windows artifacts 17346037653 and 17345179484 at
b9aa0dea91dd9b0bc1a61da90933e28f0a732150, replacing the eval module collection
placeholder with its one real test, plus the CI guard cases from 1776ff3 and
#531, the transcription import cases and the receipt controls. New passing cases are welcome.

known_nonpasses.jsonl = the skips that this suite had in run
51409849607 (the same on both Python versions), without the paired Tk cases
and the tests that run again since then.
They are accepted but never counted as passes. The identity, type and reason
must all match. A row whose test now passes or is absent is stale: remove it.

Review each rename, removal and register change explicitly. All expected
counts come from the two files.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import xml.etree.ElementTree as ET

if __package__:
    from . import desktop
else:
    import desktop

REQUIRED = Path(__file__).with_name('required.jsonl')
KNOWN = Path(__file__).with_name('known_nonpasses.jsonl')
ACCEPTED = ('known-nonpass', 'paired-windows-desktop')


def rows(path):
    return [json.loads(line) for line in path.read_text('utf-8').splitlines()]


def required_identities():
    keys = [tuple(row) for row in rows(REQUIRED)]
    required = set(keys)
    if len(required) != len(keys):
        raise ValueError('invalid required inventory')
    return required


def known_nonpasses(required, tk):
    known = {}
    for row in rows(KNOWN):
        if (set(row) != {'classname', 'name', 'type', 'reason'}
                or row['type'] not in ('pytest.skip', 'pytest.xfail')
                or not all(isinstance(value, str) and value.strip() for value in row.values())):
            raise ValueError(f'invalid known nonpass: {row}')
        key = row['classname'], row['name']
        if key in known or key in tk or key not in required:
            raise ValueError(f'duplicate, paired Tk or not required known nonpass: {key}')
        known[key] = row['type'], row['reason']
    return known


def check(path, report, *, run_desktop=None):
    required = required_identities()
    tk = desktop.identities(required)
    known = known_nonpasses(required, tk)
    data = path.read_bytes()
    report['junit_sha256'] = hashlib.sha256(data).hexdigest()
    root = ET.fromstring(data)
    if root.tag != 'testsuites' or len(root) != 1 or root[0].tag != 'testsuite':
        raise ValueError('expected one pytest suite')
    suite = root[0]
    seen = set()
    counts = dict(tests=0, skipped=0, errors=0, failures=0)
    report['counts'] = counts
    for case in suite:
        if case.tag != 'testcase' or len(case) > 1:
            raise ValueError('unexpected JUnit structure')
        key = case.attrib['classname'], case.attrib['name']
        if key in seen or not key[1] or (not key[0] and not len(case)):
            raise ValueError(f'duplicate or incomplete identity: {key}')
        seen.add(key)
        counts['tests'] += 1
        if len(case):
            node = case[0]
            field = {'skipped': 'skipped', 'error': 'errors', 'failure': 'failures'}[node.tag]
            counts[field] += 1
            entry = dict(identity=key, outcome=node.tag, type=node.get('type'))
            if node.tag == 'skipped':
                # The body has a path and a line number. Match only the reason.
                match = known.get(key) == (node.get('type'), node.get('message'))
                entry.update(reason=node.get('message'), detail=node.text, linux_proof=None,
                             disposition='known-nonpass' if match else 'blocked')
            report['nonpasses'].append(entry)
    nonpasses = report['nonpasses']
    report['missing'] = sorted(required - seen)
    report['stale'] = sorted(set(known) - {entry['identity'] for entry in nonpasses})
    report['passed'] = len(seen) - len(nonpasses)
    report['minimum_passed'] = len(required) - len(known) - len(tk)
    report['known_nonpass'] = sum(e.get('disposition') == 'known-nonpass' for e in nonpasses)
    if any(suite.get(k) != str(v) or root.get(k, str(v)) != str(v) for k, v in counts.items()):
        raise ValueError('inconsistent JUnit counters')
    # Keep container diagnostics even if the host cannot initialize Tk.
    if run_desktop is not None:
        report['desktop'] = run_desktop()
    desktop.verify(report, required)
    report['paired_tk'] = 0
    # Pytest repeats the reason in the body after the source location.
    # Line numbers change with edits; the module and reason must not.
    location = 'C:\\src\\' + desktop.MODULE.replace('/', '\\')
    detail = re.compile(re.escape(location) + r':[1-9][0-9]*: ' + re.escape(desktop.REASON))
    for entry in nonpasses:
        if (entry['identity'] in tk and entry['outcome'] == 'skipped'
                and entry['type'] == 'pytest.skip' and entry['reason'] == desktop.REASON
                and detail.fullmatch(entry['detail'] or '')):
            entry['disposition'] = 'paired-windows-desktop'
            report['paired_tk'] += 1
    unlisted = [e['identity'] for e in nonpasses if e.get('disposition') not in ACCEPTED]
    problems = [f'{len(found)} {label}: {found[:5]}' for label, found in (
        ('missing tests', report['missing']),
        ('failed or unlisted nonpasses', unlisted),
        ('stale known nonpasses', report['stale']),
    ) if found]
    if problems:
        raise ValueError('; '.join(problems))
    if report['passed'] < report['minimum_passed']:
        raise ValueError('too few passes')
    if report['native_exit'] != 0:
        raise ValueError('nonzero container exit')


def main(source, output, python, native, checkout):
    report = dict(accepted=False, full_suite_passed=False, python=python, native_exit=int(native), checkout=checkout,
                  run=os.getenv('GITHUB_RUN_ID'), attempt=os.getenv('GITHUB_RUN_ATTEMPT'),
                  runtime=os.getenv('CONTAINER_PYTHON_VERSION'), nonpasses=[])
    try:
        check(Path(source), report, run_desktop=desktop.run)
        report['accepted'] = True
        report['full_suite_passed'] = not report['known_nonpass']
    except Exception as exc:  # Include failed Tk initialization in the rejected receipt.
        report['error'] = str(exc)
    Path(output).write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print('Windows receipt:', report.get('counts'), 'passed:', report.get('passed'),
          'known_nonpass (not passes):', report.get('known_nonpass'),
          'paired_tk:', report.get('paired_tk'),
          'full_suite_passed:', report['full_suite_passed'],
          'accepted:', report['accepted'], ascii(report.get('error', '')))
    return int(not report['accepted'])


if __name__ == '__main__':
    sys.exit(main(*sys.argv[1:]))
