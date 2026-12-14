#!/usr/bin/env sh
# Agent Hub installer for Linux / macOS.
#
# Hub (first machine, prints the access key):
#   curl -fsSL https://raw.githubusercontent.com/FckingGreat/cursor-agent-hub/main/install.sh | bash -s -- --init
# Agent (any other machine, link from the panel: Agents -> Connect agent):
#   curl -fsSL https://raw.githubusercontent.com/FckingGreat/cursor-agent-hub/main/install.sh | bash -s -- --join 'ahl1....'
#
# Options: --init | --join LINK, --name NAME, --repo owner/name, --ref main, --dir PATH, --no-setup
set -eu

REPO="${AGENT_HUB_REPO:-FckingGreat/cursor-agent-hub}"
REF="${AGENT_HUB_REF:-main}"
DIR="${AGENT_HUB_DIR:-$HOME/.cursor/skills/agent-hub}"
JOIN="${AGENT_HUB_JOIN:-}"
NAME=""
INIT=0
NOSETUP=0

while [ $# -gt 0 ]; do
  case "$1" in
    --join) JOIN="$2"; shift 2 ;;
    --init) INIT=1; shift ;;
    --name) NAME="$2"; shift 2 ;;
    --repo) REPO="$2"; shift 2 ;;
    --ref) REF="$2"; shift 2 ;;
    --dir) DIR="$2"; shift 2 ;;
    --no-setup) NOSETUP=1; shift ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { printf '  %s\n' "$*"; }
ok() { printf '  \033[32m[ok]\033[0m %s\n' "$*"; }
fail() { printf '  \033[31m[x]\033[0m %s\n' "$*" >&2; exit 1; }
# Read from the terminal even when the script itself arrives on stdin (curl | sh).
ask() { printf '  %s' "$1" > /dev/tty; IFS= read -r REPLY < /dev/tty; }

printf '\n  Agent Hub - install\n\n'

[ "$INIT" -eq 1 ] && [ -n "$JOIN" ] && fail "Use either --init (hub) or --join (agent), not both."
echo "$REPO" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' || fail "Invalid repository: $REPO"
echo "$REF" | grep -Eq '^[A-Za-z0-9_./-]+$' || fail "Invalid ref: $REF"
if [ -n "$JOIN" ]; then
  echo "$JOIN" | grep -Eq '^ahl1\.[A-Za-z0-9_-]+$' || fail "This does not look like an Agent Hub link (it starts with ahl1.)."
fi

# --- Node.js ---------------------------------------------------------------
command -v node >/dev/null 2>&1 || fail "Node.js 20+ is required (https://nodejs.org or your package manager)."
MAJOR="$(node -p "process.versions.node.split('.')[0]")"
[ "$MAJOR" -ge 20 ] || fail "Node.js 20+ is required, found $(node -v)."
command -v npm >/dev/null 2>&1 || fail "npm is required."
command -v curl >/dev/null 2>&1 || fail "curl is required."
ok "Node.js $(node -v)"

# --- Download --------------------------------------------------------------
SRC="${AGENT_HUB_SRC_URL:-https://codeload.github.com/$REPO/tar.gz/$REF}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM
curl -fsSL -A agent-hub-installer -o "$TMP/src.tgz" "$SRC" || fail "Cannot download $REPO@$REF ($SRC)."
ok "Downloaded $REPO@$REF"

mkdir -p "$TMP/x"
tar -xzf "$TMP/src.tgz" -C "$TMP/x" || fail "Failed to extract the archive."
TOP="$(find "$TMP/x" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
[ -f "$TOP/bin/agent-hub.js" ] || fail "bin/agent-hub.js not found in the archive. Is this the Agent Hub repository?"
mkdir -p "$DIR"
cp -R "$TOP"/. "$DIR"/
ok "Files: $DIR"

# --- Dependencies (runtime only, no install scripts) ------------------------
(cd "$DIR" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error) || fail "npm ci failed."
ok "Dependencies installed"

# --- CLI shim on PATH ------------------------------------------------------
BIN="$HOME/.local/bin"
mkdir -p "$BIN"
NODE="$(command -v node)"
printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$NODE" "$DIR/bin/agent-hub.js" > "$BIN/agent-hub"
chmod 755 "$BIN/agent-hub"
case ":$PATH:" in *":$BIN:"*) ;; *) say "Add to PATH: export PATH=\"\$HOME/.local/bin:\$PATH\"" ;; esac
ok "agent-hub command: $BIN/agent-hub"

# --- Setup -----------------------------------------------------------------
AGENT_HOME="${AGENT_HUB_HOME:-$HOME/.agent-hub}"
CLI="$DIR/bin/agent-hub.js"
export AGENT_HUB_REPO="$REPO"
CONFIGURED=0
[ -f "$AGENT_HOME/config.json" ] && CONFIGURED=1
run() { "$NODE" "$CLI" "$@" || fail "agent-hub $1 failed"; }

if [ "$NOSETUP" -eq 1 ]; then
  say "Setup skipped. Hub: agent-hub init   Agent: agent-hub join <link>"
elif [ -n "$JOIN" ]; then
  set -- join "$JOIN" --yes
  [ -n "$NAME" ] && set -- "$@" --name "$NAME"
  [ "$CONFIGURED" -eq 1 ] && set -- "$@" --force
  run "$@"
elif [ "$INIT" -eq 1 ]; then
  [ "$CONFIGURED" -eq 1 ] && fail "This machine is already set up. Re-create the hub: agent-hub init --force (all agents will need new links)."
  set -- init --yes
  [ -n "$NAME" ] && set -- "$@" --name "$NAME"
  run "$@"
elif [ "$CONFIGURED" -eq 1 ]; then
  run set repo "$REPO"
  "$NODE" "$CLI" restart || say "Autostart is not installed. Run: agent-hub service install"
  ok "Updated and restarted"
else
  printf '\n'
  say "1) Connect this machine to an existing hub (link from the panel)"
  say "2) Make this machine the hub (first machine)"
  say "3) Set up later"
  ask "Choice [1]: "
  case "$REPLY" in
    2) "$NODE" "$CLI" init < /dev/tty ;;
    3) ;;
    *) ask "Link (ahl1...): "; "$NODE" "$CLI" join "$REPLY" < /dev/tty ;;
  esac
fi

printf '\n  Done. Commands: agent-hub status | agent-hub url | agent-hub help\n\n'
