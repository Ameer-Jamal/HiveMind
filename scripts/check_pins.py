"""Select only public default-branch tips with a successful upstream push run."""
import json
import os
from pathlib import Path
import re
import sys
import urllib.error
import urllib.request

CHECKS = {"memory": "Tests", "dispatch": "CI", "snooze": "CI", "repolens": "CI", "ssm": "Tests"}
LOCK = Path("components.lock.json")


def api(path):
    headers = {"Authorization": "Bearer " + os.environ["GH_TOKEN"]}
    url = "https://api.github.com/repos/" + path
    try:
        response = urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=25)
    except urllib.error.HTTPError as error:
        if error.code not in (403, 404):
            raise
        # The workflow token may be limited to HiveMind. Only query public repos.
        response = urllib.request.urlopen(url, timeout=25)
    with response:
        return json.load(response)


def candidate(repo, check, old):
    branch = api(repo)["default_branch"]
    sha = api(repo + "/commits/HEAD")["sha"]
    if sha == old or not re.fullmatch("[a-f0-9]{40}", sha):
        return None
    runs = api(f"{repo}/actions/runs?event=push&head_sha={sha}&per_page=100")
    matches = [r for r in runs["workflow_runs"] if r["head_branch"] == branch
               and r["head_sha"] == sha and r["event"] == "push" and r["name"] == check]
    if matches and max(matches, key=lambda r: r["id"])["conclusion"] == "success":
        return sha
    return None


def discover():
    specs = json.loads(Path("components.json").read_text())
    pins = json.loads(LOCK.read_text())
    changes = {}
    for name, check in CHECKS.items():
        repo = specs[name]["repo"].removeprefix("https://github.com/").removesuffix(".git")
        try:
            sha = candidate(repo, check, pins[name])
        except (OSError, ValueError, KeyError) as exc:
            print(name, type(exc).__name__, file=sys.stderr)
            continue
        print(name, "eligible" if sha else "no approved change", file=sys.stderr)
        if sha:
            changes[name] = sha
    return changes


def apply(updates):
    pins = json.loads(LOCK.read_text())
    for name, sha in updates.items():
        if name not in CHECKS or not re.fullmatch("[a-f0-9]{40}", sha):
            raise ValueError("Invalid upstream pin")
        pins[name] = sha
    LOCK.write_text(json.dumps(pins, indent=2) + "\n", newline="\n")


if __name__ == "__main__":
    if "PINS" in os.environ:
        apply(json.loads(os.environ["PINS"]))
    else:
        print(json.dumps(discover(), separators=(",", ":")))
