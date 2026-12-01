#!/bin/sh
# Prints the app's version (the workspace's package.json).
sed -n 's/^  "version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$(dirname "$0")/../package.json" | head -n 1
