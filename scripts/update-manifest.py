#!/usr/bin/env python3
"""latest.json for Mac apps before 0.2.106, which update themselves from it:
the version, the release's notes and each platform's archive (its name,
SHA-256 and size).
  update-manifest.py <version> <notes file> <archive>... > latest.json
An archive's platform is in its name: Sophon-<v>-<platform>.tar.gz."""
import hashlib
import json
import os
import re
import sys

version, notes_path, *archives = sys.argv[1:]
platforms = {}
for path in archives:
    m = re.match(r"Sophon-[^-]+-(.+)\.tar\.gz$", os.path.basename(path))
    if not m:
        continue
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    platforms[m.group(1)] = {"url": os.path.basename(path), "sha256": digest.hexdigest(), "size": os.path.getsize(path)}
print(json.dumps({"id": "dev.sophon.app", "version": version, "notes": open(notes_path).read(), "platforms": platforms}, indent=2, ensure_ascii=False))
