import os
import pathlib
import subprocess
import tempfile
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
WRAPPER = ROOT / 'dsh-go-web'
NODE = pathlib.Path('/usr/local/bin/node')

class LauncherSafety(unittest.TestCase):
    def test_check_works_with_minimal_noninteractive_path(self):
        env = os.environ.copy(); env['PATH'] = '/usr/bin:/bin'
        result = subprocess.run([str(WRAPPER), 'check'], env=env,
                                text=True, capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('10 deletion modules verified', result.stdout)

    def test_refuses_unwrapped_web_for_same_home(self):
        with tempfile.TemporaryDirectory(prefix='dsh-go-launcher-') as raw:
            root = pathlib.Path(raw)
            home = root / 'home'; home.mkdir()
            bindir = root / 'bin'; bindir.mkdir()
            (bindir / 'node').symlink_to(NODE)
            fake = bindir / 'dsh'
            fake.write_text('#!/usr/bin/env python3\nimport time\ntime.sleep(30)\n')
            fake.chmod(0o755)
            env = os.environ.copy()
            env.update(DSH_HOME=str(home), PATH=f'{bindir}:/usr/bin:/bin')
            running = subprocess.Popen([str(fake), 'web'], env=env,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                time.sleep(0.05)
                result = subprocess.run([str(WRAPPER), 'web'], env=env,
                                        text=True, capture_output=True, timeout=5)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(f'existing DSH Web PID {running.pid}', result.stderr)
                self.assertIn('no hot injection or second Web', result.stdout + result.stderr)
                self.assertFalse((home / 'dsh-go-delete-precutover-0.0.2.tar.gz').exists())
            finally:
                running.terminate()
                try: running.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    running.kill(); running.wait(timeout=3)

    def test_second_wrapper_is_excluded_by_same_home_flock(self):
        with tempfile.TemporaryDirectory(prefix='dsh-go-launcher-') as raw:
            home = pathlib.Path(raw) / 'home'; home.mkdir()
            # A distinct process can hold the exact same directory lock without starting DSH.
            code = 'import fcntl,os,time; f=os.open(os.environ["DSH_HOME"],os.O_RDONLY|os.O_DIRECTORY); fcntl.flock(f,fcntl.LOCK_EX); time.sleep(30)'
            env = os.environ.copy(); env['DSH_HOME'] = str(home)
            holder = subprocess.Popen(['python3','-c',code], env=env,
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                time.sleep(0.05)
                result = subprocess.run([str(WRAPPER), 'web'], env=env,
                                        text=True, capture_output=True, timeout=5)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('GO_DELETE_BUSY: home already owned', result.stderr)
            finally:
                holder.terminate()
                try: holder.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    holder.kill(); holder.wait(timeout=3)

    def test_dsh_alias_only_wraps_web_and_preserves_stock_commands(self):
        with tempfile.TemporaryDirectory(prefix='dsh-go-launcher-') as raw:
            root = pathlib.Path(raw)
            alias = root / 'dsh'; alias.symlink_to(WRAPPER)
            env = os.environ.copy(); env['PATH'] = '/usr/bin:/bin'
            version = subprocess.run([str(alias), '--version'], env=env,
                                     text=True, capture_output=True, timeout=5)
            self.assertEqual(version.returncode, 0, version.stdout + version.stderr)
            self.assertIn('0.3.0-rc.2', version.stdout)
            help_result = subprocess.run([str(alias), 'plugin', '--help'], env=env,
                                         text=True, capture_output=True, timeout=5)
            self.assertEqual(help_result.returncode, 0, help_result.stdout + help_result.stderr)
            self.assertIn('manage a profile\'s plugins by forwarding', help_result.stdout)
            self.assertIn('pnpm', help_result.stdout)

            home = root / 'home'; home.mkdir()
            bindir = root / 'bin'; bindir.mkdir()
            fake = bindir / 'dsh'
            fake.write_text('#!/usr/bin/python3\nimport time\ntime.sleep(30)\n')
            fake.chmod(0o755)
            env.update(DSH_HOME=str(home), PATH=f'{bindir}:/usr/bin:/bin')
            running = subprocess.Popen([str(fake), 'web'], env=env,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                time.sleep(0.05)
                blocked = subprocess.run([str(alias), 'web', '--host', '127.0.0.1',
                                          '--port', '0', '--no-open'], env=env,
                                         text=True, capture_output=True, timeout=5)
                self.assertNotEqual(blocked.returncode, 0)
                self.assertIn(f'existing DSH Web PID {running.pid}', blocked.stderr)
                self.assertFalse((home / 'dsh-go-delete-precutover-0.0.2.tar.gz').exists())
            finally:
                running.terminate()
                try: running.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    running.kill(); running.wait(timeout=3)

if __name__ == '__main__':
    unittest.main()
