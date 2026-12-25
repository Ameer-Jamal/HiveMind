import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
WINDOWS = os.name == "nt"


def load_manager():
    loader = importlib.machinery.SourceFileLoader("hivemind_manager", str(ROOT / "bin/hivemind"))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(module)
    return module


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
        (self.root / name).write_text(json.dumps(data), encoding="utf-8")

    def git(self, *args):
        return subprocess.check_output(["git", "-c", "user.name=Test", "-c",
            "user.email=test@example.org", "-c", "commit.gpgsign=false", *args],
            cwd=self.repo, text=True).strip()

    def commit(self, value):
        (self.repo / "server.py").write_text(f"import sys; print('{value}', *sys.argv[1:])")
        self.git("add", ".")
        self.git("commit", "-qm", value)

    def cli_run(self, *args, fails=False):
        # Windows cannot execute the shebang script; POSIX keeps testing it directly.
        launcher = [sys.executable, str(self.cli)] if WINDOWS else [str(self.cli)]
        p = subprocess.run([*launcher, *args], capture_output=True, text=True,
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
        if WINDOWS:
            self.assertEqual(Path(block["args"][0]).name, "hivemind")
            self.assertEqual(block["args"][1:], ["custom", "serve"])
        else:
            self.assertEqual(block["command"], str(self.cli.resolve()))
            self.assertEqual(block["args"], ["custom", "serve"])
        child = subprocess.run([block["command"], *block["args"]], capture_output=True, text=True,
                               env=dict(os.environ, **block["env"]))
        self.assertEqual(child.stdout.strip(), "first serve", child.stderr)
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
        self.assertNotIn("relayops", specs)
        self.assertFalse(specs["ssm"]["enabled"])


class Platform(unittest.TestCase):
    """Windows path rules, checked offline on every platform."""

    def setUp(self):
        self.manager = load_manager()

    def test_posix_paths_unchanged(self):
        self.manager.WINDOWS = False
        root = Path("/opt/hive")
        self.assertEqual(self.manager.venv_path(root, ".venv/bin/python"), root / ".venv/bin/python")
        block = self.manager.self_command("memory", "mcp")
        self.assertEqual(block, {"command": str(self.manager.SELF), "args": ["memory", "mcp"]})

    def test_windows_venv_and_child_config(self):
        self.manager.WINDOWS = True
        root = Path("C:/hive")
        self.assertEqual(self.manager.venv_path(root, ".venv/bin/python"), root / ".venv/Scripts/python.exe")
        self.assertEqual(self.manager.venv_path(root, ".venv/bin/repolens-mcp"),
                         root / ".venv/Scripts/repolens-mcp.exe")
        self.assertEqual(self.manager.venv_path(root, "dist/src/cli.js"), root / "dist/src/cli.js")
        block = self.manager.self_command("memory", "mcp")
        self.assertEqual(block, {"command": sys.executable, "args": [str(self.manager.SELF), "memory", "mcp"]})

    def test_versioned_interpreter_resolves_script(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            executable = root / ("python3.12.exe" if WINDOWS else "python3.12")
            shutil.copy(sys.executable, executable)
            (root / "server.py").touch()
            command = self.manager.command(dict(path=tmp, run=[str(executable), "server.py"]))
            self.assertEqual(command[1], str(root / "server.py"))

    def test_windows_python_launcher_and_venv_entry(self):
        self.manager.WINDOWS = True
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "server.py").write_text("", encoding="utf-8")
            argv = self.manager.command(dict(path=tmp, run=["python3", "server.py"]))
            self.assertEqual(argv, [sys.executable, str(Path(tmp, "server.py"))])
            scripts = Path(tmp, ".venv", "Scripts")
            scripts.mkdir(parents=True)
            exe = scripts / "tool-mcp.exe"
            shutil.copy(sys.executable, exe)
            argv = self.manager.command(dict(path=tmp, run=[".venv/bin/tool-mcp"]))
            self.assertEqual(argv, [str(exe)])
