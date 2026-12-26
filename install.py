"""Cross-platform bootstrap. Run with Python 3.11+ from any directory."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


def install():
    if sys.version_info < (3, 11):
        sys.exit("HiveMind requires Python 3.11 or later")
    for tool in ("git", "node", "npm"):
        if not shutil.which(tool):
            sys.exit(f"{tool} is missing. Install Git and Node.js 22.13+ with npm.")
    version = subprocess.check_output(["node", "-p", "process.versions.node"], text=True)
    if tuple(map(int, version.strip().split(".")[:2])) < (22, 13):
        sys.exit("HiveMind requires Node.js 22.13 or later")
    base = (Path(os.getenv("LOCALAPPDATA") or "~/AppData/Local") if os.name == "nt"
            else Path("~/.local/share"))
    home = Path(os.getenv("HIVEMIND_HOME") or base / "hivemind").expanduser().resolve()
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    releases = home / "releases"
    releases.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=releases) as tmp:
        source = Path(tmp) / "source"
        subprocess.run(["git", "clone", "-q", "--depth=1", "--branch", "main",
                        "https://github.com/Ameer-Jamal/HiveMind.git", str(source)], check=True)
        rev = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip()
        release = releases / rev
        if not release.exists():
            source.rename(release)
    print("HiveMind", rev[:12], "at", release, flush=True)
    return subprocess.call([sys.executable, str(release / "bin/hivemind"), "setup"], cwd=release)


if __name__ == "__main__":
    sys.exit(install())
