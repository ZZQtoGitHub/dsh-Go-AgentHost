"""Linux GitHub repository manager. Never print Git diagnostics or secret values."""
import argparse
import fcntl
import getpass
import os
from pathlib import Path
import re
import resource
import secrets
import shlex
import stat
import subprocess
import sys
import tempfile
import warnings
from contextlib import contextmanager

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt


HOST = 'github.com'
GIT = '/usr/bin/git'
VERSION = b'repo-git-v1\0'
REPO = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9-]{0,38}/[a-zA-Z0-9_.-]{1,100}')
OID = re.compile(r'(?:[0-9a-f]{40}|[0-9a-f]{64})')


class Refused(Exception):
    """Only fixed, operator-safe messages belong here."""


def require(ok, message):
    if not ok:
        raise Refused(message)


def identity(value):
    require(REPO.fullmatch(value) and '..' not in value and
            not value.endswith('.') and not value.lower().endswith('.git'),
            '需要 OWNER/REPO，不接受 URL、路径或 .git 后缀。')
    return value.lower()


def url(repo):
    return f'https://{HOST}/{repo}.git'


def tty():
    require(sys.stdin.isatty() and sys.stderr.isatty(), '请在本机交互终端操作，不接受管道。')


def hidden(prompt):
    tty()
    with warnings.catch_warnings():
        warnings.simplefilter('error', getpass.GetPassWarning)
        return getpass.getpass(prompt).encode('utf-8')


def validate(value):
    require(1 <= len(value) <= 512 and all(33 <= c <= 126 for c in value), '录入内容不符合要求。')
    return value


def key(password, salt):
    return Scrypt(salt=salt, length=32, n=2**16, r=8, p=2).derive(password)


def seal(repo, value, password):
    salt, nonce = secrets.token_bytes(16), secrets.token_bytes(12)
    cipher = AESGCM(key(password, salt))
    return salt + nonce + cipher.encrypt(nonce, value, VERSION + repo.encode())


def unseal(repo, data, password):
    try:
        cipher = AESGCM(key(password, data[:16]))
        return validate(cipher.decrypt(data[16:28], data[28:], VERSION + repo.encode()))
    except Exception:
        raise Refused('解锁失败：请检查口令、仓库归属或本地数据完整性。') from None


def private(info, directory=False):
    expected = (stat.S_IFDIR | 0o700) if directory else (stat.S_IFREG | 0o600)
    require(info.st_uid == os.geteuid() and info.st_mode == expected and
            (directory or (info.st_nlink == 1 and 0 < info.st_size <= 1024)),
            '本地存储类型、所有者、权限或大小异常，已停止。')


@contextmanager
def vault():
    home = Path.home()
    info = home.lstat()
    require(home.is_absolute() and home.resolve() == home and info.st_uid == os.geteuid()
            and not info.st_mode & 0o022, '主目录不安全。')
    root = home / '.repo-git-v1'
    root.mkdir(mode=0o700, exist_ok=True)
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        private(os.fstat(fd), directory=True)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield root
    finally:
        os.close(fd)


def record(root, repo):
    found = []
    for kind in ('sealed', 'local'):
        path = root / (repo.replace('/', '!') + '.' + kind)
        try:
            private(path.lstat())
        except FileNotFoundError:
            continue
        found.append((path, kind))
    require(len(found) <= 1, '同仓存在多个记录，拒绝回退。')
    return found[0] if found else (None, None)


def status(root, name):
    names = {identity(name)} if name else {
        identity(p.stem.replace('!', '/')) for p in root.iterdir()
        if p.suffix in ('.sealed', '.local')
    }
    for repo in sorted(names):
        kind = record(root, repo)[1]
        print(repo, {'sealed': '已录入（加密）', 'local': '已录入（本地明文）', None: '未录入'}[kind])
    if not names:
        print('尚未录入任何仓库。')


def enroll(root, repo, rotate, local):
    tty()
    path, kind = record(root, repo)
    require(bool(path) == rotate, '新增请用 setup，替换已有记录请用 rotate。')
    if not rotate:
        kind = 'local' if local else 'sealed'
        path = root / (repo.replace('/', '!') + '.' + kind)
    print('目标:', repo, '模式:', '本地明文（同一系统用户可读）' if kind == 'local' else '加密', file=sys.stderr)
    value = validate(hidden('新 PAT（不回显）: '))
    if kind == 'sealed':
        password = hidden('设置本仓解锁口令（至少 12 个字符）: ')
        require(len(password.decode()) >= 12 and password.strip() and password != value and
                secrets.compare_digest(password, hidden('再次输入口令: ')), '口令过短、不一致或不合要求。')
        data = seal(repo, value, password)
    else:
        data = value
    fd, tmp = tempfile.mkstemp(dir=root)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
            private(os.fstat(stream.fileno()))
        os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)
    print(repo, '已保存，未联网验证。')


