"""Exercise every changed component, including optional ones, on supported runners."""
import json
import os
from pathlib import Path
import subprocess
import sys

home = Path(os.environ["HIVEMIND_HOME"])
cli = [sys.executable, "bin/hivemind"]
gateway = Path(json.loads((home / "state.json").read_text())["gateway"]["current"]["path"])
py = gateway / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
for name in json.loads(os.environ["CANDIDATES"]):
    if os.name == "nt" and name in ("snooze", "dispatch"):
        continue
    if name not in json.loads((home / "state.json").read_text()):
        subprocess.run([*cli, "enable", name], check=True)
    args = json.loads(Path("components.json").read_text())[name]["args"]
    spec = dict(command=sys.executable, args=[str(Path("bin/hivemind").resolve()), name, *args],
                env={"HIVEMIND_HOME": str(home)})
    subprocess.run([py, "update_health.py"], input=json.dumps({"after": spec}), text=True,
                   check=True, timeout=60)
