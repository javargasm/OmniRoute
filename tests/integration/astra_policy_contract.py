"""Run the gateway's policy cases against the real worker reader, without media tools."""
import json
import os
import sys
import tempfile
from pathlib import Path

if sys.version_info < (3, 10):
    sys.exit(77)
sys.path.insert(0, 'deploy/systemd')
import astra_worker as worker


def verify(case):
    raw = case['raw']
    worker.POLICY.write_bytes(raw.encode('utf-8'))
    try:
        revision, keys = worker.load_policy()
    except (worker.Failure, ValueError):
        assert not case['valid'], raw
        assert not (worker.STATE / 'revision').exists(), raw
        return
    assert case['valid'], raw
    grant = next(iter(keys.values()), None)
    owner = dict(keyId='k', workspaceId='w', principalId='p', connectionId='c', revision=revision)
    if grant:
        for name in ('keyId', 'workspaceId', 'principalId'):
            owner[name] = grant[name]
        owner['connectionId'] = grant['connectionIds'][0]
    try:
        worker.authorize(owner)
    except worker.Failure as error:
        assert error.status == 403 and not case['allowed'], raw
    else:
        assert case['allowed'], raw


worker.POLICY_UID = os.getuid()
os.umask(0o077)
for case in json.load(sys.stdin):
    with tempfile.TemporaryDirectory() as directory:
        worker.STATE = Path(directory)
        worker.POLICY = worker.STATE / 'policy'
        verify(case)
