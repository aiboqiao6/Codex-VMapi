# Build on a separate Linux build host; the protected online VM is never a build host.
ARG ACCOUNT_BASE=ubuntu:24.04
FROM ubuntu:24.04 AS official-package
RUN apt-get update && apt-get install -y --no-install-recommends zstd && rm -rf /var/lib/apt/lists/*
COPY .runtime/official-codex/codex-package.tar.zst /tmp/codex-package.tar.zst
RUN echo '83d68fdeb6022722b66f50459363aa43f55ce0fb70778aa1cfeaa70e46ce97fe  /tmp/codex-package.tar.zst' | sha256sum -c - \
    && mkdir -p /opt/official-codex \
    && tar --zstd -xf /tmp/codex-package.tar.zst -C /opt/official-codex \
    && echo '50b06603bdcdac39b714f5c3e68583c002b8ad8779ebfdaaf4932ff016b379c0  /opt/official-codex/bin/codex' | sha256sum -c -

FROM node:22-bookworm-slim AS node-runtime
FROM ${ACCOUNT_BASE} AS account
ARG ACCOUNT_OS=ubuntu-24.04
USER root
RUN if command -v apt-get >/dev/null; then \
      apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates curl git tzdata locales python3 bash procps libstdc++6 \
      && localedef -i en_US -f UTF-8 en_US.UTF-8 \
      && localedef -i zh_CN -f UTF-8 zh_CN.UTF-8 \
      && localedef -i ja_JP -f UTF-8 ja_JP.UTF-8 && rm -rf /var/lib/apt/lists/*; \
    elif command -v dnf >/dev/null; then \
      dnf install -y --allowerasing ca-certificates curl git tzdata glibc-langpack-en glibc-langpack-zh glibc-langpack-ja python3 bash procps-ng libstdc++ openssl-libs && dnf clean all; \
    else echo 'Unsupported account base OS' >&2; exit 1; fi \
    && (getent group 987 >/dev/null || groupadd -g 987 kincli) \
    && (getent passwd 999 >/dev/null || useradd -u 999 -g 987 -d /home/kincli -m -s /bin/bash kincli) \
    && mkdir -p /home/kincli/.codex /home/kincli/workspace /run/kin /opt/codex-bridge \
    && cp --remove-destination /usr/share/zoneinfo/America/Los_Angeles /etc/localtime \
    && printf 'America/Los_Angeles\n' > /etc/timezone \
    && chown -R 999:987 /home/kincli \
    && printf '%s\n' "$ACCOUNT_OS" > /etc/kin-os
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=official-package /opt/official-codex /opt/official-codex
COPY src/lib/transport/codex-app-server-*.mjs src/lib/transport/codex-native-server.mjs /opt/codex-bridge/
ENV HOME=/home/kincli CODEX_HOME=/home/kincli/.codex LANG=en_US.UTF-8 TZ=America/Los_Angeles
WORKDIR /home/kincli
USER 999:987
# One bridge process owns exactly one official Codex client. No Docker binaries/socket here.
CMD ["node", "/opt/codex-bridge/codex-native-server.mjs", "/run/kin/codex-kernel.json"]
