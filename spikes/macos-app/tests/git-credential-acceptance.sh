#!/usr/bin/env bash
# CYPACK-1682: `git credential fill` against the compiled binary's
# `__git-credential` subcommand, in a clean env with no Node on PATH.
# Synthetic tokens only. Usage: git-credential-acceptance.sh [path/to/cyrus]
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../../.." && pwd)"
CYRUS="${1:-$HERE/../build/runtime/cyrus}"
WORK="$(mktemp -d /tmp/cyrus-gitcred.XXXXXX)"; trap 'rm -rf "$WORK"' EXIT
FAKE_HOME="$WORK/home"; mkdir -p "$FAKE_HOME"
# A "personal" helper in the user's global config. Scoping must bypass it.
printf '[credential "https://github.com"]\n\thelper = "!f() { echo username=personal; echo password=PERSONAL_SECRET; }; f"\n' > "$FAKE_HOME/.gitconfig"
FUTURE="$(date -u -v+1H +%Y-%m-%dT%H:%M:%SZ)"

mkhome() { # name, tokens-json-or-empty, marker(0/1)
  local d="$WORK/$1"; mkdir -p "$d"
  [ -n "$2" ] && printf '%s' "$2" > "$d/github-tokens.json"
  [ "$3" = 1 ] && echo 1 > "$d/github-auth-managed"
  echo "$d"
}
MANAGED=$(mkhome managed "{\"version\":1,\"tokens\":[{\"token\":\"ghs_synthetic_acme\",\"organization\":\"acme\",\"expiresAt\":\"$FUTURE\"}]}" 1)
UNENROLLED=$(mkhome unenrolled "" 0)

scoped_env() { # cyrusHome -> KEY=VALUE lines from the real applyScopedGitCredentialEnv
  bun -e '
    const m = await import(process.argv[1]);
    const env = {};
    m.applyScopedGitCredentialEnv(process.argv[2], [process.argv[3]], env);
    for (const [k, v] of Object.entries(env)) console.log(`${k}=${v}`);
  ' "$ROOT/packages/config-updater/dist/managedGitHubAuth.js" "$1" "$CYRUS"
}

fill() { # cyrusHome, path
  local envs=(); while IFS= read -r l; do envs+=("$l"); done < <(scoped_env "$1")
  printf 'protocol=https\nhost=github.com\npath=%s\n\n' "$2" | \
    env -i HOME="$FAKE_HOME" PATH=/usr/bin:/bin GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 \
      "${envs[@]}" git credential fill 2>&1
  echo "[exit $?]"
}

echo "node on clean PATH: $(env -i PATH=/usr/bin:/bin sh -c 'command -v node || echo none')"
echo "git: $(git --version)"
echo; echo "== 1. managed, matching org (acme/repo.git)"; fill "$MANAGED" acme/repo.git
echo; echo "== 2. managed, no token for org (other/repo.git) -> quit, no personal fallback"; fill "$MANAGED" other/repo.git
echo; echo "== 3. never enrolled -> helper silent; scoped reset still blocks personal helper"; fill "$UNENROLLED" acme/repo.git
echo; echo "== 4. control: same clean env WITHOUT scoping uses the personal helper"
printf 'protocol=https\nhost=github.com\npath=acme/repo.git\n\n' | \
  env -i HOME="$FAKE_HOME" PATH=/usr/bin:/bin GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 git credential fill 2>&1; echo "[exit $?]"
echo; echo "== 5. ~/.gitconfig unchanged"; cat "$FAKE_HOME/.gitconfig"