def forget(root, repo):
    path, _ = record(root, repo)
    require(path, '本仓未录入。')
    tty()
    print('仅移除本机记录，不会在 GitHub 撤销。请重输', repo, '确认：', file=sys.stderr)
    require(input() == repo, '确认不匹配，未移除。')
    path.unlink()
    print(repo, '已移除本地记录。')


def unlock(root, repo):
    path, kind = record(root, repo)
    require(path, '目标仓库未录入，拒绝使用其他仓库或全局凭据。')
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        private(os.fstat(stream.fileno()))
        data = stream.read(1025)
    if kind == 'sealed':
        return unseal(repo, data, hidden(f'{repo} 解锁口令: '))
    return validate(data)


# Executed only by the isolated network Git. The get request must match all three
# fields. No store/erase, no credential on argv, disk, or in an environment variable.
HELPER = r'''
import os, sys
fd, host, path, action = sys.argv[1:]
if action != 'get':
    sys.exit(0)
fields = {}
for line in sys.stdin.buffer:
    if line == b'\n':
        break
    k, sep, v = line.rstrip(b'\n').partition(b'=')
    if not sep or (k in fields and not k.endswith(b'[]')):
        sys.exit(1)
    fields[k] = v
if (fields.get(b'protocol'), fields.get(b'host'), fields.get(b'path')) != (
        b'https', host.encode(), path.encode()):
    sys.exit(1)
data = os.read(int(fd), 513)
if not data:
    sys.exit(1)
sys.stdout.buffer.write(b'username=x-access-token\npassword=' + data + b'\n\n')
'''


def git(cwd, *args, auth=None, alternates=None, file_transport=False):
    env = {'HOME': '/dev/null', 'XDG_CONFIG_HOME': '/dev/null', 'PATH': '/usr/bin:/bin',
           'LC_ALL': 'C', 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null',
           'GIT_TERMINAL_PROMPT': '0', 'GIT_NO_REPLACE_OBJECTS': '1',
           'GIT_ALLOW_PROTOCOL': 'file' if file_transport else 'https'}
    if alternates is not None:
        env['GIT_ALTERNATE_OBJECT_DIRECTORIES'] = str(alternates)
    options = ['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'credential.helper=',
               'credential.useHttpPath=true', 'http.followRedirects=false', 'http.sslVerify=true',
               'push.followTags=false', 'protocol.ext.allow=never', 'pack.threads=1']
    fds = ()
    if auth is not None:
        require(not file_transport, '本地传输不允许携带认证。')
        # Never discover a surrounding checkout's config for check/clone.
        env['GIT_CEILING_DIRECTORIES'] = str(Path(cwd).parent)
        repo, value = auth
        require(url(repo) in args and args[0] in ('ls-remote', 'fetch', 'clone', 'push'),
                '认证目标与 Git 操作不匹配。')
        validate(value)
        reader, writer = os.pipe()
        fds = (reader,)
        with os.fdopen(writer, 'wb') as stream:
            stream.write(value)
        options.append('credential.helper=!' + shlex.join([
            sys.executable, '-I', '-c', HELPER, str(reader), HOST, repo + '.git']))
    try:
        command = [GIT, *(item for opt in options for item in ('-c', opt)), *args]
        proc = subprocess.run(command, cwd=cwd, env=env, pass_fds=fds, timeout=600,
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    finally:
        for fd in fds:
            os.close(fd)
    require(proc.returncode == 0, 'Git 未完成。请检查网络、授权范围、分支、远端冲突或本地仓库。')
    return proc.stdout.decode('utf-8', errors='strict').removesuffix('\n')


def origin(cwd):
    require(git(cwd, 'rev-parse', '--is-inside-work-tree') == 'true', '请在工作树内执行。')
    raw = git(cwd, 'config', '--null', '--get-all', 'remote.origin.url')
    prefix = f'https://{HOST}/'
    require(raw.startswith(prefix) and raw.endswith('.git\0'), '只允许唯一标准 GitHub HTTPS origin。')
    target = raw[len(prefix):-5]
    repo = identity(target)
    exact = url(target)
    for flags in ([], ['--push']):
        require(git(cwd, 'remote', 'get-url', *flags, '--all', 'origin') == exact,
                'origin 读写地址不唯一、不相同或被改写。')
    return repo


def branch_ref(cwd, name):
    require(re.fullmatch(r'[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,199}', name), '分支名不符合安全子集。')
    ref = 'refs/heads/' + name
    git(cwd, 'check-ref-format', ref)
    return ref


def prepare_push(cwd, stage, repo, branch, confirm):
    ref = branch_ref(cwd, branch)
    require(git(cwd, 'symbolic-ref', 'HEAD') == ref, '只允许推送当前同名分支。')
    oid = git(cwd, 'rev-parse', '--verify', ref + '^{commit}')
    require(OID.fullmatch(oid), '提交编号异常。')
    expected = repo + ':' + branch + '@' + oid
    require(confirm is None or confirm == expected, '目标或提交已变化，请重新预演。')
    objects = Path(git(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'objects'))
    require(objects.is_absolute() and objects.is_dir() and ':' not in str(objects), '不支持此对象目录。')
    git(stage, 'update-ref', ref, oid, alternates=objects)
    return ref, expected, objects


def network(root, args):
    cwd = Path.cwd()
    with tempfile.TemporaryDirectory(dir=root) as name:
        stage = Path(name)
        if args.cmd in ('check', 'clone'):
            repo = identity(args.repo)
            options = []
            if args.cmd == 'clone':
                dest = cwd / args.repo.split('/')[1]
                require(not os.path.lexists(dest), '目标已存在，不覆盖。')
                if args.branch:
                    branch_ref(stage, args.branch)
                    options = ['--single-branch', '--branch', args.branch]
            auth = (repo, unlock(root, repo))
            if args.cmd == 'clone':
                git(stage, 'clone', '--template=', '--no-local', *options, '--', url(repo), str(dest), auth=auth)
                print(repo, '克隆完成。')
            else:
                git(stage, 'ls-remote', url(repo), 'HEAD', auth=auth)
                print(repo, '远端可读；公开仓库可能匿名可读，不代表 PAT 有效或可写。')
            return

        repo = origin(cwd)
        fmt = git(cwd, 'rev-parse', '--show-object-format')
        require(fmt in ('sha1', 'sha256'), '不支持此仓库对象格式。')
        git(stage, 'init', '--bare', '--template=', '--object-format=' + fmt)
        if args.cmd == 'fetch':
            ref = branch_ref(stage, args.branch)
            git(stage, 'fetch', '--no-tags', '--no-recurse-submodules', url(repo), ref + ':' + ref,
                auth=(repo, unlock(root, repo)))
            git(cwd, 'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
                str(stage), ref + ':refs/remotes/origin/' + args.branch, file_transport=True)
            print(repo, '已更新远端跟踪分支，未合并。')
            return

        ref, expected, objects = prepare_push(cwd, stage, repo, args.branch, args.confirm)
        auth = (repo, unlock(root, repo))
        push = ['push', '--recurse-submodules=no', '--no-follow-tags']
        target = [url(repo), ref + ':' + ref]
        git(stage, *push, '--dry-run', *target, auth=auth, alternates=objects)
        print('预演通过:', args.branch, expected)
        if args.confirm is None:
            print('未写入远端。审查差异并确认授权后，原命令追加 --confirm', expected)
            return
        require(origin(cwd) == repo and git(cwd, 'symbolic-ref', 'HEAD') == ref and
                git(cwd, 'rev-parse', ref) == expected.split('@')[1], '预演后仓库状态改变，已停止。')
        git(stage, *push, *target, auth=auth, alternates=objects)
        print('已提交推送请求，正在回读。', flush=True)
        remote = git(stage, 'ls-remote', '--refs', url(repo), ref, auth=auth)
        require(remote == expected.split('@')[1] + '\t' + ref, '远端提交与预期不同，需人工核对。')
        print('远端同名分支已核验。')


class SafeParser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, '参数错误。请运行 --help；不要在命令行传入任何密钥。\n')


