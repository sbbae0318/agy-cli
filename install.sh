#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="${1:-$HOME/.local/bin}"
TARGET="$BIN_DIR/agy-cc"

mkdir -p "$BIN_DIR"
chmod +x "$REPO_DIR/bin/agy-cc"

if [ ! -d "$REPO_DIR/node_modules/@xterm/headless" ]; then
  echo "Installing dependencies with bun..."
  (cd "$REPO_DIR" && bun install)
fi

ln -sfn "$REPO_DIR/bin/agy-cc" "$TARGET"

echo "Installed: $TARGET -> $REPO_DIR/bin/agy-cc"
echo "Run 'agy-cc' from any terminal (or 'agy-cc --list' for table view)."
