#!/usr/bin/env bash
# Installs Doriterm (the doriface-host service with herdr-core) when the machine has none, the dori-mode skill and the
# `dori` CLI.
# Usage: curl -fsSL https://raw.githubusercontent.com/sisyphuslabs/dori-superagent/main/install.sh | bash
# Needs: git, Bun 1.5.0+, curl. Optional env: DORI_SRC (clone dir), SKILLS_DIR (where your agent loads skills),
# DORI_NO_PULL=1 (or true, yes: install an existing checkout as it is, without pulling),
# DORI_NO_DORITERM=1 (or true, yes: skip Doriterm), DORITERM_INSTALL_URL (Doriterm's installer, default get.doriterm.com).
set -euo pipefail

repo="https://github.com/sisyphuslabs/dori-superagent.git"
src="${DORI_SRC:-$HOME/.dori/src}"
skills="${SKILLS_DIR:-$HOME/.agents/skills}"

# Bun's installer adds its folder to a file only interactive shells read, so ssh, systemd, cron and this pipe miss it.
path_before="$PATH"
bun_bin="${BUN_INSTALL:-$HOME/.bun}/bin"
command -v bun >/dev/null || PATH="$bun_bin:$PATH"
command -v bun >/dev/null || {
  echo "bun is required. Install it, then run this again: curl -fsSL https://bun.sh/install | bash" >&2
  exit 1
}
command -v git >/dev/null || { echo "git is required" >&2; exit 1; }

# Dori's lanes run in Doriterm terminals. A machine that already has a Doriterm host keeps it, however it got there
# (the installer, a checkout's setup, or the desktop app's own host): a second host would fight it for the port and
# would join nothing. Its marks: the binary, a service file, or a state dir holding its keys.
doriterm_present() {
  local state="${XDG_STATE_HOME:-$HOME/.local/state}" units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user" mark
  command -v doriface-host >/dev/null && return 0
  for mark in "$HOME/.local/bin/doriface-host" "$state"/doriface-host* "$units"/doriface-host*.service \
    "$HOME/Library/LaunchAgents"/*doriface-host*.plist; do
    [ -e "$mark" ] && return 0
  done
  return 1
}
doriterm="installed"
if [[ "${DORI_NO_DORITERM:-}" =~ ^(1|true|yes)$ ]]; then
  echo "DORI_NO_DORITERM=$DORI_NO_DORITERM: skipping Doriterm" >&2
  doriterm="skipped"
elif doriterm_present; then
  echo "Doriterm is already on this machine; leaving it as it is"
  doriterm="already there"
else
  command -v curl >/dev/null || { echo "curl is required to install Doriterm (or set DORI_NO_DORITERM=1)" >&2; exit 1; }
  echo "Installing Doriterm (its host and herdr-core)"
  if ! curl -fsSL "${DORITERM_INSTALL_URL:-https://get.doriterm.com}" | sh -s -- --no-pair; then
    echo "Doriterm's installer failed; its message above says why. To install Dori without it: DORI_NO_DORITERM=1" >&2
    exit 1
  fi
fi

if [ ! -d "$src/.git" ]; then
  git clone --quiet --depth 1 "$repo" "$src"
elif [[ "${DORI_NO_PULL:-}" =~ ^(1|true|yes)$ ]]; then
  echo "DORI_NO_PULL=$DORI_NO_PULL: installing $src as it is, without pulling" >&2
elif ! git -C "$src" fetch --quiet; then
  echo "Could not fetch updates for $src; git's message above says why." >&2
  exit 1
elif ! git -C "$src" merge --ff-only --quiet '@{u}'; then
  # Only local work (edits, or commits upstream lacks) is ours to explain; anything else is git's message above.
  if git -C "$src" rev-parse --verify --quiet '@{u}' >/dev/null &&
    [ -n "$(git -C "$src" status --porcelain)$(git -C "$src" rev-list '@{u}..HEAD')" ]; then
    echo "Could not update $src. Local work in that checkout:" >&2
    git -C "$src" status --short --branch >&2
    git -C "$src" log --oneline '@{u}..HEAD' >&2
    echo "To keep it and install the checkout as it is, run install.sh again with DORI_NO_PULL=1." >&2
    echo "To drop it and update: git -C \"$src\" reset --hard '@{u}', then run install.sh again." >&2
  else
    echo "Could not update $src; git's message above says why." >&2
  fi
  exit 1
fi

mkdir -p "$skills"
if [ -e "$skills/dori-mode" ] && [ ! -L "$skills/dori-mode" ]; then
  echo "$skills/dori-mode exists and is not a link; leaving it alone" >&2
else
  ln -sfn "$src/skills/dori-mode" "$skills/dori-mode"
fi

(cd "$src/skills/dori-mode/scripts" && bun install --silent && bun link --silent)

# The same shells miss the dori that Bun linked, and dori itself needs bun, hc and omo on PATH: this small file finds all.
# The dori in Bun's folder does not count as found: the shell that runs this may be the only one that sees it.
local_dori="$HOME/.local/bin/dori"
found="$(PATH="$path_before"; command -v dori || :)"
if [ -x "$bun_bin/dori" ] && [[ -z "$found" || "$found" == "$bun_bin/dori" || "$found" == "$local_dori" ]]; then
  if [ ! -e "$local_dori" ] && [ ! -L "$local_dori" ] || grep -qs "^# written by dori's install.sh" "$local_dori"; then
    mkdir -p "${local_dori%/*}"
    printf '#!/bin/sh\n%s\nPATH="$PATH:%s:%s:%s" exec "%s" "$@"\n' "# written by dori's install.sh" \
      "${local_dori%/*}" "$(dirname "$(command -v bun)")" "$bun_bin" "$bun_bin/dori" >"$local_dori"
    chmod +x "$local_dori"
    case ":$path_before:" in *":${local_dori%/*}:"*) ;; *)
      echo "If a new shell does not find dori, add this to your shell profile: export PATH=\"\$HOME/.local/bin:\$PATH\""
      echo "ssh commands, systemd and cron read no profile: call $local_dori there" ;;
    esac
  else
    echo "$local_dori is not from this installer; leaving it alone. Dori's own command is $bun_bin/dori" >&2
  fi
fi

mkdir -p "$HOME/.dori"
[ -f "$HOME/.dori/config.json" ] || cp "$src/skills/dori-mode/references/config.example.json" "$HOME/.dori/config.json"

missing() { ! (PATH="$PATH:$HOME/.local/bin:$bun_bin" && command -v "$1" >/dev/null); }
if missing omo; then
  echo "omo is missing, and every session Dori opens runs it: curl -fsSL https://get.omo.dev/install.sh | bash" >&2
fi
if missing gh; then
  echo "gh is missing, and dori review, merge and verify-pr call it: https://cli.github.com" >&2
fi

echo "Installed. Skill: $skills/dori-mode  CLI: dori  Config: ~/.dori/config.json  Doriterm: $doriterm"
echo "Next: edit ~/.dori/config.json, then tell your agent: Dori mode"
