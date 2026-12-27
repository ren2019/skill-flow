"""After npm run build, exercise the real npm CLI using only a loopback registry."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import hashlib
import io
import json
import os
import shutil
import subprocess
import tarfile
import tempfile
import threading


NAME = "fixture-program"
CLI = Path(__file__).resolve().parents[2] / "apps/cli/dist/cli.js"


def manifest(version):
    return dict(name=NAME, version=version, bin={NAME: "index.js"})


def archive(version):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w:gz") as tar:
        for name, text in [
            ("package.json", json.dumps(manifest(version))),
            ("index.js", "#!/usr/bin/env node\nconsole.log(" + json.dumps(version) + ")\n"),
        ]:
            item = tarfile.TarInfo("package/" + name)
            item.size = len(text.encode())
            item.mode = 0o755 if name.endswith(".js") else 0o644
            tar.addfile(item, io.BytesIO(text.encode()))
    return data.getvalue()


packages = {version: archive(version) for version in ("1.0.0", "2.0.0")}


class Registry(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/" + NAME:
            versions = {}
            for version, tar in packages.items():
                url = f"http://127.0.0.1:{self.server.server_port}/{version}.tgz"
                versions[version] = dict(manifest(version), dist=dict(
                    tarball=url, shasum=hashlib.sha1(tar).hexdigest()))
            body = json.dumps({"name": NAME, "dist-tags": {"latest": "2.0.0"}, "versions": versions}).encode()
            mime = "application/json"
        elif self.path[1:-4] in packages and self.path.endswith(".tgz"):
            body = packages[self.path[1:-4]]
            mime = "application/octet-stream"
        else:
            return self.send_error(404)
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def exercise(home, port):
    prefix = home / "original prefix"
    node = Path(shutil.which("node")).resolve()
    npm = node.with_name("npm")
    env = dict(HOME=str(home), PATH=f"{prefix}/bin:{node.parent}:/usr/bin:/bin",
               SKILL_FLOW_STATE_ROOT=str(home / "state"), SKILL_FLOW_TARGET_CODEX=str(home / "codex"))
    (home / ".npmrc").write_text(
        f"registry=http://127.0.0.1:{port}/\nignore-scripts=true\nupdate-notifier=false\n"
        "audit=false\nfund=false\nfetch-retries=0\n")
    skill = home / "example"
    skill.mkdir()
    (home / "codex").mkdir()
    doc = skill / "SKILL.md"
    original = "---\nname: example\ndescription: Loopback example.\n---\n# Example\n"
    doc.write_text(original)

    def run(*args):
        return subprocess.check_output(args, cwd=home, env=env, timeout=45, text=True)

    def cli(*args):
        output = subprocess.run([node, CLI, *args, "--json"], cwd=home, env=env,
                                timeout=45, text=True, capture_output=True)
        assert output.returncode == 0, output.stdout + output.stderr
        return json.loads(output.stdout)["data"]

    run(npm, "install", "-g", "--prefix", prefix, NAME + "@1.0.0")
    cli("add", skill, "--agent", "codex", "--yes")
    leaf = cli("deps", "list")["choices"][0]["leafId"]
    add = ["deps", "add", "--skill", leaf, "--npm", NAME, "--bin", NAME, "--prefix", prefix]
    preview = cli(*add)
    program = cli(*add, "--confirm", preview["confirmation"])["document"]
    check = cli("check-updates")["dependencies"]
    assert len(check) == 1 and check[0]["update"] == "available", check
    update = ["deps", "update", "--skill", leaf, "--program", program]
    plan = cli(*update)
    assert run(NAME).strip() == "1.0.0"
    result = cli(*update, "--confirm", plan["confirmation"])
    assert result["version"] == "2.0.0" and run(NAME).strip() == "2.0.0"
    assert cli("deps", "check")["checks"][0]["update"] == "current"
    cli("deps", "unlink", "--skill", leaf, "--program", program)
    assert doc.read_text() == original and run(NAME).strip() == "2.0.0"
    print("PASS real npm 1.0.0 -> 2.0.0, launcher, unchanged Skill and unlink")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder, ThreadingHTTPServer(("127.0.0.1", 0), Registry) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            exercise(Path(folder).resolve(), server.server_port)
        finally:
            server.shutdown()
