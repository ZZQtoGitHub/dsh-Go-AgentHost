#!/usr/bin/env python3
"""Create and verify the one-time, cold pre-cutover data snapshot."""
from hashlib import sha256
from pathlib import Path
import os
import re
import stat
import sys
import tarfile
import tempfile

ARCHIVE_NAME = 'dsh-go-delete-precutover-0.0.2.tar.gz'
CHECKSUM_NAME = ARCHIVE_NAME + '.sha256'


def digest(path):
    value = sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def regular_file(path):
    try:
        mode = path.lstat().st_mode
    except FileNotFoundError:
        return False
    if not stat.S_ISREG(mode):
        raise RuntimeError(f'backup path is not a regular file: {path.name}')
    return True


def verify_existing(archive, checksum):
    archive_exists = regular_file(archive)
    checksum_exists = regular_file(checksum)
    if archive_exists != checksum_exists:
        raise RuntimeError('incomplete pre-cutover backup; manual review required')
    if not archive_exists:
        return None
    line = checksum.read_text(encoding='ascii')
    match = re.fullmatch(r'([0-9a-f]{64})  ' + re.escape(ARCHIVE_NAME) + r'\n?', line)
    if match is None or match.group(1) != digest(archive):
        raise RuntimeError('pre-cutover backup checksum failed; refusing to start')
    return match.group(1)


def create_backup(home, user_home):
    home = Path(home).resolve(strict=True)
    user_home = Path(user_home).resolve(strict=True)
    archive = home / ARCHIVE_NAME
    checksum = home / CHECKSUM_NAME
    prior = verify_existing(archive, checksum)
    if prior is not None:
        return archive, prior, False

    paths = [
        (home / 'sessions', 'dsh/sessions'),
        (home / 'storages', 'dsh/storages'),
        (home / 'attachments', 'dsh/attachments'),
        (home / 'integrations', 'dsh/integrations'),
        (home / 'dsh-go', 'dsh/dsh-go'),
    ]
    profile = home / 'profiles' / 'web'
    for name in ('package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.yml', 'cordis.patch.yml'):
        paths.append((profile / name, 'dsh/profiles/web/' + name))
    paths.append((user_home / '.local' / 'state' / 'dsh-bc-handoff', 'handoff/state/dsh-bc-handoff'))

    temporary = None
    checksum_temporary = None
    try:
        fd, raw = tempfile.mkstemp(prefix='.dsh-go-delete-backup-', suffix='.tmp', dir=home)
        temporary = Path(raw)
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'wb') as stream:
            with tarfile.open(fileobj=stream, mode='w:gz', compresslevel=6) as bundle:
                captured = 0
                for source, member in paths:
                    if source.exists():
                        bundle.add(source, arcname=member, recursive=True, filter=lambda info: info)
                        captured += 1
                if captured == 0:
                    raise RuntimeError('no DSH or Handoff data found to back up')
            stream.flush()
            os.fsync(stream.fileno())

        value = digest(temporary)
        fd, raw = tempfile.mkstemp(prefix='.dsh-go-delete-checksum-', suffix='.tmp', dir=home)
        checksum_temporary = Path(raw)
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w', encoding='ascii') as stream:
            stream.write(f'{value}  {ARCHIVE_NAME}\n')
            stream.flush()
            os.fsync(stream.fileno())

        if regular_file(archive) or regular_file(checksum):
            raise RuntimeError('pre-cutover backup appeared concurrently; manual review required')
        os.link(temporary, archive)
        temporary.unlink()
        temporary = None
        os.link(checksum_temporary, checksum)
        checksum_temporary.unlink()
        checksum_temporary = None
        sync_directory(home)
        return archive, value, True
    finally:
        for leftover in (temporary, checksum_temporary):
            if leftover is not None:
                try:
                    leftover.unlink()
                except FileNotFoundError:
                    pass


def main(argv):
    if len(argv) != 3:
        raise SystemExit('usage: backup.py DSH_HOME USER_HOME')
    try:
        archive, value, created = create_backup(argv[1], argv[2])
    except Exception as error:
        print(f'GO_DELETE_BACKUP_FAILED: {error}', file=sys.stderr)
        return 1
    state = 'created' if created else 'verified-existing'
    print(f'GO_DELETE_BACKUP_{state.upper()}: {archive} sha256={value}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main(sys.argv))