def parse(argv):
    parser = SafeParser(description='GitHub 分仓管理；仅在本机终端隐藏录入，不支持传入 PAT。',
                                     allow_abbrev=False)
    sub = parser.add_subparsers(dest='cmd', required=True)
    for cmd, help_text in [('setup', '新增仓库，默认加密'), ('rotate', '替换本地记录，保留存储方式'),
                           ('status', '只看录入状态'), ('forget', '仅移除本地记录'), ('check', '检查可读性'),
                           ('clone', '克隆至当前目录'), ('fetch', '只更新对应跟踪分支'), ('push', '默认只预演')]:
        p = sub.add_parser(cmd, help=help_text, allow_abbrev=False)
        if cmd in ('fetch', 'push'):
            p.add_argument('branch')
        elif cmd == 'status':
            p.add_argument('repo', metavar='OWNER/REPO', nargs='?')
        else:
            p.add_argument('repo', metavar='OWNER/REPO')
        if cmd == 'setup':
            p.add_argument('--local-plaintext', action='store_true', help='显式选择本地明文，仅限可信独占账号')
        if cmd == 'push':
            p.add_argument('--confirm', metavar='OWNER/REPO:BRANCH@OID', help='复核预演显示的目标、分支及完整提交后实推')
        if cmd == 'clone':
            p.add_argument('--branch')
    return parser.parse_args(argv)


def main(argv):
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    args = parse(argv)
    with vault() as root:
        if args.cmd == 'status':
            status(root, args.repo)
        elif args.cmd in ('setup', 'rotate'):
            enroll(root, identity(args.repo), args.cmd == 'rotate', getattr(args, 'local_plaintext', False))
        elif args.cmd == 'forget':
            forget(root, identity(args.repo))
        else:
            network(root, args)


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except Refused as error:
        sys.exit(str(error))
    except (KeyboardInterrupt, EOFError, Exception):
        sys.exit('操作中止。请检查安装、权限、并发操作和网络，不要粘贴认证材料。')
