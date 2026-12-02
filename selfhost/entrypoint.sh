#!/usr/bin/env bash
set -e

# Identidade git dos commits feitos pelo Cyrus
[ -n "$GIT_USER_NAME" ]  && git config --global user.name  "$GIT_USER_NAME"
[ -n "$GIT_USER_EMAIL" ] && git config --global user.email "$GIT_USER_EMAIL"

# GH_TOKEN no ambiente já autentica o gh; isto faz o git usar o mesmo token no push/clone
if [ -n "$GH_TOKEN" ]; then
  gh auth setup-git >/dev/null 2>&1 || true
fi

exec "$@"
