"""Offline only: random fixtures and a loopback HTTPS Git server, no real accounts."""
import base64
import contextlib
import datetime as dt
import re
import http.server
import io
import ipaddress
import os
from pathlib import Path
import secrets
import ssl
import subprocess
import sys
import tempfile
import threading
import unittest
import unittest.mock as mock

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

sys.path.insert(0, str(Path(__file__).resolve().parent))
import repo_git as rg


RUN = subprocess.run
REPO = 'demo/example'


def raw_git(cwd, *args):
    env = {'HOME': str(Path.home()), 'PATH': '/usr/bin:/bin', 'GIT_CONFIG_NOSYSTEM': '1',
           'GIT_CONFIG_GLOBAL': '/dev/null', 'LC_ALL': 'C'}
    return RUN(['/usr/bin/git', '-c', 'user.name=Offline', '-c', 'user.email=offline@example.invalid', *args],
               cwd=cwd, capture_output=True, env=env, check=True).stdout.decode().strip()


class Cases(unittest.TestCase):
    def setUp(self):
        here = Path.cwd()
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        patch = mock.patch.dict(os.environ, {'HOME': str(self.home)}, clear=True)
        patch.start()
        self.addCleanup(patch.stop)
        self.addCleanup(os.chdir, here)
        os.chdir(self.home)
        self.sample = secrets.token_hex(24).encode()
        self.password = secrets.token_hex(16).encode()

    def cli(self, *args, inputs=()):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out), \
                mock.patch.object(rg, 'tty'), mock.patch.object(rg, 'hidden', side_effect=inputs):
            rg.main(args)
        self.assertFalse(self.sample in out.getvalue().encode())
        self.assertFalse(self.password in out.getvalue().encode())
        return out.getvalue()

    def local(self):
        self.cli('setup', REPO, '--local-plaintext', inputs=[self.sample])

    def test_encrypted_round_trip_and_tamper(self):
        self.cli('setup', REPO.upper(), inputs=[self.sample, self.password, self.password])
        self.assertIn('加密', self.cli('status'))
        with rg.vault() as root, mock.patch.object(rg, 'hidden', return_value=self.password):
            path, _ = rg.record(root, REPO)
            self.assertEqual(root.stat().st_mode & 0o777, 0o700)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            blob = path.read_bytes()
            self.assertFalse(self.sample in blob)
            self.assertTrue(rg.unlock(root, REPO) == self.sample)
            for who, data, key in [('demo/other', blob, self.password), (REPO, blob, b'wrong'),
                                   (REPO, blob[:-1] + bytes([blob[-1] ^ 1]), self.password)]:
                with self.assertRaises(rg.Refused):
                    rg.unseal(who, data, key)

    def test_rotate_and_forget(self):
        self.local()
        with self.assertRaises(rg.Refused):
            self.local()
        with self.assertRaises(rg.Refused):
            self.cli('rotate', REPO, inputs=[b'invalid\nvalue'])
        with rg.vault() as root:
            self.assertTrue(rg.unlock(root, REPO) == self.sample)
            with self.assertRaises(rg.Refused):
                rg.unlock(root, 'demo/other')
        new = secrets.token_hex(20).encode()
        self.cli('rotate', REPO, inputs=[new])
        with rg.vault() as root:
            self.assertTrue(rg.unlock(root, REPO) == new)
        with mock.patch('builtins.input', return_value='wrong'), self.assertRaises(rg.Refused):
            self.cli('forget', REPO)
        with mock.patch('builtins.input', return_value=REPO):
            self.cli('forget', REPO)
        self.assertIn('未录入', self.cli('status', REPO))

    def test_invalid_record_is_not_followed(self):
        self.local()
        with rg.vault() as root:
            path, _ = rg.record(root, REPO)
            path.chmod(0o644)
            with self.assertRaises(rg.Refused):
                rg.unlock(root, REPO)
            path.chmod(0o600)
            copy = root / 'copy'
            os.link(path, copy)
            with self.assertRaises(rg.Refused):
                rg.unlock(root, REPO)
            path.unlink()
            path.symlink_to(copy)
            with self.assertRaises(rg.Refused):
                rg.unlock(root, REPO)
            root.chmod(0o755)
        with self.assertRaises(rg.Refused):
            self.cli('status')

    def test_no_echo_on_cli_error_or_pipe(self):
        for args in [['setup', REPO], ['setup', REPO, self.sample.decode()], ['bad-' + self.sample.decode()]]:
            proc = RUN([sys.executable, '-I', rg.__file__, *args], env={'HOME': str(self.home)},
                       input=self.sample, capture_output=True)
            self.assertNotEqual(proc.returncode, 0)
            self.assertFalse(self.sample in proc.stdout + proc.stderr)
        self.assertIn('未录入', self.cli('status', REPO))

    def test_strict_target(self):
        for name in ('a/b/c', '../bad', 'https://example.org/a/b', 'a/b.git', 'demo/.', 'a/../b', 'a/x\ny'):
            with self.assertRaises(rg.Refused):
                rg.identity(name)
        raw_git('.', 'init', '-q')
        u = rg.url(REPO)
        raw_git('.', 'remote', 'add', 'origin', u)
        self.assertEqual(rg.origin(Path.cwd()), REPO)
        for key, val in [('remote.origin.pushurl', rg.url('demo/other')), ('remote.origin.url', u),
                         ('url.https://example.org/.insteadOf', 'https://github.com/')]:
            raw_git('.', 'config', '--add', key, val)
            with self.assertRaises(rg.Refused):
                rg.origin(Path.cwd())
            raw_git('.', 'config', '--unset-all', key)
            if key == 'remote.origin.url':
                raw_git('.', 'remote', 'set-url', 'origin', u)
        for bad in ['http://github.com/demo/example.git', 'https://user@github.com/demo/example.git',
                    'https://github.com.evil.invalid/demo/example.git', u + '?redirect=1']:
            raw_git('.', 'config', 'remote.origin.url', bad)
            with self.assertRaises(rg.Refused):
                rg.origin(Path.cwd())

    def test_helper_only_answers_exact_get(self):
        for op, scheme, host, path in [('get', 'https', 'github.com', REPO + '.git'),
                                      ('get', 'https', 'github.com', 'demo/other.git'),
                                      ('get', 'http', 'github.com', REPO + '.git'),
                                      ('get', 'https', 'other.invalid', REPO + '.git'),
                                      ('store', 'https', 'github.com', REPO + '.git'),
                                      ('erase', 'https', 'github.com', REPO + '.git')]:
            r, w = os.pipe()
            os.write(w, self.sample)
            os.close(w)
            try:
                data = f'protocol={scheme}\nhost={host}\npath={path}\n\n'.encode()
                proc = RUN([sys.executable, '-I', '-c', rg.HELPER, str(r), 'github.com', REPO + '.git', op],
                           pass_fds=(r,), input=data, capture_output=True)
            finally:
                os.close(r)
            expected = (op, scheme, host, path) == ('get', 'https', 'github.com', REPO + '.git')
            self.assertEqual(self.sample in proc.stdout, expected)
            self.assertFalse(self.sample in proc.stderr)

    def test_invalid_branch(self):
        for branch in ('--all', 'one:two', 'b.lock', '../other', 'b@{1}', '/abc', 'x\ny'):
            with self.assertRaises(rg.Refused):
                rg.branch_ref(self.home, branch)

    def test_loopback_sha1(self):
        self.loopback_git('sha1')

    def test_loopback_sha256(self):
        self.loopback_git('sha256')

    def loopback_git(self, fmt):
        self.local()
        upstream = self.home / 'server' / 'demo' / 'example.git'
        upstream.mkdir(parents=True)
        raw_git(upstream, 'init', '-q', '--bare', '--initial-branch=main', '--object-format=' + fmt)
        raw_git(upstream, 'config', 'http.receivepack', 'true')
        project = self.home / 'project'
        project.mkdir()
        raw_git(project, 'init', '-q', '--initial-branch=main', '--object-format=' + fmt)
        raw_git(project, 'commit', '-q', '--allow-empty', '-m', 'one')
        rev = raw_git(project, 'rev-parse', 'HEAD')
        stamp = self.home / 'unexpected'
        with loopback(self.home, self.sample) as host, mock.patch.object(rg, 'HOST', host):
            os.chdir(project)
            raw_git('.', 'remote', 'add', 'origin', rg.url(REPO))
            raw_git('.', 'config', 'credential.helper', '!touch ' + str(stamp))
            hook = project / '.git/hooks/pre-push'
            hook.write_text('#!/bin/sh\ntouch ' + str(stamp) + '\nexit 1\n')
            hook.chmod(0o700)
            os.environ.update(GIT_TRACE=str(stamp), GIT_SSL_NO_VERIFY='true', GIT_ASKPASS=str(stamp))
            self.cli('check', REPO)
            self.assertIn('预演通过', self.cli('push', 'main'))
            self.assertEqual(raw_git(upstream, 'branch', '--list'), '')
            for wrong in ('demo/other:main@' + rev, REPO + ':other@' + rev, REPO + ':main@' + '0' * 40):
                with self.assertRaises(rg.Refused):
                    self.cli('push', 'main', '--confirm', wrong)
            self.cli('push', 'main', '--confirm', REPO + ':main@' + rev)
            self.assertEqual(raw_git(upstream, 'rev-parse', 'refs/heads/main'), rev)
            self.assertEqual(raw_git(upstream, 'for-each-ref', '--format=%(refname)'), 'refs/heads/main')
            self.cli('fetch', 'main')
            self.assertEqual(raw_git('.', 'rev-parse', 'refs/remotes/origin/main'), rev)
            os.chdir(self.home)
            self.cli('clone', REPO, '--branch', 'main')
            self.assertEqual(raw_git('example', 'rev-parse', 'HEAD'), rev)
            self.assertFalse(self.sample in (self.home / 'example/.git/config').read_bytes())
            self.assertFalse(stamp.exists())


