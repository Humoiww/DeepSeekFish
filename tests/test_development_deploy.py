import importlib.util
import json
import sqlite3
from pathlib import Path
from tempfile import TemporaryDirectory, mkdtemp
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from uuid import uuid4


SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/development/deploy.py'
spec = importlib.util.spec_from_file_location('development_deploy', SCRIPT)
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)

OPTIONAL = (
    ('deepseekfish-tailnet.service', 'deepseekfish-tailnet.socket'),
    ('deepseekfish-windows-workspace.service', 'deepseekfish-windows-workspace.socket',
     'deepseekfish-windows-workspace-dev.socket'),
    ('deepseekfish-capture.service', 'deepseekfish-capture.socket'),
    ('deepseekfish-ask-gpt.service', 'deepseekfish-ask-gpt.socket'),
)


class DeploymentRedLines(unittest.TestCase):
    def release(self, failure=None):
        self.assertEqual(deploy.APP, Path('/srv/deepseekfish/app'))
        with TemporaryDirectory(prefix='fish-release-test-') as root:
            base = Path(root)
            app = base / 'app'
            dev = base / 'development'
            state = dev / 'runtime'
            journal = state / 'switch.json'
            name = 'src/example.ts'
            ticket, task = str(uuid4()), str(uuid4())
            bundle = state / 'packages' / ticket
            for folder in (app/'src', bundle/'src', state/'data', state/'deploy', state/'results', base/'backups'):
                folder.mkdir(parents=True)
            target = app / name
            old, new = b'export const version = 1;\n', b'export const version = 2;\n'
            target.write_bytes(old)
            target.chmod(0o640)
            (bundle/name).write_bytes(new)
            (dev/'owner').write_text('20002\n')

            self.assertEqual(deploy.OPTIONAL_SERVICES, OPTIONAL)
            services = [*deploy.SERVICES, *(unit[0] for unit in OPTIONAL)]
            sockets = [socket for _, *sockets in OPTIONAL for socket in sockets]
            units = [*sockets, *services]
            service_pid = dict(zip(services, range(100, 100 + len(services))))
            active = {*deploy.SERVICES, *sockets, deploy.QQ_PATH}
            actions, starts, health_reads, replacements = [], [], [], []
            replace = deploy.os.replace

            def backup(*, prefix, dir):
                self.assertEqual(dir, '/srv/deepseekfish/backups')
                return mkdtemp(prefix=prefix, dir=base/'backups')

            def system(command, *args, check=True):
                unit = args[-1]
                if command == 'show':
                    value = ('loaded' if unit in units else 'not-found') if '--property=LoadState' in args else service_pid[unit]
                    return SimpleNamespace(stdout=str(value) + '\n')
                if command == 'is-enabled':
                    return SimpleNamespace(stdout='enabled\n' if unit in sockets else 'static\n')
                if command == 'is-active':
                    return SimpleNamespace(returncode=0 if unit in active else 3)
                actions.append((command, *args))
                if command == 'stop':
                    active.difference_update(args)
                elif command == 'start':
                    active.update(args)
                    for service in service_pid.keys() & set(args):
                        service_pid[service] += 100
                    if args[0] != deploy.QQ_PATH:
                        starts.append(target.read_bytes())
                else:
                    self.assertEqual(command, 'reset-failed')

            def health(url, *, timeout):
                self.assertEqual(url, 'http://127.0.0.1:17862/')
                contents = target.read_bytes()
                health_reads.append(contents)
                status = 503 if failure == 'SERVICE_HEALTH_FAILED' and contents == new else 200
                response = unittest.mock.MagicMock()
                response.__enter__.return_value.status = status
                return response

            def track_replace(source, destination):
                if Path(destination) == target:
                    self.assertEqual(Path(source).parent, target.parent)
                    replacements.append(Path(source).read_bytes())
                replace(source, destination)

            request = state / 'deploy' / f'{ticket}.json'
            with (patch.multiple(deploy, APP=app, DEV=dev, STATE=state, JOURNAL=journal),
                  patch.object(deploy.tempfile, 'mkdtemp', side_effect=backup),
                  patch.object(deploy, 'system', side_effect=system),
                  patch.object(deploy.time, 'sleep'),
                  patch.object(deploy.urllib.request, 'build_opener', return_value=SimpleNamespace(open=health)),
                  patch.object(deploy.os, 'replace', side_effect=track_replace)):
                previous = deploy.revision()
                target.write_bytes(new)
                candidate = deploy.revision()
                target.write_bytes(old)
                if failure == 'CANDIDATE_REVISION_MISMATCH':
                    candidate = 'a' * 64
                intent = dict(ticket=ticket, task=task, version=1, base=previous, candidate=candidate,
                              grant='b' * 64, changes=[dict(name=name, old=deploy.sha(old), next=deploy.sha(new))])
                request.write_text(json.dumps(intent))
                with sqlite3.connect(state/'data/development.sqlite') as db:
                    db.execute('CREATE TABLE development(id TEXT PRIMARY KEY, phase TEXT, body TEXT)')
                    db.execute('INSERT INTO development VALUES (?,?,?)',
                               (task, 'deploy', json.dumps({**intent, 'owner': '20002'})))

                deploy.apply(request)
                receipt = json.loads((state/'results'/f'{ticket}.json').read_text())
                self.assertEqual(deploy.revision(), previous if failure else candidate)

            stop = [('stop', *sockets, deploy.QQ_PATH), ('stop', *services)]
            start = [('start', *units), ('start', deploy.QQ_PATH)]
            restore = [*stop, ('reset-failed', *units, deploy.QQ_PATH), *start]
            self.assertEqual(receipt['before'], previous)
            self.assertEqual(receipt['pids'], list(service_pid.values()))
            self.assertTrue(set(units) <= active)
            self.assertEqual(target.stat().st_mode & 0o777, 0o640)
            self.assertFalse(request.exists())
            self.assertFalse(journal.exists())

            if failure:
                self.assertEqual((receipt['state'], receipt['reason'], receipt['revision']),
                                 ('rolled_back', failure, previous))
                self.assertEqual(target.read_bytes(), old)
                self.assertEqual(replacements, [new, old])
                tried_candidate = failure == 'SERVICE_HEALTH_FAILED'
                self.assertEqual(starts, [new, old] if tried_candidate else [old])
                self.assertEqual(actions, [*stop, *(start if tried_candidate else []), *restore])
                self.assertEqual(health_reads[-1], old)
                self.assertEqual(new in health_reads, tried_candidate)
            else:
                self.assertEqual((receipt['state'], receipt['revision']), ('switched', candidate))
                self.assertEqual(target.read_bytes(), new)
                self.assertEqual(replacements, [new])
                self.assertEqual(starts, [new])
                self.assertEqual(actions, [*stop, *start])
                self.assertEqual(health_reads, [new])

    def test_atomic_release_restarts_enabled_units_and_checks_health(self):
        self.release()

    def test_failed_candidate_or_health_check_rolls_back_atomically(self):
        for failure in ('CANDIDATE_REVISION_MISMATCH', 'SERVICE_HEALTH_FAILED'):
            with self.subTest(failure=failure):
                self.release(failure)
