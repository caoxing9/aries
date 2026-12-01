#!/bin/sh
# Sets the app's version in the workspace's package.json (what
# version.sh reads), the service's Cargo.toml, the Mac and phone apps'
# package.json and the lock files: set-version.sh v0.2.0
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
V="${1#v}"
case "$V" in refs/tags/*) V="${V#refs/tags/v}" ;; esac
python3 - "$ROOT" "$V" <<'PY'
import json, re, sys
root, v = sys.argv[1], sys.argv[2]
for manifest in ("crates/sophon-service/Cargo.toml",):
    p = f"{root}/{manifest}"
    s = open(p).read()
    s = re.sub(r'(?m)^version = "[^"]*"', f'version = "{v}"', s, count=1)
    open(p, "w").write(s)
for manifest in ("package.json", "desktop/package.json", "mobile/package.json"):
    p = f"{root}/{manifest}"
    d = json.load(open(p))
    d["version"] = v
    open(p, "w").write(json.dumps(d, indent=2, ensure_ascii=False) + "\n")
# The workspace's one lock names each app's version.
p = f"{root}/package-lock.json"
d = json.load(open(p))
for key in ("", "desktop", "mobile"):
    if key in d["packages"]:
        d["packages"][key]["version"] = v
open(p, "w").write(json.dumps(d, indent=2, ensure_ascii=False) + "\n")
p = f"{root}/Cargo.lock"
s = open(p).read()
s = re.sub(r'(?m)^(name = "sophon-service"\n)version = "[^"]*"', lambda m: m[1] + f'version = "{v}"', s)
open(p, "w").write(s)
PY
echo "version $V"
