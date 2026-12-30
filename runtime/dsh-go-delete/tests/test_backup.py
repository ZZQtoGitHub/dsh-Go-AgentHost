import hashlib
import pathlib
import tarfile
import tempfile
import unittest

from backup import ARCHIVE_NAME, CHECKSUM_NAME, create_backup


class BackupSafety(unittest.TestCase):
    def test_creates_private_backup_and_reuses_only_matching_checksum(self):
        with tempfile.TemporaryDirectory(prefix='dsh-go-backup-') as raw:
            root = pathlib.Path(raw)
            home = root / 'dsh'; user_home = root / 'user'
            (home / 'sessions').mkdir(parents=True)
            (home / 'sessions' / 'session.log').write_bytes(b'event\n')
            (home / 'dsh-go').mkdir()
            (home / 'dsh-go' / 'example').write_bytes(b'bridge')
            (home / 'dsh-go-delete-precutover-0.0.1.tar.gz').write_bytes(b'previous snapshot')
            (home / 'profiles' / 'web').mkdir(parents=True)
            (home / 'profiles' / 'web' / 'cordis.patch.yml').write_text('profile\n')
            (user_home / '.local' / 'state' / 'dsh-bc-handoff').mkdir(parents=True)
            (user_home / '.local' / 'state' / 'dsh-bc-handoff' / 'receipt.json').write_text('{}\n')

            archive, expected, created = create_backup(home, user_home)
            self.assertTrue(created)
            self.assertEqual((home / 'dsh-go-delete-precutover-0.0.1.tar.gz').read_bytes(), b'previous snapshot')
            self.assertEqual(archive.stat().st_mode & 0o777, 0o600)
            self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(), expected)
            with tarfile.open(archive, 'r:gz') as bundle:
                self.assertEqual(bundle.extractfile('dsh/sessions/session.log').read(), b'event\n')
                self.assertEqual(bundle.extractfile('dsh/dsh-go/example').read(), b'bridge')
                self.assertEqual(bundle.extractfile('dsh/profiles/web/cordis.patch.yml').read(), b'profile\n')
                self.assertEqual(bundle.extractfile('handoff/state/dsh-bc-handoff/receipt.json').read(), b'{}\n')

            again, same, created = create_backup(home, user_home)
            self.assertFalse(created)
            self.assertEqual(again, archive)
            self.assertEqual(same, expected)

            (home / CHECKSUM_NAME).write_text('0' * 64 + '  ' + ARCHIVE_NAME + '\n')
            with self.assertRaisesRegex(RuntimeError, 'checksum failed'):
                create_backup(home, user_home)

    def test_partial_backup_fails_closed(self):
        with tempfile.TemporaryDirectory(prefix='dsh-go-backup-') as raw:
            root = pathlib.Path(raw); home = root / 'dsh'; user_home = root / 'user'
            home.mkdir(); user_home.mkdir()
            (home / ARCHIVE_NAME).write_bytes(b'partial')
            with self.assertRaisesRegex(RuntimeError, 'incomplete pre-cutover backup'):
                create_backup(home, user_home)

    def test_symlink_backup_is_rejected(self):
        with tempfile.TemporaryDirectory(prefix='dsh-go-backup-') as raw:
            root = pathlib.Path(raw); home = root / 'dsh'; user_home = root / 'user'
            home.mkdir(); user_home.mkdir()
            target = root / 'outside'; target.write_bytes(b'not a backup')
            (home / ARCHIVE_NAME).symlink_to(target)
            (home / CHECKSUM_NAME).write_text('0' * 64 + '  ' + ARCHIVE_NAME + '\n')
            with self.assertRaisesRegex(RuntimeError, 'not a regular file'):
                create_backup(home, user_home)


if __name__ == '__main__':
    unittest.main()
