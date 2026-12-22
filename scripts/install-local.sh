#!/usr/bin/env bash
# Install this pi-memory checkout into the user's pi (replaces the npm:pi-memory package).
#
# Usage:  bash scripts/install-local.sh
#
# Idempotent: safe to re-run after pulling/making changes — it removes any
# previous local-path install of this repo before installing the current one.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Windows-style path for matching against settings.json entries (git-bash: pwd -W)
REPO_ROOT_WIN="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -W 2>/dev/null || pwd)"
BRANCH="$(git -C "$REPO_ROOT" branch --show-current 2>/dev/null || echo detached)"
COMMIT="$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo none)"
SETTINGS="$HOME/.pi/agent/settings.json"

echo "pi-memory source: $REPO_ROOT (branch: $BRANCH, commit: $COMMIT)"

# --- 0. Ensure package dependencies are installed (extension imports need them) ---
if [ ! -d "$REPO_ROOT/node_modules" ]; then
	echo "node_modules missing — installing dependencies ..."
	if command -v bun >/dev/null 2>&1; then
		(cd "$REPO_ROOT" && bun install)
	else
		(cd "$REPO_ROOT" && npm install)
	fi
fi

# --- 1. Remove the old npm:pi-memory package (idempotent) ---
if [ -f "$SETTINGS" ] && node -e '
	const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf-8"));
	process.exit((s.packages || []).includes("npm:pi-memory") ? 0 : 1);
' "$SETTINGS"; then
	echo "Removing npm:pi-memory ..."
	pi remove npm:pi-memory || true
fi
# pi remove only edits settings; clean the leftover package directory if present
rm -rf "$HOME/.pi/agent/npm/node_modules/pi-memory" 2>/dev/null || true

# --- 2. Remove any previous local-path install of this repo (idempotent reinstall) ---
# Local entries in settings.packages may appear as an absolute path, a "./..."
# relative path, or with a path:/file: prefix — match any of these spellings.
if [ -f "$SETTINGS" ]; then
	OLD_SOURCES="$(node -e '
		const fs = require("fs");
		const path = require("path");
		const s = JSON.parse(fs.readFileSync(process.argv[1], "utf-8"));
		const settingsDir = path.dirname(process.argv[1]);
		const toWin = (p) => p.replace(/^\/([a-z])\//, "$1:/");
		const repo = toWin(process.argv[2].toLowerCase().replace(/\\/g, "/")).replace(/\/$/, "");
		// Normalize a settings entry: strip path:/file: and ./ prefixes, then resolve
		// relative entries (pi stores local paths relative to the settings file)
		// against the settings directory so they can be compared to the repo path.
		const norm = (v) => {
			let q = v.toLowerCase().replace(/\\/g, "/").replace(/^(path:|file:)/, "");
			if (q.startsWith("./")) q = q.slice(2);
			if (/^[a-z]:\//.test(q) || q.startsWith("/")) return toWin(q).replace(/\/$/, "");
			const resolved = path.resolve(settingsDir, q);
			return toWin(resolved.toLowerCase().replace(/\\/g, "/")).replace(/\/$/, "");
		};
		const hits = (s.packages || []).filter((p) => {
			const q = norm(p);
			return q === repo || q.startsWith(repo + "/");
		});
		console.log(hits.join("\n"));
	' "$SETTINGS" "$REPO_ROOT_WIN")"
	if [ -n "$OLD_SOURCES" ]; then
		while IFS= read -r src; do
			[ -z "$src" ] && continue
			echo "Removing previous local install: $src"
			# pi remove resolves relative sources from the CWD, so the raw entry
			# string may not match; fall back to the absolute repo path.
			pi remove "$src" 2>/dev/null || pi remove "$REPO_ROOT_WIN" || true
		done <<<"$OLD_SOURCES"
	fi
fi

# --- 3. Install from the local path ---
echo "Installing from local path ..."
pi install "$REPO_ROOT"

# --- 4. Verify ---
echo
echo "Installed packages matching pi-memory:"
pi list 2>/dev/null | grep -i -A1 "pi-memory" || echo "(not found in pi list — check the output above)"
echo
echo "Done. Restart pi (or /reload) to use this checkout."