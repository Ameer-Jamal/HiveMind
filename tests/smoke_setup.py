"""Use a disposable client and server to test setup, failure and second install."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


with tempfile.TemporaryDirectory() as tmp:
    home = Path(tmp)
    runtime = home / "runtime"
    runtime.mkdir()
    state = json.loads((Path(os.environ["HIVEMIND_HOME"]) / "state.json").read_text())
    (runtime / "state.json").write_text(json.dumps({"gateway": state["gateway"], "memory": state["memory"]}))
    client = home / ".cursor/mcp.json"
    client.parent.mkdir()
    backend = home / "server.py"
    backend.write_text('''from mcp.server.fastmcp import FastMCP
app = FastMCP("fixture")
@app.tool()
def sample(value: int) -> int:
    return value
app.run()
''')
    old = {"command": sys.executable, "args": [str(backend)]}
    doc = {"mcpServers": {"agent-memory": old, "other": {"url": "https://example.org"}}}
    original = json.dumps(doc).encode()
    client.write_bytes(original)
    env = dict(os.environ, HOME=tmp, USERPROFILE=tmp, APPDATA=tmp+"/appdata",
               XDG_CONFIG_HOME=tmp+"/.config", CODEX_HOME=tmp+"/.codex", HIVEMIND_HOME=str(runtime))
    # Keep unrelated client executables off PATH on developer machines.
    import shutil
    env["PATH"] = os.pathsep.join({str(Path(shutil.which("node")).parent),
                                   str(Path(sys.executable).parent), os.defpath})

    def run(*args, success=True):
        p = subprocess.run([sys.executable, "bin/hivemind", "configure", *args],
                           env=env, timeout=100, capture_output=True, text=True)
        assert (p.returncode == 0) == success, (p.stdout, p.stderr)

    run("--dry-run")
    assert client.read_bytes() == original
    run()
    updated = client.read_bytes()
    servers = json.loads(updated)["mcpServers"]
    assert set(servers) == {"other", "hivemind"}
    assert servers["other"] == doc["mcpServers"]["other"]
    assert "--profile" in servers["hivemind"]["args"]
    backups = list((runtime / "backups").glob("*/cursor/mcp.json"))
    assert len(backups) == 1 and backups[0].read_bytes() == original
    run()
    assert client.read_bytes() == updated
    client.write_bytes(original)
    backend.write_text("raise SystemExit(1)")
    run(success=False)
    assert client.read_bytes() == original
    print("Verified dry run, migration, backup, repeat setup and failed verification")
