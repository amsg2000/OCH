#!/bin/sh
set -eu

desktop=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
cd "$desktop"

if ! command -v bun >/dev/null 2>&1; then
  PATH="$HOME/.cache/opencode-herdr-dev/node_modules/.bin:$HOME/.bun/bin:$PATH"
  export PATH
fi

command -v bun >/dev/null 2>&1 || { echo "OpenCode Herdr development requires Bun." >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "OpenCode Herdr development requires Node.js." >&2; exit 1; }
[ -f node_modules/electron/install.js ] || { echo "Install the workspace dependencies first." >&2; exit 1; }

profile="${OPENCODE_DESKTOP_TEST_ROOT:-$HOME/Library/Application Support/ai.opencode.desktop.herdr-rc}"
if [ -L "$profile/desktop/SingletonLock" ]; then
  lock=$(readlink "$profile/desktop/SingletonLock")
  running=$(ps -p "${lock##*-}" -o comm= 2>/dev/null || :)
  case "$running" in
    */Contents/MacOS/Electron|*/Contents/MacOS/"OpenCode Herdr RC")
      echo "Close the running OpenCode Herdr window before building the development version." >&2
      exit 1
      ;;
  esac
fi

export OPENCODE_CHANNEL=local
export OPENCODE_HERDR_DEVELOPMENT=1
export OPENCODE_DESKTOP_CLI_DEV="$desktop/../cli"
export OPENCODE_DESKTOP_REMOTE_DEBUGGING_PORT="${OPENCODE_DESKTOP_REMOTE_DEBUGGING_PORT:-off}"
export OPENCODE_VERSION="$(node -p 'require("./package.json").version')-herdr.dev.$(date +%s)"

# Install the upstream Electron runtime when needed. The dev build emits only unpackaged files into out/.
node node_modules/electron/install.js
electron=$(node -p 'require("electron")')
node node_modules/electron-vite/bin/electron-vite.js build
exec "$electron" "$desktop" "$@"
