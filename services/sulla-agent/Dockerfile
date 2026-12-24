FROM node:22-bookworm-slim

ARG CLAUDE_CODE_VERSION=2.1.347
ARG CODEX_VERSION=0.177.4

LABEL com.sulla.agent.transport-version="2"
# This image's sulla CLI honours a per-session SULLA_AGENT_SESSION_DIR under
# /run/secrets/sulla-ws/, so agents can share one workspace container.
LABEL com.sulla.agent.shared-workspace="1"

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      attr bash build-essential ca-certificates curl git jq libseccomp2 openssh-client python3 python3-pip tini util-linux \
 && npm install --global "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
 && rm -rf /var/lib/apt/lists/* /root/.npm

RUN useradd --create-home --uid 10001 --shell /bin/bash sulla \
 && install -d -o sulla -g sulla /workspace /home/sulla/.codex /home/sulla/.claude /usr/local/libexec \
      /run/secrets/sulla-agent /run/sulla-bootstrap /run/sulla-control /run/sulla-control/inbox \
 && chmod 0700 /run/secrets/sulla-agent /run/sulla-bootstrap /run/sulla-control /run/sulla-control/inbox

# Legacy Files consumers continue using this path while the mount itself is
# propagated through the stable parent bind at /mnt/sulla.
RUN install -d -m 0755 /mnt/sulla && ln -s /mnt/sulla/files /mnt/sulla-files

COPY --chmod=0755 resources/darwin/bin/sulla /usr/local/libexec/sulla-remote
COPY --chmod=0755 services/sulla-agent/secret-env.sh /usr/local/libexec/sulla-secret-env.sh
COPY --chmod=0755 services/sulla-agent/yarn-cache-wrapper.sh /usr/local/libexec/sulla-yarn-cache-wrapper.sh
COPY --chmod=0755 services/sulla-agent/sulla-wrapper.sh /usr/local/bin/sulla
COPY --chmod=0755 services/sulla-agent/entrypoint.sh /usr/local/bin/sulla-agent-entrypoint
COPY --chown=sulla:sulla services/sulla-agent/supervisor.mjs /usr/local/libexec/sulla-agent-supervisor.mjs
COPY --chown=sulla:sulla services/sulla-agent/codex-home-policy.mjs /usr/local/libexec/codex-home-policy.mjs

ENV HOME=/home/sulla \
    CODEX_HOME=/home/sulla/.codex \
    SULLA_HOST=host.docker.internal

RUN ln -s "$(readlink -f /usr/local/bin/corepack)" /usr/local/libexec/sulla-corepack \
 && ln -sf /usr/local/libexec/sulla-yarn-cache-wrapper.sh /usr/local/bin/yarn \
 && ln -sf /usr/local/libexec/sulla-yarn-cache-wrapper.sh /usr/local/bin/yarnpkg \
 && ln -sf /usr/local/libexec/sulla-yarn-cache-wrapper.sh /usr/local/bin/corepack
WORKDIR /workspace
USER sulla

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/sulla-agent-entrypoint"]
