"""Check the full Windows JUnit. No Linux-backed exceptions established.

required.jsonl = unique (classname, name) pairs common to both Windows
artifacts 17346037653 and 17345179484 at b9aa0dea91dd9b0bc1a61da90933e28f0a732150,
replacing the eval module collection placeholder with its one real test.
Added 16 CI guard cases from 1776ff3, 34 desktop receipt controls and 21 SlowDisk controls.
Review renames/removals explicitly; new passing cases are welcome.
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


def check(path, report, *, run_desktop=None):
    inventory = Path(__file__).with_name('required.jsonl')
    keys = [tuple(json.loads(line)) for line in inventory.read_text('utf-8').splitlines()]
    required = set(keys)
    if len(required) != len(keys) or len(required) < 3849:
        raise ValueError('invalid required inventory')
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
                entry.update(reason=node.get('message'), detail=node.text,
                             linux_proof=None, disposition='blocked')
            report['nonpasses'].append(entry)
    report['missing'] = sorted(required - seen)
    report['passed'] = len(seen) - len(report['nonpasses'])
    if any(suite.get(k) != str(v) or root.get(k, str(v)) != str(v) for k, v in counts.items()):
        raise ValueError('inconsistent JUnit counters')
    # Keep container diagnostics even if the host cannot initialize Tk.
    if run_desktop is not None:
        report['desktop'] = run_desktop()
    keys = desktop.verify(report, required)
    report['paired_tk'] = 0
    # Pytest repeats the reason in the body after the source location.
    # Line numbers change with edits; the module and reason must not.
    location = 'C:\\src\\' + desktop.MODULE.replace('/', '\\')
    detail = re.compile(re.escape(location) + r':[1-9][0-9]*: ' + re.escape(desktop.REASON))
    for entry in report['nonpasses']:
        if (entry['identity'] in keys and entry['outcome'] == 'skipped'
                and entry['type'] == 'pytest.skip' and entry['reason'] == desktop.REASON
                and detail.fullmatch(entry['detail'] or '')):
            entry['disposition'] = 'paired-windows-desktop'
            report['paired_tk'] += 1
    if (report['missing'] or len(report['nonpasses']) != report['paired_tk']
            or report['passed'] < 3816):
        raise ValueError('missing or nonpassing tests; only paired Windows Tk skips allowed')
    if report['native_exit'] != 0:
        raise ValueError('nonzero container exit')


def main(source, output, python, native, checkout):
    report = dict(accepted=False, python=python, native_exit=int(native), checkout=checkout,
                  run=os.getenv('GITHUB_RUN_ID'), attempt=os.getenv('GITHUB_RUN_ATTEMPT'),
                  nonpasses=[])
    try:
        report['runtime'] = os.environ['CONTAINER_PYTHON_VERSION']
        check(Path(source), report, run_desktop=desktop.run)
        report['accepted'] = True
    except Exception as exc:  # Include failed Tk initialization in the rejected receipt.
        report['error'] = str(exc)
    Path(output).write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print('Windows receipt:', report.get('counts'), 'paired_tk:', report.get('paired_tk'),
          'accepted:', report['accepted'], report.get('error', ''))
    return int(not report['accepted'])


if __name__ == '__main__':
    sys.exit(main(*sys.argv[1:]))
