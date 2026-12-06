#!/usr/bin/env bash
# Installs Doriterm (the doriface-host service with herdr-core) when the machine has none, the dori-mode skill and the
# `dori` CLI.
# Usage: curl -fsSL https://raw.githubusercontent.com/sisyphuslabs/dori-superagent/main/install.sh | bash
# Needs: git, bun 1.3+, curl. Optional env: DORI_SRC (clone dir), SKILLS_DIR (where your agent loads skills),
# DORI_NO_PULL=1 (or true, yes: install an existing checkout as it is, without pulling),
# DORI_NO_DORITERM=1 (or true, yes: skip Doriterm), DORITERM_INSTALL_URL (Doriterm's installer, default get.doriterm.com).
set -euo pipefail

repo="https://github.com/sisyphuslabs/dori-superagent.git"
src="${DORI_SRC:-$HOME/.dori/src}"
skills="${SKILLS_DIR:-$HOME/.agents/skills}"

command -v bun >/dev/null || { echo "bun is required: https://bun.sh" >&2; exit 1; }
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

mkdir -p "$HOME/.dori"
[ -f "$HOME/.dori/config.json" ] || cp "$src/skills/dori-mode/references/config.example.json" "$HOME/.dori/config.json"

# The pre-push guard travels with the code, not just this checkout: .git/hooks is outside version control, so a
# re-clone, or another clone on another machine, would start with no guard at all. ops/hooks/install-hooks copies it
# into $src always, and into the liveRepo the lanes push from (config.json) when that checkout is on this machine: lanes
# work in its worktrees, whose pushes run that checkout's .git/hooks. The installer leaves a foreign hook alone and says
# so; that is reported here without failing an install that otherwise worked.
live=""
live_problem=""
# The store root is $DORI_HOME when set (src/store.ts), else ~/.dori.
config="${DORI_HOME:-$HOME/.dori}/config.json"
if [ -f "$config" ]; then
  live=$(KEY="$config" bun -e 'try { const c = JSON.parse(await Bun.file(process.env.KEY).text()); if (typeof c.liveRepo === "string") console.log(c.liveRepo) } catch {}' 2>/dev/null || true)
  # The harness reads liveRepo the same way (src/live-repo.ts): a leading "~/" is $HOME. A relative path is refused
  # rather than guessed: the harness resolves it against its own cwd, which this script cannot know.
  case "$live" in
    "~/") live="$HOME/" ;;
    "~/"*) live="$HOME/${live#\~/}" ;;
    ""|/*) ;;
    *) live_problem="liveRepo $live is a relative path, and this script will not guess the directory it is relative to (the harness resolves it against its own cwd). Write it absolute (or ~/...)" ;;
  esac
fi
if [ -n "$live_problem" ]; then
  echo "Pre-push guard: NOT installed in liveRepo. $live_problem; install.sh left it unguarded: its worktrees push from its .git/hooks. Fix $config and run install.sh again." >&2
  live=""
fi
if [ ! -x "$src/ops/hooks/install-hooks" ]; then
  # A fresh clone always ships ops/hooks. One that does not came from before the guard existed (a fork, a maintenance
  # branch, or DORI_NO_PULL=1 over an older checkout), which is a state to explain rather than the corruption the
  # generic message would suggest.
  echo "The pre-push guard was not installed: $src/ops/hooks/install-hooks is missing or not executable." >&2
  echo " This checkout does not ship ops/hooks, so it is older than the guard. Pull it and run install.sh again." >&2
  exit 1
fi
# Each root is installed on its own, for the same reason: a foreign hook in one checkout must not keep the others
# unguarded. A root that fails (a foreign pre-push hook in the way) is named as it fails, the roots that were written
# are said to have been written, and the summary at the end never claims a failed root. A failure here does not fail an
# install that otherwise worked: the operator removes or renames that hook and runs the installer again.
not_installed=""
guarded=""
# An array, expanded word by word only when set: an unquoted $live would let the shell split a liveRepo with a space
# ("My Projects") into two roots, and glob a liveRepo holding * against whatever happens to be in the installer's cwd.
# Both would install into the wrong checkout, or report the right one as not a git checkout.
roots=("$src")
[ -n "$live" ] && roots+=("$live")
for root in "${roots[@]}"; do
  [ "$root" = "$src" ] || [ -e "$root/.git" ] || continue
  if hooks_err=$(bash "$src/ops/hooks/install-hooks" "$root" 2>&1 >/dev/null); then
    guarded="$guarded $root"
    continue
  fi
  not_installed="$not_installed $root"
  echo "The pre-push guard was not installed in $root: $hooks_err" >&2
done
if [ -n "$not_installed" ]; then
  echo " A pre-push hook this project did not write is left alone rather than replaced. Remove or rename it and run:" >&2
  echo " bash '$src/ops/hooks/install-hooks'$not_installed" >&2
fi
if [ -n "$live" ] && [ ! -e "$live/.git" ]; then
  echo "Pre-push guard: liveRepo $live is not a git checkout, so it has no guard to install.$([ -n "$guarded" ] && echo " Installed in:$guarded")" >&2
elif [ -n "$not_installed" ]; then
  echo "Pre-push guard: NOT installed in:$not_installed (see above).$([ -n "$guarded" ] && echo " Installed in:$guarded")" >&2
elif [ -n "$live" ]; then
  echo "Pre-push guard: installed in $src and in liveRepo $live."
else
  echo "Pre-push guard: installed in $src. Once config.json names liveRepo, run install.sh again (or bash '$src/ops/hooks/install-hooks' '<liveRepo>') so the lanes' pushes are covered too."
fi

echo "Installed. Skill: $skills/dori-mode  CLI: dori  Config: ~/.dori/config.json  Doriterm: $doriterm"
echo "Next: edit ~/.dori/config.json, then tell your agent: Dori mode"
