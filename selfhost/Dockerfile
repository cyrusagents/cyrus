FROM node:22-bookworm

ARG CYRUS_VERSION=0.2.86

# git/gh: worktrees e PRs; ripgrep/jq: usados pelo Claude Code nas sessões
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl gnupg ripgrep jq \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g cyrus-ai@${CYRUS_VERSION} @anthropic-ai/claude-code \
 && npm cache clean --force

# Claude Code recusa modo sem permissões como root -> roda como usuário "node"
USER node
WORKDIR /home/node
RUN mkdir -p /home/node/.cyrus

COPY --chown=node:node entrypoint.sh /usr/local/bin/entrypoint.sh

EXPOSE 3456
ENTRYPOINT ["bash", "/usr/local/bin/entrypoint.sh"]
CMD ["cyrus"]
