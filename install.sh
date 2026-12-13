#!/usr/bin/env bash
set -euo pipefail

# One-line installer for Lattice (requires Node >= 22.13 and pnpm)
REPO_URL="${LATTICE_REPO_URL:-https://github.com/yibaiba/lattice.git}"
INSTALL_DIR="${LATTICE_INSTALL_DIR:-$HOME/.local/share/lattice}"
BIN_DIR="${LATTICE_BIN_DIR:-$HOME/.local/bin}"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (>= 22.13) is required." >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "${NODE_MAJOR}" -lt 22 ]; then
  echo "Error: Node.js >= 22.13 is required (found $(node -v))." >&2
  exit 1
fi

if ! command -v pnpm >/dev/null 2>&1; then
  echo "Error: pnpm is required (install via 'corepack enable' or 'npm i -g pnpm')." >&2
  exit 1
fi

mkdir -p "$(dirname "$INSTALL_DIR")" "$BIN_DIR"

if [ -d "$INSTALL_DIR/.git" ]; then
  echo "Updating Lattice in $INSTALL_DIR..."
  git -C "$INSTALL_DIR" pull --ff-only
else
  echo "Cloning Lattice into $INSTALL_DIR..."
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

echo "Installing & building standalone bundles..."
(cd "$INSTALL_DIR" && pnpm install --frozen-lockfile && pnpm build)

TARGET_BIN="$INSTALL_DIR/packages/cli/dist/bin.js"
ln -sf "$TARGET_BIN" "$BIN_DIR/lattice"

# Only link shorthand `lt` if no external non-Lattice `lt` exists on PATH or BIN_DIR
EXISTING_LT=""
if [ -e "$BIN_DIR/lt" ] || [ -L "$BIN_DIR/lt" ]; then
  REAL_LT="$(node -p "try{require('fs').realpathSync(process.argv[1])}catch{''}" "$BIN_DIR/lt")"
  if [ "$REAL_LT" != "$TARGET_BIN" ]; then
    EXISTING_LT="$BIN_DIR/lt"
  fi
elif command -v lt >/dev/null 2>&1; then
  CANDIDATE_LT="$(command -v lt)"
  REAL_LT="$(node -p "try{require('fs').realpathSync(process.argv[1])}catch{''}" "$CANDIDATE_LT")"
  if [ "$REAL_LT" != "$TARGET_BIN" ]; then
    EXISTING_LT="$CANDIDATE_LT"
  fi
fi

echo ""
if [ -n "$EXISTING_LT" ] && [ "${LATTICE_FORCE_LT:-0}" != "1" ]; then
  echo "Installed Lattice CLI to $BIN_DIR/lattice"
  echo "Skipped shorthand 'lt' to avoid colliding with existing binary at $EXISTING_LT (use 'lattice' or set LATTICE_FORCE_LT=1)."
else
  ln -sf "$TARGET_BIN" "$BIN_DIR/lt"
  echo "Installed Lattice CLI to $BIN_DIR/{lattice,lt}"
fi

if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  echo "Add to your shell profile: export PATH=\"$BIN_DIR:\$PATH\""
fi
"$BIN_DIR/lattice" --version
