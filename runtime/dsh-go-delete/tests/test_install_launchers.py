import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('install_launchers', ROOT / 'install-launchers.py')
INSTALL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(INSTALL)


class LauncherRepair(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='dsh-go-install-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.adapter = self.root / 'lib/dsh-go-delete-0.0.2'
        self.adapter.mkdir(parents=True)
        self.target = self.adapter / 'dsh-go-web'
        self.target.write_text('#!/bin/sh\nexit 0\n')
        self.target.chmod(0o755)
        self.dispatcher = self.root / 'sbin/dsh'
        self.explicit = self.root / 'bin/dsh-go-web'

    def repair(self):
        INSTALL.repair_launchers(self.adapter, self.dispatcher, self.explicit)

    def test_restores_both_missing_launchers_and_is_idempotent(self):
        self.repair()
        inodes = [link.lstat().st_ino for link in (self.dispatcher, self.explicit)]
        self.repair()
        for link, inode in zip((self.dispatcher, self.explicit), inodes):
            self.assertEqual(link.resolve(), self.target)
            self.assertEqual(link.lstat().st_ino, inode)

    def test_repairs_missing_explicit_entry_without_replacing_dispatcher(self):
        self.dispatcher.parent.mkdir()
        self.dispatcher.symlink_to(self.target)
        inode = self.dispatcher.lstat().st_ino
        self.repair()
        self.assertEqual(self.dispatcher.lstat().st_ino, inode)
        self.assertEqual(self.explicit.resolve(), self.target)

    def test_replaces_known_old_adapter_even_when_target_is_missing(self):
        self.dispatcher.parent.mkdir()
        self.dispatcher.symlink_to(self.adapter.parent / 'dsh-go-delete-0.1.3/dsh-go-web')
        self.repair()
        self.assertEqual(self.dispatcher.resolve(), self.target)

    def test_refuses_unrelated_symlink_before_changing_either_entry(self):
        self.explicit.parent.mkdir()
        self.explicit.symlink_to('/usr/local/bin/dsh')
        with self.assertRaisesRegex(RuntimeError, 'unrelated symlink'):
            self.repair()
        self.assertFalse(self.dispatcher.exists())
        self.assertEqual(os.readlink(self.explicit), '/usr/local/bin/dsh')

    def test_refuses_regular_file_without_overwriting_it(self):
        self.dispatcher.parent.mkdir()
        self.dispatcher.write_text('stock CLI')
        with self.assertRaisesRegex(RuntimeError, 'non-symlink'):
            self.repair()
        self.assertEqual(self.dispatcher.read_text(), 'stock CLI')
        self.assertFalse(self.explicit.exists())

    def test_refuses_non_executable_adapter(self):
        self.target.chmod(0o600)
        with self.assertRaisesRegex(RuntimeError, 'not executable'):
            self.repair()
        self.assertFalse(self.dispatcher.exists())

    def test_second_link_failure_undoes_first_and_roundtrip_preserves_old_version(self):
        old = self.adapter.parent / 'dsh-go-delete-0.0.1'
        old.mkdir()
        old_launch = old / 'dsh-go-web'
        old_launch.write_text('#!/bin/sh\nexit 0\n')
        old_launch.chmod(0o755)
        INSTALL.repair_launchers(old, self.dispatcher, self.explicit)
        replace = os.replace
        def fail_second(src, dst):
            if dst == self.explicit:
                raise OSError('injected failure')
            return replace(src, dst)
        with patch.object(INSTALL.os, 'replace', side_effect=fail_second):
            with self.assertRaisesRegex(OSError, 'injected failure'):
                self.repair()
        for link in (self.dispatcher, self.explicit):
            self.assertEqual(link.resolve(), old_launch)
        self.repair()
        for link in (self.dispatcher, self.explicit):
            self.assertEqual(link.resolve(), self.target)
        INSTALL.repair_launchers(old, self.dispatcher, self.explicit)
        for link in (self.dispatcher, self.explicit):
            self.assertEqual(link.resolve(), old_launch)


if __name__ == '__main__':
    unittest.main()
