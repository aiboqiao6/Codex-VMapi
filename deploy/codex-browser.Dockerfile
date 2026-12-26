# Build only on an isolated Linux ARM64 builder. Context: scripts/stage-browser-build.py output.
# Disposable no-account experiment, never used as an account image.
FROM ubuntu:24.04 AS browser-base
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates python3 zstd locales tzdata procps util-linux xvfb x11vnc fluxbox novnc websockify \
    libasound2t64 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libgbm1 libgtk-3-0t64 \
    libnss3 libnspr4 libx11-xcb1 libxcomposite1 libxdamage1 libxrandr2 libxkbcommon0 \
    fonts-liberation dbus-x11 \
    && localedef -i en_US -f UTF-8 en_US.UTF-8 \
    && localedef -i zh_CN -f UTF-8 zh_CN.UTF-8 \
    && groupadd -g 987 kincli && useradd -u 10099 -g 987 -m -d /home/kincli kincli \
    && mkdir -p /opt/official-codex /opt/browser/standard /opt/browser/fingerprint /opt/extensions
COPY codex-package.tar.zst /tmp/codex-package.tar.zst
RUN echo "83d68fdeb6022722b66f50459363aa43f55ce0fb70778aa1cfeaa70e46ce97fe  /tmp/codex-package.tar.zst" | sha256sum -c - \
    && tar --zstd -xf /tmp/codex-package.tar.zst -C /opt/official-codex
COPY fingerprint-arm64.tar.xz /tmp/
RUN apt-get install -y --no-install-recommends xz-utils
RUN echo "9b7260125d808d132ccb60ba5f81393c62c8df17d84aa7d13c6f5e5a1b75cd90  /tmp/fingerprint-arm64.tar.xz" | sha256sum -c - \
    && tar -xJf /tmp/fingerprint-arm64.tar.xz --strip-components=1 -C /opt/browser/fingerprint

FROM node:22-bookworm-slim AS node-runtime
FROM browser-base
USER root
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY standard-arm64.tar.xz /tmp/standard-arm64.tar.xz
RUN echo "f759d37ae119dd984ecc9398c4445ef8766476602e78c95628fe5cdc91b5a26e  /tmp/standard-arm64.tar.xz" | sha256sum -c - \
    && tar -xJf /tmp/standard-arm64.tar.xz --strip-components=1 -C /opt/browser/standard
COPY extensions/ /opt/extensions/
COPY transport/ /opt/codex-bridge/
COPY tools/ /opt/browser-tools/
COPY node_modules/ /opt/browser-tools/node_modules/
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends locales-all \
    && rm -rf /var/lib/apt/lists/*
COPY policies/network.json /etc/chromium/policies/managed/network.json
COPY policies/network.json /etc/opt/chrome/policies/managed/network.json
ENV HOME=/home/kincli CODEX_HOME=/home/kincli/.codex LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 TZ=UTC
WORKDIR /home/kincli
USER 10099:987
CMD ["python3", "/opt/browser-tools/environment.py"]
