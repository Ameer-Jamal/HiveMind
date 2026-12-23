import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class Manager(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.cli = self.root / "bin/hivemind"
        self.cli.parent.mkdir()
        shutil.copy(ROOT / "bin/hivemind", self.cli)
        self.repo = self.root / "fake source"
        self.repo.mkdir()
        self.git("init", "-q")
        self.commit("first")
        self.pin = self.git("rev-parse", "HEAD")
        spec = dict(repo=str(self.repo), build="none", run=["python3", "server.py"],
                    args=["serve"], enabled=True)
        self.write("components.json", {"custom": spec, "broken": dict(spec, enabled=False)})
        self.write("components.lock.json", {"custom": self.pin})

    def write(self, name, data):
        (self.root / name).write_text(json.dumps(data))

    def git(self, *args):
        return subprocess.check_output(["git", "-c", "user.name=Test", "-c",
            "user.email=test@example.org", "-c", "commit.gpgsign=false", *args],
            cwd=self.repo, text=True).strip()

    def commit(self, value):
        (self.repo / "server.py").write_text(f"import sys; print('{value}', *sys.argv[1:])")
        self.git("add", ".")
        self.git("commit", "-qm", value)

    def cli_run(self, *args, fails=False):
        p = subprocess.run([self.cli, *args], capture_output=True, text=True,
                           env=dict(os.environ, HIVEMIND_HOME=str(self.root / "state")))
        self.assertEqual(p.returncode != 0, fails, p.stderr)
        return p.stdout.strip()

    def test_update_rollback_and_failed_build(self):
        self.commit("second")
        self.cli_run("install")
        self.assertEqual(self.cli_run("custom", "two words"), "first two words")
        self.cli_run("update", "custom")
        self.assertEqual(self.cli_run("custom"), "second")
        self.git("rm", "server.py")
        self.git("commit", "-qm", "bad release")
        self.cli_run("update", "custom", fails=True)
        self.assertEqual(self.cli_run("custom"), "second")
        self.cli_run("rollback", "custom")
        self.assertEqual(self.cli_run("custom"), "first")

    def test_local_only_extension(self):
        self.cli_run("install")
        block = json.loads(self.cli_run("client-config"))["mcpServers"]["custom"]
        self.assertEqual(block["args"], ["custom", "serve"])
        self.assertEqual(json.loads(self.cli_run("gateway-config"))["servers"], {})
        self.cli_run("disable", "custom")
        self.cli_run("custom", fails=True)
        self.cli_run("enable", "custom")
        self.assertEqual(self.cli_run("custom"), "first")
        self.cli_run("enable", "broken", fails=True)
        self.assertEqual(self.cli_run("custom"), "first")

    def test_default_inventory(self):
        specs = json.loads((ROOT / "components.json").read_text())
        pins = json.loads((ROOT / "components.lock.json").read_text())
        self.assertEqual(set(specs), set(pins))
        for ref in pins.values():
            self.assertRegex(ref, "^[0-9a-f]{40}$")
        for name in ["relayops", "ssm"]:
            self.assertFalse(specs[name]["enabled"])
