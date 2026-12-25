#!/usr/bin/env bash
# Run Volt's tests without this machine's sign-in, keys or settings, so that none reaches a paid provider:
#
#   ./test.sh [npm arguments]    (default: test, the full suite)
#
# They get an empty home folder and only the variables named below. The real home folder is not touched, so this can
# run beside an open Volt, its daemon and other runs of itself.
set -e

TEST_HOME="$(cd "$(mktemp -d "${TMPDIR:-/tmp}/vt.XXXXXX")" && pwd -P)"
trap 'rm -rf "$TEST_HOME" 2>/dev/null || true' EXIT

# rustc may be rustup's, which finds the compiler through the home folder.
export RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"

# On Windows the npm that comes with Node hands over to one installed over it, which it finds through the home folder and
# npm's own variables. Put that one first while they are there.
if command -v cygpath >/dev/null; then
    PATH="$(cygpath -u "$(command npm prefix -g)"):$PATH"
fi

# A variable that is not named here is not passed on: a new provider's key needs no entry.
shopt -s nocasematch # Windows spells them in mixed case.
for name in $(compgen -e); do
    case "$name" in
        PATH | PWD | SHELL | USER | LOGNAME | TMPDIR | TEMP | TMP | TZ | LANG | LC_*) ;;
        TERM | COLORTERM | NO_COLOR | FORCE_COLOR) ;;
        CI | GITHUB_ACTIONS | GITHUB_REPOSITORY | GITHUB_SHA | GITHUB_STEP_SUMMARY | GITHUB_WORKSPACE) ;;
        RUSTUP_HOME | RUSTUP_TOOLCHAIN) ;;
        # What the tests and their runner are set with.
        NODE_OPTIONS | VITEST_* | VOLT_TEST_* | VOLT_LSP_REAL_*) ;;
        # Windows itself, and Git Bash.
        ALLUSERSPROFILE | COMMONPROGRAMFILES | COMMONPROGRAMW6432 | COMPUTERNAME | COMSPEC | MSYS | MSYSTEM | \
            NUMBER_OF_PROCESSORS | OS | PATHEXT | PROCESSOR_* | PROGRAMDATA | PROGRAMFILES | PROGRAMW6432 | PUBLIC | \
            SYSTEMDRIVE | SYSTEMROOT | USERDOMAIN | USERNAME | WINDIR) ;;
        *) unset -v "$name" ;;
    esac
done
shopt -u nocasematch

export HOME="$TEST_HOME"
if command -v cygpath >/dev/null; then
    # Programs on Windows look for their settings here instead.
    mkdir -p "$TEST_HOME/AppData/Roaming" "$TEST_HOME/AppData/Local"
    USERPROFILE="$(cygpath -w "$TEST_HOME")"
    export USERPROFILE APPDATA="$USERPROFILE\\AppData\\Roaming" LOCALAPPDATA="$USERPROFILE\\AppData\\Local"
fi

# Git on Windows opens a window to ask for a sign-in, and waits for it.
export GCM_INTERACTIVE=Never

# Skip local LLM tests (ollama, lmstudio)
export VOLT_NO_LOCAL_LLM=1

# Require native Iroh integration suites on supported host platforms.
IROH_PLATFORM=$(node -p '`${process.platform}-${process.arch}`')
case "$IROH_PLATFORM" in
    darwin-arm64|linux-arm64|linux-x64|win32-arm64|win32-x64)
        export VOLT_TEST_REQUIRE_NATIVE_IROH=1
        ;;
esac

echo "Running tests without this machine's sign-in and keys..."
# Default to the full suite; CI can pass npm arguments to select suites or shards.
if [[ $# -eq 0 ]]; then
    set -- test
fi
npm "$@"
