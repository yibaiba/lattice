#!/usr/bin/env bash
set -euo pipefail

# One-line installer for Lattice (requires Node >= 22.13, git, and pnpm)
REPO_URL="${LATTICE_REPO_URL:-https://github.com/yibaiba/lattice.git}"
INSTALL_DIR="${LATTICE_INSTALL_DIR:-$HOME/.local/share/lattice}"
BIN_DIR="${LATTICE_BIN_DIR:-$HOME/.local/bin}"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (>= 22.13) is required." >&2
  exit 1
fi

NODE_VER="$(node -p 'process.versions.node')"
NODE_MAJOR="$(printf '%s' "$NODE_VER" | cut -d. -f1)"
NODE_MINOR="$(printf '%s' "$NODE_VER" | cut -d. -f2)"
if [ "${NODE_MAJOR}" -lt 22 ] || { [ "${NODE_MAJOR}" -eq 22 ] && [ "${NODE_MINOR}" -lt 13 ]; }; then
  echo "Error: Node.js >= 22.13.0 is required (found v${NODE_VER})." >&2
  exit 1
fi

if ! command -v git >/dev/null 2>&1; then
  echo "Error: git is required." >&2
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

# Delegate linking/shim generation to link-global.mjs (handles POSIX symlinks, Git Bash shims & lt collision guard)
LATTICE_BIN_DIR="$BIN_DIR" node "$INSTALL_DIR/scripts/link-global.mjs"

echo ""
echo "Lattice installed successfully!"
node "$INSTALL_DIR/packages/cli/dist/bin.js" --version