@contextlib.contextmanager
def loopback(home, sample):
    """Real Git HTTPS and credential protocol, self-signed ephemeral loopback only."""
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, '127.0.0.1')])
    now = dt.datetime.now(dt.timezone.utc)
    private = ec.generate_private_key(ec.SECP256R1())
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
            .public_key(private.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - dt.timedelta(minutes=1)).not_valid_after(now + dt.timedelta(hours=1))
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address('127.0.0.1'))]), False)
            .sign(private, hashes.SHA256()))
    ca, pem = home / 'tls.crt', home / 'tls.key'
    ca.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    pem.write_bytes(private.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                          serialization.NoEncryption()))
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(ca, pem)
    expected = 'Basic ' + base64.b64encode(b'x-access-token:' + sample).decode()

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            if not secrets.compare_digest(self.headers.get('Authorization', ''), expected):
                self.send_response(401)
                self.send_header('WWW-Authenticate', 'Basic realm="test"')
                self.send_header('Content-Length', '0')
                self.end_headers()
                return
            path, _, qs = self.path.partition('?')
            if not path.startswith('/demo/example.git/') or '..' in path:
                self.send_error(404)
                return
            length = self.headers.get('Content-Length', '0')
            env = {'PATH': '/usr/bin:/bin', 'HOME': str(home), 'GIT_CONFIG_NOSYSTEM': '1',
                   'GIT_PROJECT_ROOT': str(home / 'server'), 'GIT_HTTP_EXPORT_ALL': '1',
                   'PATH_INFO': path, 'QUERY_STRING': qs, 'REQUEST_METHOD': self.command,
                   'CONTENT_TYPE': self.headers.get('Content-Type', ''), 'CONTENT_LENGTH': length,
                   'REMOTE_USER': 'fixture'}
            data = RUN(['/usr/bin/git', 'http-backend'], input=self.rfile.read(int(length)),
                       capture_output=True, env=env, cwd=home, check=True).stdout
            headers, body = data.split(b'\r\n\r\n', 1)
            self.send_response(200)
            self.send_header('Content-Length', str(len(body)))
            for header in headers.decode().splitlines():
                self.send_header(*header.split(': ', 1))
            self.end_headers()
            self.wfile.write(body)

        do_POST = do_GET

    with http.server.HTTPServer(('127.0.0.1', 0), Handler) as server:
        server.socket = context.wrap_socket(server.socket, server_side=True)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        host = '127.0.0.1:' + str(server.server_port)

        def with_test_ca(cmd, **kwargs):
            env = kwargs['env']
            if sample in repr((cmd, env)).encode() or 'GIT_TRACE' in env or 'GIT_SSL_NO_VERIFY' in env:
                raise AssertionError('unsafe environment or arguments')
            if any(s.startswith('https://') and not s.startswith('https://' + host + '/') for s in cmd):
                raise AssertionError('unexpected destination')
            env['GIT_SSL_CAINFO'] = str(ca)
            kwargs['stderr'] = subprocess.PIPE
            result = RUN(cmd, **kwargs)
            if result.returncode:
                reasons = re.findall(rb'Not a directory|No such file or directory|Bad file descriptor|Permission denied|'
                                     rb'command not found|terminal prompts disabled|authentication failed|could not read|'
                                     rb'could not resolve|certificate verification failed|unable to access|server certificate|'
                                     rb'not a git repository|denied|refused|unable to find|invalid config|error: [0-9]+|'
                                     rb'not found|cannot run|syntax error|cannot exec|error setting certificate|timed out|'
                                     rb'not match any|did not send|empty reply|operation not permitted', result.stderr, re.I)
                print('Fixture diagnostics:', result.returncode, reasons[:5], file=sys.__stderr__)
            return result

        try:
            with mock.patch.object(subprocess, 'run', side_effect=with_test_ca):
                yield host
        finally:
            server.shutdown()
            worker.join()


if __name__ == '__main__':
    unittest.main()
