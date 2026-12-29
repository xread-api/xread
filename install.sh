#!/bin/sh
# xread CLI installer.
#
#   curl -q -fsS --proto '=https' https://xread.dev/install.sh | sh
#
# Environment:
#   XREAD_INSTALL_DIR   where the xread command goes (default: ~/.local/bin)
#   XREAD_BASE_URL      server to download from (default: the server that served this script)
#   XREAD_DRY_RUN=1     download and verify only, install nothing
#
# What it does: checks Node.js 18+, downloads xread.mjs and its SHA-256, verifies the checksum
# (fails closed on any mismatch), installs xread.mjs with an `xread` link next to it, and tells
# you how to add the directory to PATH if needed. Nothing else on the system is changed.

set -eu
umask 077

DEFAULT_BASE_URL="https://xread.dev"
BASE_URL="${XREAD_BASE_URL:-$DEFAULT_BASE_URL}"
BASE_URL="${BASE_URL%/}"
MIN_NODE_MAJOR=18

say() { printf '%s\n' "$*"; }
fail() {
	printf 'xread install: %s\n' "$*" >&2
	exit 1
}

# --- Node.js ------------------------------------------------------------------
if ! command -v node >/dev/null 2>&1; then
	say "xread needs Node.js $MIN_NODE_MAJOR or newer, and node was not found." >&2
	say "Install it, then rerun this installer:" >&2
	say "  macOS:   brew install node" >&2
	say "  Linux:   https://nodejs.org/en/download (or your package manager)" >&2
	say "  Any OS:  https://github.com/nvm-sh/nvm  then: nvm install --lts" >&2
	exit 1
fi
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
case "$NODE_MAJOR" in
'' | *[!0-9]*) NODE_MAJOR=0 ;;
esac
if [ "$NODE_MAJOR" -lt "$MIN_NODE_MAJOR" ]; then
	fail "Node.js $MIN_NODE_MAJOR+ is required, found $(node --version 2>/dev/null || echo unknown). Upgrade Node.js and rerun."
fi

