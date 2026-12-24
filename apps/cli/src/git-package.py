"""Private worker for external package. Input comes from the validated CLI document."""
import ctypes
import fcntl
import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import tomllib
from pathlib import Path


class Blocked(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Blocked(reason)


def sha(file):
    with file.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def digest(root, environment=False):
    require(root.resolve(strict=True) == root and root.is_dir(), 'Unexpected directory link.')
    h = hashlib.sha256()
    for file in sorted(root.rglob('*')):
        relative = file.relative_to(root)
        if environment and '__pycache__' in relative.parts:
            continue
        if file.is_symlink():
            require(environment, 'Unexpected link in Skill.')
            value = ['link', os.readlink(file)]
        elif file.is_dir():
            value = ['directory']
        else:
            require(file.is_file(), 'Unexpected file type.')
            value = ['file', sha(file)]
        h.update(json.dumps([str(relative), file.lstat().st_mode, value]).encode())
    return h.hexdigest()


def save(file, value):
    with tempfile.NamedTemporaryFile(dir=file.parent, mode='w', delete=False) as tmp:
        json.dump(value, tmp, indent=2)
    os.replace(tmp.name, file)


def exchange(left, right):
    libc = ctypes.CDLL(None, use_errno=True)
    a, b = os.fsencode(left), os.fsencode(right)
    if sys.platform == 'darwin':
        result = libc.renamex_np(a, b, 2)  # RENAME_SWAP
    elif sys.platform == 'linux':
        result = libc.renameat2(-100, a, -100, b, 2)  # AT_FDCWD, RENAME_EXCHANGE
    else:
        raise Blocked('Atomic exchange unavailable.')
    if result:
        raise OSError(ctypes.get_errno(), 'Directory exchange failed.')


class Package:
    def __init__(self, request):
        self.request = request
        self.config = c = request['config']
        self.name = c['package']
        self.module = c['git']['module']
        self.remote, self.branch = c['source'][4:].rsplit('@', 1)
        self.ref = 'refs/heads/' + self.branch
        self.home = Path.home().resolve()
        self.uv = Path(request['executable'])
        self.root = self.home / '.local/share/uv/tools' / self.name
        self.state = self.home / '.local/state/skill-flow/git-packages' / self.name
        self.record = self.state / 'installed.json'
        self.generation = self.state / 'generation.json'
        self.env = dict(HOME=str(self.home), PATH='/usr/bin:/bin', SSH_AUTH_SOCK=os.getenv('SSH_AUTH_SOCK', ''),
                        GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null',
                        GIT_NO_REPLACE_OBJECTS='1', GIT_TERMINAL_PROMPT='0',
                        GIT_SSH_COMMAND='ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10',
                        UV_PYTHON_DOWNLOADS='never', PYTHONDONTWRITEBYTECODE='1')
        require(self.state.resolve() == self.state and self.root.resolve(strict=True) == self.root,
                'Unexpected installation or state path.')
        if 'approval' in request:
            self.state.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.state.exists():
            stat = self.state.stat()
            require(stat.st_uid == os.getuid() and not stat.st_mode & 0o077, 'Unsafe state directory.')
            for file in (self.record, self.generation, self.state / 'lock'):
                require(not file.is_symlink(), 'Unexpected state link.')
        site, = self.root.glob('lib/python*/site-packages')
        self.site = site.relative_to(self.root)
        require(re.fullmatch(r'python3\.\d+', site.parent.name), 'Unsupported layout.')

    def run(self, *args):
        return subprocess.run(args, env=self.env, cwd=self.home, capture_output=True,
                              timeout=120, check=True).stdout.decode().rstrip('\n')

    def git(self, *args):
        return self.run('/usr/bin/git', '--git-dir', self.repo, '-c', 'http.followRedirects=false',
                        '-c', 'core.hooksPath=/dev/null', *args)

    def read_branch(self, *args):
        # Only retry transient SSH disconnects during reads of the same ref.
        for attempt in range(5):
            try:
                return self.git(*args, self.remote, self.ref)
            except subprocess.CalledProcessError as error:
                transient = (b'Connection closed by ', b'Connection reset by ', b'kex_exchange_identification:')
                if attempt == 4 or not self.remote.startswith('ssh://') or not any(
                        marker in error.stderr for marker in transient):
                    raise
                time.sleep(0.25 * (attempt + 1))

    def head(self):
        line = self.read_branch('ls-remote', '--refs')
        require(re.fullmatch(r'[a-f0-9]{40}\t' + re.escape(self.ref), line), 'Branch unavailable.')
        return line[:40]

    def identity(self):
        file = Path(self.request['file'])
        require(file.resolve() == file and not file.stat().st_mode & 0o077 and
                file.stat().st_uid == os.getuid() and file.stat().st_nlink == 1 and
                sha(file) == self.request['review'] and sha(self.uv) == self.config['managerSha256'],
                'Configuration or manager changed.')
        receipt = self.root / 'uv-receipt.toml'
        require(receipt.resolve() == receipt, 'Unexpected receipt link.')
        tool = tomllib.loads(receipt.read_text())['tool']
        requirement, = tool['requirements']
        # uv may retain HTTPS provenance for a checkout later accessed over SSH.
        origins = {self.remote, self.remote.replace('ssh://git@', 'https://', 1)}
        require(requirement in [{'name': self.name, 'git': url + '?rev=' + self.branch}
                                for url in origins], 'Receipt source or branch changed.')
        row, = self.request['before']['cli']
        entry, = tool['entrypoints']
        cli = Path(row['lookup']['selected']['path'])
        launcher = self.root / 'bin' / row['name']
        require(entry == {'name': row['name'], 'from': self.name, 'install-path': str(cli)} and
                cli.resolve(strict=True) == launcher and os.access(launcher, os.X_OK) and
                sha(launcher) == row['lookup']['selected']['sha256'], 'Launcher changed.')
        python = (self.root / 'bin/python').resolve(strict=True)
        skills = {}
        for row in self.request['before']['skills']:
            for item in (row['origin'], row['lookup']['selected'], *row['lookup']['aliases']):
                path = Path(item['path'])
                real = path.resolve(strict=True)
                require(str(real) == item['realPath'] and real.name == 'SKILL.md' and
                        sha(real) == item['sha256'] and not real.is_relative_to(self.root),
                        'Skill path or document changed.')
                skills[str(path.parent)] = [str(real.parent), digest(real.parent)]
        return dict(config=self.request['review'], manager=str(self.uv), receipt=sha(receipt),
                    launcher=sha(launcher), python=[str(python), sha(python)], skills=skills)

    def program(self, root, revision, mirror=None):
        site = root / self.site
        info, = site.glob(self.name.replace('-', '_') + '-*.dist-info')
        require(info.resolve() == info and all(not f.is_symlink() and (f.is_dir() or f.is_file())
                for f in info.rglob("*")), 'Unexpected distribution metadata.')
        origin = json.loads((info / 'direct_url.json').read_text())
        local = self.config['git'].get('localOrigin')
        if not mirror and local and origin == {'url': Path(local).as_uri(), 'dir_info': {}}:
            require(revision == self.config['git']['commit'], 'Local origin requires the adopted commit.')
        else:
            vcs = origin['vcs_info']
            require(origin['url'] == (mirror or self.remote) and vcs['vcs'] == 'git'
                    and vcs['commit_id'] == revision, 'Installed Git provenance changed.')
        blobs = {}
        for line in self.git('ls-tree', '-r', '-z', revision, '--', self.module).split('\0'):
            if not line:
                continue
            attrs, name = line.split('\t', 1)
            mode, kind, oid = attrs.split()
            require(kind == 'blob' and mode in ('100644', '100755'), 'Unsupported package tree.')
            blobs[name] = oid
        folder = site / self.module
        require(blobs and folder.is_dir() and folder.resolve() == folder, 'Package directory mismatch.')
        for file in folder.rglob('*'):
            require(not file.is_symlink(), 'Unexpected package link.')
            if file.is_dir() or '__pycache__' in file.relative_to(folder).parts:
                continue
            require(file.is_file(), 'Unexpected package file.')
            data = file.read_bytes()
            oid = hashlib.sha1(b'blob %d\0' % len(data) + data).hexdigest()
            require(blobs.pop(str(file.relative_to(site)), None) == oid, 'Installed program differs from Git.')
        require(not blobs, 'Incomplete installed program.')
        return info.name

    def snapshot(self, revision, mirror):
        identity = self.identity()
        self.program(self.root, revision, mirror)
        return dict(commit=revision, mirror=mirror, identity=identity, environment=digest(self.root, True))

    def preview(self):
        baseline = json.loads(self.record.read_text()) if self.record.exists() else None
        src = baseline['commit'] if baseline else self.config['git']['commit']
        mirror = baseline['mirror'] if baseline else None
        self.git('check-ref-format', self.ref)
        self.read_branch('fetch', '--no-tags', '--no-recurse-submodules')
        dst = self.git('rev-parse', 'FETCH_HEAD^{commit}')
        require(self.head() == dst, 'Branch moved during fetch.')
        self.git('merge-base', '--is-ancestor', self.config['git']['commit'], src)
        self.git('merge-base', '--is-ancestor', src, dst)
        installed = self.snapshot(src, mirror)
        require(baseline is None or baseline == installed, 'Adopted installation or Skill tree changed.')
        if self.request['action'] == 'update':
            self.git('diff', '--exit-code', src, dst, '--', 'pyproject.toml', 'setup.cfg', 'setup.py',
                     'constraints*.txt', 'requirements*.txt', 'uv.lock', 'hatch.toml')
        return dict(adopted=baseline is not None, current=src == dst, expected=src, target=dst,
                    tree=self.git('rev-parse', dst + '^{tree}'), installed=installed,
                    build=self.build_args('<staging>', 'file://<verified-repo>', dst),
                    commits=self.git('rev-list', '--reverse', src + '..' + dst).splitlines(),
                    changes=self.git('diff', '--stat', src, dst),
                    generation=json.loads(self.generation.read_text()) if self.generation.exists() else 'initial')

    def build_args(self, built, mirror, dst):
        return ['--offline', '--no-config', 'pip', 'install', '--link-mode', 'copy',
                '--no-deps', '--python', str(self.root / 'bin/python'), '--prefix', str(built),
                self.name + ' @ git+' + mirror + '@' + dst]

    def stage(self, work, dst):
        built = work / 'built'
        candidate = work / 'previous'
        mirror = self.repo.as_uri()
        self.git('update-ref', 'HEAD', dst)
        self.run(self.uv, *self.build_args(built, mirror, dst))
        info = self.program(built, dst, mirror)
        launcher = self.config['cli'][0]['name']
        require(sha(built / 'bin' / launcher) == sha(self.root / 'bin' / launcher)
                and {f.name for f in (built / self.site).iterdir()} == {self.module, info},
                'Staged launcher or package layout changed.')
        shutil.copytree(self.root, candidate, symlinks=True)
        for name in (self.module, info):
            (candidate / self.site / name).rename(work / name)
            (built / self.site / name).rename(candidate / self.site / name)
        self.program(candidate, dst, mirror)

    def update(self, plan):
        work = Path(tempfile.mkdtemp(prefix='upgrade-', dir=self.state))
        save(work / 'plan.json', plan)
        previous = work / 'previous'
        src, dst = plan['expected'], plan['target']
        old = plan['installed']
        result = dict(transaction=str(work), target=dst, beforeCommit=src)
        try:
            self.repo = self.repo.rename(work / 'source.git')
            self.stage(work, dst)
            staged = digest(previous, True)
            require(self.head() == dst and self.snapshot(src, old['mirror']) == old and
                    json.loads(self.record.read_text()) == old, 'Changed during staging.')
            exchange(self.root, previous)
        except Exception:
            return dict(result, status='failed')
        try:
            installed = self.snapshot(dst, self.repo.as_uri())
            require(installed['identity'] == old['identity'] and installed['environment'] == staged
                    and digest(previous, True) == old['environment'], 'Swap verification failed.')
            listing = self.run(self.uv, '--offline', '--no-config', 'tool', 'list', '--show-paths')
            require(any(line.startswith(self.name + ' v') and line.endswith(' (' + str(self.root) + ')')
                        for line in listing.splitlines()), 'uv registration changed.')
            save(self.record, installed)
            return dict(result, status='updated', installed=dst, backup=str(previous))
        except Exception:
            try:
                exchange(self.root, previous)
                require(self.snapshot(src, old['mirror']) == old, 'Rollback verification failed.')
                return dict(result, status='rolled-back', installed=src)
            except Exception:
                return dict(result, status='recovery-required')

    def execute(self):
        if 'approval' not in self.request:
            with tempfile.TemporaryDirectory() as temp:
                self.repo = Path(temp) / 'repo.git'
                self.run('/usr/bin/git', 'init', '--bare', '--template=', self.repo)
                return self.preview()
        with (self.state / 'lock').open('a') as lock, tempfile.TemporaryDirectory(dir=self.state) as temp:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.repo = Path(temp) / 'repo.git'
            self.run('/usr/bin/git', 'init', '--bare', '--template=', self.repo)
            plan = self.preview()
            require(plan == self.request['approval'], 'Preview expired.')
            # Consume the approval even on build failure or verified rollback.
            save(self.generation, secrets.token_hex(32))
            if self.request['action'] == 'adopt':
                require(not plan['adopted'], 'Already adopted.')
                save(self.record, plan['installed'])
                return dict(status='adopted', installed=plan['expected'])
            require(self.request['action'] == 'update' and plan['adopted'] and not plan['current'],
                    'No approved update.')
            return self.update(plan)


if __name__ == '__main__':
    os.umask(0o077)
    try:
        print(json.dumps(Package(json.load(sys.stdin)).execute()))
    except Blocked as error:
        print(json.dumps(dict(error=str(error))))
    except Exception:
        print(json.dumps(dict(error='Verify tool layout, Git branch, ancestry, build metadata and package lock.')))
