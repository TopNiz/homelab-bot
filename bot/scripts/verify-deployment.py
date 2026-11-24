#!/usr/bin/env python3
"""Compare committed production source with an existing deployment, read-only."""
import argparse
import hashlib
import json
from pathlib import Path
import shlex
import subprocess
import sys


def production_paths(root):
    """Map allowlisted tracked source paths to the existing deployment layout."""
    tracked = subprocess.check_output(
        ["git", "-C", str(root), "ls-files", "-z"],
    ).decode().split("\0")
    paths = {}
    isolation_files = {
        ".dockerignore", "Dockerfile", "compose.yaml", "browser-config.json",
        "prepare-skills.py",
    }
    for source in filter(None, tracked):
        try:
            path = Path(source).relative_to("bot")
        except ValueError:
            continue
        name = path.as_posix()
        if len(path.parts) == 1 and path.suffix == ".mjs" and not name.endswith(".test.mjs"):
            paths[source] = "bridge/" + name
        elif name == "homelab-bot.service":
            paths[source] = "@unit"
        elif path.parts[0] == "isolation" and not name.endswith(".test.mjs"):
            if len(path.parts) == 2 and (path.suffix == ".mjs" or path.name in isolation_files):
                paths[source] = name
            elif len(path.parts) == 4 and path.parts[1:3] == ("bot-skills", "rocket-room") and path.name in {"SKILL.md", "room.mjs"}:
                paths[source] = name
    return dict(sorted(paths.items()))


REMOTE = '''import hashlib,json,pathlib,sys
request=json.load(sys.stdin)
root=pathlib.Path.home()/"rocketchat/homelab-bot"
results=[]
for entry in request["files"]:
    name=entry["deployed"]
    if name=="@unit":
        p=pathlib.Path.home()/".config/systemd/user/homelab-bot.service"
    else:
        rel=pathlib.PurePosixPath(name)
        if rel.is_absolute() or ".." in rel.parts:
            raise SystemExit("Invalid deployment path")
        p=root/name
    digest=hashlib.sha256(p.read_bytes()).hexdigest() if p.is_file() else None
    results.append({**entry,"actual":digest,"matches":digest==entry["expected"]})
print(json.dumps({"commit":request["commit"],"files":results,"matches":all(r["matches"] for r in results)},indent=2))
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", help="Existing SSH host alias")
    args = parser.parse_args()
    if args.host.startswith("-") or any(c.isspace() for c in args.host):
        parser.error("Invalid SSH host")
    root = Path(__file__).resolve().parents[2]
    status = subprocess.check_output([
        "git", "-C", str(root), "status", "--porcelain", "--untracked-files=normal",
    ])
    if status:
        sys.exit("Commit all source changes before verifying a deployment")
    commit = subprocess.check_output([
        "git", "-C", str(root), "rev-parse", "HEAD",
    ], text=True).strip()
    files = [
        {"source": source, "deployed": deployed,
         "expected": hashlib.sha256((root / source).read_bytes()).hexdigest()}
        for source, deployed in production_paths(root).items()
    ]
    if not files:
        sys.exit("No tracked production source found")
    command = [
        "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
        "-o", "StrictHostKeyChecking=yes", "-o", "RemoteCommand=none",
        "-o", "RequestTTY=no", "-o", "ControlMaster=no",
        "-o", "ControlPath=none", "-o", "ForwardX11=no",
        args.host, "python3 -c " + shlex.quote(REMOTE),
    ]
    result = subprocess.run(
        command, input=json.dumps({"commit": commit, "files": files}),
        text=True, capture_output=True, timeout=90,
    )
    if result.returncode:
        sys.exit("Remote source verification failed")
    report = json.loads(result.stdout)
    print(json.dumps(report, indent=2))
    return 0 if report["matches"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