# --- Tools --------------------------------------------------------------------
# Use the canonical URL with both downloaders. Never follow a redirect for executable code.
BASE_URL=$(node -e '
  try {
    const raw = process.argv[1];
    const url = new URL(raw);
    if (!/^https?:\/\/[^/]/i.test(raw) || /[\s\\?#]/.test(raw) || url.username || url.password) process.exit(1);
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) process.exit(1);
    process.stdout.write(url.href.replace(/\/+$/, ""));
  } catch { process.exit(1); }
' -- "$BASE_URL") || fail "XREAD_BASE_URL must be an https:// URL without credentials (HTTP only on loopback)"

if command -v curl >/dev/null 2>&1; then
	fetch() {
		code=$(curl -q -fsS --globoff --proto '=https,http' --connect-timeout 10 --max-time 60 \
			--max-filesize 4194304 --retry 2 -H 'Cache-Control: no-cache' -w '%{http_code}' -o "$2" -- "$1") || return 1
		[ "$code" = 200 ]
	}
elif command -v wget >/dev/null 2>&1; then
	fetch() { wget --no-config --max-redirect=0 --timeout=30 --tries=2 -q -O "$2" -- "$1"; }
else
	fail "curl or wget is required"
fi

if command -v sha256sum >/dev/null 2>&1; then
	sha256_of() { sha256sum "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then
	sha256_of() { shasum -a 256 "$1" | awk '{print $1}'; }
elif command -v openssl >/dev/null 2>&1; then
	sha256_of() { openssl dgst -sha256 "$1" | awk '{print $NF}'; }
else
	fail "sha256sum, shasum or openssl is required to verify the download"
fi

# --- Install directory --------------------------------------------------------
if [ -n "${XREAD_INSTALL_DIR:-}" ]; then
	INSTALL_DIR="$XREAD_INSTALL_DIR"
elif [ -n "${HOME:-}" ]; then
	INSTALL_DIR="$HOME/.local/bin"
else
	fail "HOME is not set; set XREAD_INSTALL_DIR to choose where xread goes"
fi
case "$INSTALL_DIR" in
/*) ;;
*) INSTALL_DIR="$(pwd)/$INSTALL_DIR" ;;
esac

DISPLAY_DIR=$INSTALL_DIR
PATH_DIR=$INSTALL_DIR
case "$INSTALL_DIR" in
"${HOME:-/}"/?*)
    DISPLAY_DIR="~${INSTALL_DIR#"$HOME"}"
    PATH_DIR="\$HOME${INSTALL_DIR#"$HOME"}"
    ;;
esac
[ ! -L "$INSTALL_DIR" ] || fail "Refusing a symlink install directory"

# --- Download and verify ------------------------------------------------------
TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/xread.XXXXXXXXXX") || fail "cannot create temporary directory"
STAGE=
cleanup() {
	rm -rf -- "$TMP_DIR"
	if [ -n "$STAGE" ]; then rm -rf -- "$STAGE"; fi
}
trap cleanup EXIT
trap 'exit 1' INT HUP TERM

say "Downloading xread from $BASE_URL ..."
fetch "$BASE_URL/cli/xread.mjs" "$TMP_DIR/xread.mjs" || fail "download failed: $BASE_URL/cli/xread.mjs"
fetch "$BASE_URL/cli/xread.mjs.sha256" "$TMP_DIR/xread.mjs.sha256" || fail "download failed: $BASE_URL/cli/xread.mjs.sha256"

EXPECTED=$(node -e '
  const fs = require("node:fs");
  const file = process.argv[1];
  if (fs.statSync(file).size > 256 || fs.statSync(process.argv[2]).size > 4194304) process.exit(1);
  const match = fs.readFileSync(file, "utf8").match(/^([a-f0-9]{64})(?:  xread\.mjs)?\r?\n?$/i);
  if (!match) process.exit(1);
  process.stdout.write(match[1].toLowerCase());
' -- "$TMP_DIR/xread.mjs.sha256" "$TMP_DIR/xread.mjs") || fail "the published checksum or file size is invalid; nothing was installed"
case "$EXPECTED" in
*[!0-9a-f]* | '') fail "the published checksum is malformed; nothing was installed" ;;
esac
[ "${#EXPECTED}" -eq 64 ] || fail "the published checksum is malformed; nothing was installed"
ACTUAL=$(sha256_of "$TMP_DIR/xread.mjs")
if [ "$ACTUAL" != "$EXPECTED" ]; then
	fail "SHA-256 mismatch (expected $EXPECTED, got $ACTUAL); nothing was installed"
fi
head -n 1 "$TMP_DIR/xread.mjs" | grep -q '^#!/usr/bin/env node' || fail "the download is not the xread CLI; nothing was installed"
say "Verified SHA-256 $ACTUAL"

VERSION=$(node "$TMP_DIR/xread.mjs" --version 2>/dev/null) || fail "the downloaded CLI does not run on Node.js $(node --version)"

if [ "${XREAD_DRY_RUN:-0}" = "1" ]; then
	say "Dry run: $VERSION would be installed to $DISPLAY_DIR/xread"
	exit 0
fi

# --- Install ------------------------------------------------------------------
mkdir -p "$INSTALL_DIR" 2>/dev/null || fail "cannot create $DISPLAY_DIR (set XREAD_INSTALL_DIR to a writable directory)"
[ -w "$INSTALL_DIR" ] || fail "$DISPLAY_DIR is not writable (set XREAD_INSTALL_DIR to a writable directory)"

# xread.mjs keeps its .mjs name so every Node.js version loads it as an ES module;
# `xread` is a relative link to it, and `xread update` replaces xread.mjs in place.
STAGE=$(mktemp -d "$INSTALL_DIR/.xread.XXXXXXXXXX") || fail "cannot stage install"
cp "$TMP_DIR/xread.mjs" "$STAGE/xread.mjs"
chmod 0755 "$STAGE/xread.mjs"
ln -s xread.mjs "$STAGE/xread"
# rename(2) replaces a link itself, even if it points at a directory.
node -e '
  const fs = require("node:fs");
  const [stage, dir] = process.argv.slice(1);
  for (const name of ["xread.mjs", "xread"]) {
    const dest = dir + "/" + name;
    const old = fs.lstatSync(dest, {throwIfNoEntry: false});
    if (old && !old.isFile() &&
        !(name === "xread" && old.isSymbolicLink() && fs.readlinkSync(dest) === "xread.mjs")) process.exit(1);
  }
  for (const name of ["xread.mjs", "xread"]) fs.renameSync(stage + "/" + name, dir + "/" + name);
' -- "$STAGE" "$INSTALL_DIR" || fail "cannot replace xread in the install directory"

INSTALLED=$("$INSTALL_DIR/xread" --version 2>/dev/null) || fail "installed, but $INSTALL_DIR/xread does not start"
say "Installed $INSTALLED to $DISPLAY_DIR/xread"

case ":${PATH:-}:" in
*":$INSTALL_DIR:"*) ;;
*)
	say ""
	say "$DISPLAY_DIR is not on your PATH. Add it with:"
	say "  export PATH=\"$PATH_DIR:\$PATH\""
	say "(put that line in ~/.zshrc, ~/.bashrc or ~/.profile to keep it)"
	;;
esac

say ""
say "Next steps:"
say "  xread thread <x.com post url>  # works right now, no key: 10 free requests per hour"
say "  xread auth                     # use the hidden prompt, get a key at $BASE_URL/app/keys"
say "  xread skill install            # let coding agents discover xread"
say "  xread search \"ai agents\""
