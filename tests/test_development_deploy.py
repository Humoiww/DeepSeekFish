import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import call, patch


SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/development/deploy.py'
spec = importlib.util.spec_from_file_location('development_deploy', SCRIPT)
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)
TAILNET, TAILNET_SOCKET = deploy.OPTIONAL_SERVICES[0]
WINDOWS, WINDOWS_SOCKET, WINDOWS_DEV_SOCKET = deploy.OPTIONAL_SERVICES[1]
CAPTURE = 'deepseekfish-capture.service'
CAPTURE_SOCKET = 'deepseekfish-capture.socket'


class ReleaseUnitsTest(unittest.TestCase):
    def select_units(self, states):
        def system(command, *args, check=True):
            loaded, active, enabled = states.get(args[-1], ('not-found', False, ''))
            if command == 'show':
                return SimpleNamespace(stdout=loaded + '\n')
            if command == 'is-active':
                return SimpleNamespace(returncode=0 if active else 3)
            self.assertEqual(command, 'is-enabled')
            return SimpleNamespace(stdout=enabled + '\n')

        with patch.object(deploy, 'system', side_effect=system):
            return deploy.release_units()

    def test_optional_units_use_service_or_socket_activation(self):
        select = self.select_units
        base = list(deploy.SERVICES)
        self.assertEqual(select({}), (base, []))
        self.assertEqual(select({TAILNET: ('loaded', False, 'static'),
                                 TAILNET_SOCKET: ('loaded', False, 'disabled')}), (base, []))
        self.assertEqual(select({WINDOWS_SOCKET: ('loaded', True, 'enabled')}), (base, []))
        self.assertEqual(select({CAPTURE: ('loaded', False, 'static'),
                                 CAPTURE_SOCKET: ('loaded', False, 'disabled')}), (base, []))
        services, sockets = select({TAILNET: ('loaded', False, 'static'),
                                    TAILNET_SOCKET: ('loaded', False, 'enabled'),
                                    WINDOWS: ('loaded', True, 'disabled'),
                                    WINDOWS_SOCKET: ('loaded', False, 'disabled'),
                                    CAPTURE: ('loaded', False, 'static'),
                                    CAPTURE_SOCKET: ('loaded', False, 'enabled')})
        self.assertEqual(services, [*base, TAILNET, WINDOWS, CAPTURE])
        self.assertEqual(sockets, [TAILNET_SOCKET, WINDOWS_SOCKET, CAPTURE_SOCKET])

    def test_windows_can_activate_with_only_the_primary_socket_loaded(self):
        states = {WINDOWS: ('loaded', False, 'static'),
                  WINDOWS_SOCKET: ('loaded', False, 'enabled')}
        self.assertEqual(self.select_units(states),
                         ([*deploy.SERVICES, WINDOWS], [WINDOWS_SOCKET]))

    def test_either_loaded_windows_socket_activates_both(self):
        sockets = [WINDOWS_SOCKET, WINDOWS_DEV_SOCKET]
        inactive = ('loaded', False, 'disabled')
        states = {WINDOWS: ('loaded', False, 'static'), WINDOWS_SOCKET: inactive, WINDOWS_DEV_SOCKET: inactive}
        self.assertEqual(self.select_units(states), (list(deploy.SERVICES), []))
        for socket in sockets:
            for active, enabled in [(True, 'disabled'), (False, 'enabled')]:
                with self.subTest(socket=socket, active=active, enabled=enabled):
                    activated = {**states, socket: ('loaded', active, enabled)}
                    self.assertEqual(self.select_units(activated), ([*deploy.SERVICES, WINDOWS], sockets))

    def test_rollback_restarts_recorded_units_and_checks_them(self):
        services = [*deploy.SERVICES, TAILNET, WINDOWS, CAPTURE]
        sockets = [TAILNET_SOCKET, WINDOWS_SOCKET, WINDOWS_DEV_SOCKET, CAPTURE_SOCKET]
        info = {'services': services, 'sockets': sockets, 'qq_path': True,
                'backup': '/unused', 'changes': [], 'base': 'before'}
        with (patch.object(deploy, 'system') as system, patch.object(deploy, 'json_write'),
              patch.object(deploy, 'revision', return_value='before'),
              patch.object(deploy, 'healthy', return_value=[1, 2, 3, 4, 5]) as healthy,
              patch.object(deploy, 'finish') as finish):
            deploy.rollback(info, 'SERVICE_HEALTH_FAILED')

        self.assertEqual(system.call_args_list, [
            call('stop', *sockets, deploy.QQ_PATH),
            call('stop', *services),
            call('reset-failed', *sockets, *services, deploy.QQ_PATH),
            call('start', *sockets, *services),
            call('start', deploy.QQ_PATH),
        ])
        healthy.assert_called_once_with(info)
        finish.assert_called_once_with(info, 'rolled_back', reason='SERVICE_HEALTH_FAILED',
                                       revision='before', pids=[1, 2, 3, 4, 5])

    def test_health_waits_for_a_new_capture_pid_and_active_socket(self):
        services = [*deploy.SERVICES, CAPTURE]
        info = {'services': services, 'sockets': [CAPTURE_SOCKET]}
        before = [1, 2, 3]
        after = [4, 5, 6]
        socket_active = iter([False, True])
        with (patch.object(deploy, 'pids', side_effect=[[4, 5, 3], after, after]) as pids,
              patch.object(deploy, 'active', side_effect=lambda unit: unit != CAPTURE_SOCKET or next(socket_active)),
              patch.object(deploy.time, 'sleep'), patch.object(deploy.urllib.request, 'build_opener') as opener):
            opener.return_value.open.return_value.__enter__.return_value.status = 200
            self.assertEqual(deploy.healthy(info, before), after)

        self.assertEqual(pids.call_args_list, [call(services)] * 3)

    def test_legacy_journal_keeps_its_original_restart_plan(self):
        info = {'qq_path': True}
        with patch.object(deploy, 'system') as system:
            deploy.stop_units(info)
            deploy.start_units(info)
        self.assertEqual(system.call_args_list, [
            call('stop', deploy.QQ_PATH),
            call('stop', *deploy.SERVICES),
            call('start', *deploy.SERVICES),
            call('start', deploy.QQ_PATH),
        ])
