"""Run after npm run build. Real uv, local Git only, isolated HOME and cache."""
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile

cli = Path(__file__).resolve().parents[2] / 'apps/cli/dist/cli.js'
uv = shutil.which('uv')
node = shutil.which('node')
assert uv and node and cli.exists()

# Minimal wheel backend without registry dependencies.
backend = """
from pathlib import Path
import zipfile

def build_wheel(wheel_directory, config_settings=None, metadata_directory=None):
    name = 'demo_kit-2.0-py3-none-any.whl'
    info = 'demo_kit-2.0.dist-info/'
    with zipfile.ZipFile(Path(wheel_directory) / name, 'w') as z:
        z.write('widget/__init__.py')
        z.writestr(info+'METADATA', 'Metadata-Version: 2.1\\nName: demo-kit\\nVersion: 2.0\\n')
        z.writestr(info+'WHEEL', 'Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')
        z.writestr(info+'entry_points.txt', '[console_scripts]\\ndemo = widget:main\\n')
        z.writestr(info+'RECORD', ''.join(f+',,\\n' for f in z.namelist()+[info+'RECORD']))
    return name
"""
project = """
[project]
name = "demo-kit"
version = "2.0"
[build-system]
requires = []
build-backend = "builder"
backend-path = ["."]
"""


def sha(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def tree(root):
    return {str(f.relative_to(root)): os.readlink(f) if f.is_symlink() else sha(f)
            for f in root.rglob('*') if f.is_file() or f.is_symlink()}


def test(home):
    env = dict(HOME=str(home), SKILL_FLOW_STATE_ROOT=str(home / 'audit'),
               GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null', PATH='/usr/bin:/bin',
               UV_OFFLINE='1', UV_PYTHON_DOWNLOADS='never', PYTHONDONTWRITEBYTECODE='1')

    def run(*args, code=0, data=None):
        process = subprocess.run(args, cwd=home, env=env, capture_output=True, text=True, input=data, timeout=60)
        assert process.returncode == code, (args, process.returncode, process.stdout, process.stderr)
        return process.stdout.strip()

    repo = home / 'tools.git'
    run('git', 'init', '--bare', '--initial-branch=stable', repo)

    def git(*args, data=None):
        return run('git', '--git-dir', repo, *args, data=data)

    def fixture(branch, value, metadata=project):
        data = f'commit refs/heads/{branch}\ncommitter Fixture <example@example.test> 1000000000 +0000\ndata 4\ntest\n'
        if branch in git('branch', '--format=%(refname:short)').splitlines():
            data += 'from ' + git('rev-parse', branch) + '\n'
        for path, text in [('pyproject.toml', metadata), ('builder.py', backend),
                           ('widget/__init__.py', f'def main(): print({value})\n')]:
            data += f'M 100644 inline {path}\ndata {len(text)}\n{text}\n'
        git('fast-import', '--quiet', data=data+'\n')
        return git('rev-parse', branch)

    old = fixture('stable', 1)
    source = 'git+' + repo.as_uri() + '@stable'
    run(uv, '--no-config', '--offline', 'tool', 'install', '--python', sys.executable, source)
    bin_dir = home / '.local/bin'
    wrapper = bin_dir / 'uv'
    # Only the post-swap verification fails. Every install and inspection uses real uv.
    wrapper.write_text('#!/bin/sh\nif [ "$*" = "--offline --no-config tool list --show-paths" ] && '
                       '[ -e "$HOME/fault" ]; then exit 91; fi\nexec ' + shlex.quote(uv) + ' "$@"\n')
    wrapper.chmod(0o700)
    skill = home / 'client/demo'
    skill.mkdir(parents=True)
    (skill / 'SKILL.md').write_text('---\nname: demo\ndescription: local demo\n---\ncustomized\n')
    reference = skill / 'notes.txt'
    reference.write_text('local only')
    registration = json.loads(run(node, cli, 'adopt', skill, '--name', 'demo', '--json'))['data']
    leaf = registration['leafs'][0]
    config = dict(manager='uv', package='demo-kit', managerSha256=sha(wrapper), source=source,
                  git=dict(module='widget', commit=old), install=[], update=[], check=['tool', 'list', '--show-paths'],
                  cli=[dict(entry='shell', name='demo', roots=[str(bin_dir)])],
                  skills=[dict(entry='client', name='demo', roots=[str(skill.parent)], private=True,
                               sourceId=leaf['sourceId'], leafId=leaf['id'])])
    doc = home / '.config/skill-flow/packages/demo-kit.json'
    doc.parent.mkdir(parents=True)
    doc.write_text(json.dumps(config))
    doc.chmod(0o600)
    root = home / '.local/share/uv/tools/demo-kit'
    receipt = root / 'uv-receipt.toml'
    program, = root.glob('lib/python*/site-packages/widget/__init__.py')
    origin = next(root.glob('lib/python*/site-packages/demo_kit-*.dist-info/direct_url.json'))
    before, audit, skills, fingerprint = tree(root), tree(home / 'audit'), tree(skill), sha(receipt)

    def package(*args, code=0):
        return json.loads(run(node, cli, 'external', 'package', 'demo-kit', '--json', *args, code=code))['data']

    review = package()['review']

    def action(name, *args, code=0):
        return package('--review', review, '--action', name, *args, code=code)

    assert action('update', code=4)['reason'] == 'adoption-required'
    plan = action('adopt')
    assert plan['confirmation'] is None and plan['git']['current']
    assert not (home / '.local/state/skill-flow/git-packages/demo-kit').exists()
    action('adopt', '--consent-adopt', plan['adoptionConsent'])
    action('adopt', '--consent-adopt', plan['adoptionConsent'], code=4)
    assert tree(root) == before and action('update')['confirmation'] is None
    print('verified separate adoption and no-op')
    new = fixture('stable', 2)
    check = action('check')
    assert check['reason'] == 'update-available' and check['confirmation'] is None
    preview = action('update')
    token = preview['confirmation']
    assert token and preview['git']['commits'] == [new]
    for file in [program, origin, reference, receipt, wrapper, doc]:
        raw = file.read_bytes()
        file.write_bytes(raw + b' ')
        action('update', '--confirm', token, code=4)
        file.write_bytes(raw)
    unrelated = fixture('other', 3)
    git('update-ref', 'refs/heads/stable', unrelated)
    action('update', code=4)
    git('update-ref', 'refs/heads/stable', new)
    fixture('stable', 4, project+'\n# build changed')
    action('update', code=4)
    git('update-ref', 'refs/heads/stable', new)
    fixture('stable', 5)
    action('update', '--confirm', token, code=4)
    git('update-ref', 'refs/heads/stable', new)
    assert tree(root) == before
    print('verified drift, divergent history, build metadata and moved branch rejection')
    fault = home / 'fault'
    fault.touch()
    failed = action('update', '--confirm', action('update')['confirmation'], code=1)
    assert failed['status'] == 'rolled-back' and tree(root) == before, failed
    fault.unlink()
    action('update', '--confirm', token, code=4)
    token = action('update')['confirmation']
    result = action('update', '--confirm', token)
    assert result['installed'] == new and tree(Path(result['backup'])) == before
    action('update', '--confirm', token, code=4)
    assert action('update')['reason'] == 'already-current'
    assert run(bin_dir / 'demo') == '2'
    assert sha(receipt) == fingerprint and tree(skill) == skills and tree(home / 'audit') == audit
    print('verified rollback, retry, backup, replay rejection, unchanged receipt, Skill and audit')


with tempfile.TemporaryDirectory(prefix='git-package-') as directory:
    test(Path(directory).resolve())
