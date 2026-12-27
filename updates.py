"""Install tested component pins into fresh directories. The manager owns the lock."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

PUBLIC = {"memory", "dispatch", "snooze", "repolens", "ssm"}
URL = "https://raw.githubusercontent.com/Ameer-Jamal/HiveMind/main/components.lock.json"
NATIVE = {"memory": "agent-memory", "dispatch": "agent-dispatcher"}


def due(home):
    marker = home / "auto-update"
    return (marker.exists() and marker.read_text().strip() == "on" and not os.getenv("CI") and not os.getenv("AGENT_DISPATCHER_WORKER")
            and not os.getenv("HIVEMIND_NO_UPDATE") and time.time() - marker.stat().st_mtime >= 86400)


def schedule(m):
    if not due(m.HOME):
        return
    options = dict(creationflags=0x08000000) if m.WINDOWS else dict(start_new_session=True)
    with (m.HOME / "updates.log").open("ab") as log:
        subprocess.Popen([sys.executable, str(m.SELF), "sync", "--auto"], stdin=subprocess.DEVNULL,
                         stdout=log, stderr=log, cwd=m.ROOT, **options)


def revisions(m):
    try:
        with urllib.request.urlopen(URL, timeout=25) as response:
            pins = json.load(response)
    except OSError:
        with tempfile.TemporaryDirectory() as temp:
            subprocess.run(["git", "clone", "-q", "--depth=1", "--branch", "main",
                            "https://github.com/Ameer-Jamal/HiveMind.git", temp],
                           check=True, timeout=90)
            pins = json.loads((Path(temp) / "components.lock.json").read_text())
    result = {name: pins[name] for name in PUBLIC}
    # Keep private commit IDs and access on this machine.
    try:
        remote = subprocess.check_output(
            ["git", "ls-remote", m.specs["gateway"]["repo"], "HEAD"], timeout=25,
            stderr=subprocess.DEVNULL, text=True)
        result["gateway"] = remote.split()[0]
    except (IndexError, OSError, subprocess.SubprocessError):
        print("gateway: no upstream access, keeping installed version")
    if not all(re.fullmatch("[0-9a-f]{40}", ref) for ref in result.values()):
        raise ValueError("Invalid update metadata")
    return result


def native_spec(m, name, entry, spec):
    args = list(spec.get("args", []))
    env = dict(spec.get("env", {}))
    if name in ("memory", "dispatch") and args and args[0].endswith((".js", ".mjs")):
        args.pop(0)
    elif name == "snooze" and args[:2] == ["-m", "snooze_mcp"]:
        args = args[2:]
    elif name in ("repolens", "ssm") and args and Path(args[0]).name == "mcp_server.py":
        script = Path(args.pop(0))
        if name == "ssm":
            env.setdefault("SSM_BRIDGE_CONFIG", str(script.with_name("targets.json")))
    elif args != entry["args"]:
        return None
    cmd = m.command(entry)
    return dict(spec, command=shutil.which(cmd[0]) or cmd[0], args=cmd[1:] + args, env=env)


def probe(m, python, **payload):
    subprocess.run([python, str(m.ROOT / "update_health.py")], check=True, timeout=95,
                   text=True, input=json.dumps(payload))


def profile_digest(home):
    digest = hashlib.sha256()
    for path in sorted((home / "profiles").glob("*.json")):
        digest.update(path.name.encode())
        digest.update(path.read_bytes())
    return digest.hexdigest()


def validate(m, name, new, old):
    gateway = new if name == "gateway" else m.state["gateway"]["current"]
    python = m.command(gateway)[0]
    if name == "gateway":
        subprocess.run([python, "-m", "unittest", "discover", "-s", "tests"],
                       cwd=new["path"], check=True, timeout=240)
    else:
        def default(entry):
            argv = m.command(entry)
            return dict(command=argv[0], args=argv[1:] + entry["args"])
        probe(m, python, after=default(new), before=default(old) if old else None)
        key = NATIVE.get(name, name)
        managed = {}
        checked = set()
        for path in (m.HOME / "profiles").glob("*.json"):
            spec = m.read(path)["servers"].get(key)
            if not spec:
                continue
            after = native_spec(m, name, new, spec)
            if not after:
                continue
            binding = (old or new).get("profiles", {}).get(path.name, {})
            before = binding["command"] if binding.get("source") == spec else spec
            fingerprint = json.dumps([before, after], sort_keys=True)
            if fingerprint not in checked:
                probe(m, python, before=before, after=after, tools=spec.get("tools", []))
                checked.add(fingerprint)
            managed[path.name] = {"source": spec, "command": after}
        new["profiles"] = managed
        new["profile_digest"] = profile_digest(m.HOME)
    discovery(m, name, new, python, profiles=True)


def discovery(m, name, new, python, profiles=False):
    # Stage discovery without redirecting concurrent clients to an untested build.
    with tempfile.TemporaryDirectory(dir=m.HOME) as tmp:
        state = {**m.state, name: {**m.state[name], "current": new}}
        (Path(tmp) / "state.json").write_text(json.dumps(state), encoding="utf-8")
        env = {"HIVEMIND_HOME": tmp, "HIVEMIND_NO_UPDATE": "1"}
        args = [str(m.SELF), "serve"]
        probe(m, python, combined=dict(command=sys.executable, args=args, env=env))
        if profiles:
            seen = set()
            for path in (m.HOME / "profiles").glob("*.json"):
                if name != "gateway" and path.name not in new.get("profiles", {}):
                    continue
                data = path.read_bytes()
                if data in seen:
                    continue
                seen.add(data)
                target = Path(tmp) / "profiles" / path.name
                target.parent.mkdir(exist_ok=True)
                target.write_bytes(data)
                required = [tool for spec in json.loads(data)["servers"].values()
                            for tool in spec.get("tools", [])]
                probe(m, python, combined=dict(command=sys.executable,
                      args=args + ["--profile", path.stem], env=env), tools=required)


def advance(record, ref, build, test, save, refresh=False):
    old = record["current"]
    if ref == record.get("blocked"):
        return "quarantined"
    if old["commit"] == ref and not refresh:
        return "current"
    changed = old["commit"] != ref
    new = build(ref) if changed else dict(old)
    test(new, old)
    snapshot = dict(record)
    if changed:
        record["previous"] = old
        new["automatic"] = True
    record["current"] = new
    save()
    try:
        if changed:
            test(new, None)
    except Exception:
        record.clear()
        record.update(snapshot, blocked=ref)
        save()
        raise
    return "updated" if changed else "verified"


def health_check(record, test, save):
    current, previous = record["current"], record.get("previous")
    if not previous or not current.get("automatic") or current["commit"] == previous["commit"]:
        return
    try:
        test(current)
    except Exception:
        test(previous)
        record.update(current=previous, previous=current, blocked=current["commit"])
        save()
        raise


def sync(m, automatic):
    if automatic and not due(m.HOME):
        return 0
    os.environ["GIT_TERMINAL_PROMPT"] = "0"
    if automatic:
        (m.HOME / "auto-update").touch()
    pins = revisions(m)
    failures = 0
    for name, ref in sorted(pins.items()):
        record = m.state.get(name, {})
        if not record.get("current") or not m.enabled(name):
            continue
        try:
            def health(entry):
                if name == "gateway":
                    discovery(m, name, entry, m.command(entry)[0])
                else:
                    cmd = m.command(entry)
                    probe(m, m.command(m.active("gateway"))[0],
                          after=dict(command=cmd[0], args=cmd[1:] + entry["args"]))
            health_check(record, health, lambda: m.save(m.state))
            refresh = name != "gateway" and record["current"].get("profile_digest") != profile_digest(m.HOME)
            result = advance(record, ref, lambda rev: m.build(name, m.specs[name], rev),
                             lambda new, old: validate(m, name, new, old), lambda: m.save(m.state), refresh)
            print(name, result, ref[:10])
        except Exception as exc:
            failures += 1
            print(name, "kept previous version", type(exc).__name__, file=sys.stderr)
    if (m.HOME / "auto-update").exists():
        (m.HOME / "auto-update").touch()
    return int(bool(failures))
