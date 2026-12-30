#!/usr/bin/python3 -I
"""Repair the two adapter launchers without changing the stock CLI or live Web."""
import os
from pathlib import Path
import re
import subprocess
import tempfile


def repair_launchers(adapter, dispatcher, explicit):
    adapter = Path(adapter).resolve(strict=True)
    target = adapter / 'dsh-go-web'
    if not target.is_file() or not os.access(target, os.X_OK):
        raise RuntimeError('adapter launcher is missing or not executable')
    links = [Path(dispatcher), Path(explicit)]

    def inspect(link):
        if not link.is_symlink():
            if link.exists():
                raise RuntimeError(f'refusing to replace non-symlink: {link}')
            return None
        previous = link.resolve(strict=False)
        if previous != target and not (
            previous.name == 'dsh-go-web'
            and previous.parent.parent == adapter.parent
            and re.fullmatch(r'dsh-go-delete-\d+\.\d+\.\d+', previous.parent.name)
        ):
            raise RuntimeError(f'refusing to replace unrelated symlink: {link}')
        return os.readlink(link)

    def replace_link(link, old, new):
        link.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='.' + link.name + '-', dir=link.parent) as tmp:
            temporary = Path(tmp) / 'link'
            if new is not None:
                temporary.symlink_to(new)
            if inspect(link) != old:
                raise RuntimeError(f'launcher changed during repair: {link}')
            if new is None:
                link.unlink()
            else:
                os.replace(temporary, link)

    # There is no cross-directory atomic rename. Validate both names first,
    # then undo our own replacements if the second directory cannot be updated.
    previous = [inspect(link) for link in links]
    switched = []
    try:
        for link, old in zip(links, previous):
            if link.is_symlink() and link.resolve(strict=False) == target:
                continue
            replace_link(link, old, target)
            switched.append((link, old))
        if not all(link.resolve(strict=True) == target for link in links):
            raise RuntimeError('launcher verification failed')
    except BaseException:
        for link, old in reversed(switched):
            replace_link(link, str(target), old)
        raise
    return links


def main():
    adapter = Path(__file__).resolve().parent
    if adapter.parent != Path.home() / '.local/lib' or not re.fullmatch(
        r'dsh-go-delete-\d+\.\d+\.\d+', adapter.name
    ):
        raise SystemExit('Run the installed copy under ~/.local/lib/dsh-go-delete-VERSION/')
    # A failed pin check must never redirect future Web launches to this adapter.
    subprocess.run([str(adapter / 'dsh-go-web'), 'check'], check=True)
    for link in repair_launchers(adapter, '/usr/local/sbin/dsh', Path.home() / '.local/bin/dsh-go-web'):
        print(f'GO_DELETE_LAUNCHER_READY: {link}')
    print('Existing Web unchanged. Manually restart it to activate the adapter.')


if __name__ == '__main__':
    main()
