# What every run needs: Claude Code, crew, git and a browser. A repo's own Dockerfile starts
# `FROM factory-base` and adds its SDKs.
FROM node:22-bookworm-slim

ARG CLAUDE_CODE_VERSION=2.1.356
ARG PLAYWRIGHT_MCP_VERSION=0.0.88
ARG CREW_REF=v13.18.0

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates chromium curl git jq openssl patch procps ripgrep \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g \
    @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
    @playwright/mcp@${PLAYWRIGHT_MCP_VERSION} \
  && npm cache clean --force

RUN git clone --quiet --depth 1 --branch ${CREW_REF} https://github.com/johantor/crew /opt/crew

COPY egress-proxy.mjs mcp.json check-pages.sh /opt/factory/

# Not root: Claude Code and Chromium both restrict what root may do.
RUN useradd --create-home --shell /bin/bash agent && install -d -o agent -g agent /work
ENV DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
USER agent
WORKDIR /work
