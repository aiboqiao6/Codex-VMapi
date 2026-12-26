# New immutable image. No Chromium or copied account HOME in the final image.
ARG BASE_IMAGE
FROM ${BASE_IMAGE} AS account-runtime
USER root
RUN mkdir -p /opt/claude

FROM node:22-trixie-slim@sha256:68c76cfad89921b927eae28ba21407475e29d0ce450afcdbe70c1532db042b64
USER root
COPY --from=account-runtime /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY apt-cache/ /opt/browser-build-apt-cache/
COPY apt-lists/ /var/lib/apt/lists/
RUN printf '%s\n' 'Acquire::Retries "3";' 'Acquire::http::Timeout "25";' \
      'Acquire::https::Timeout "25";' 'Acquire::http::Pipeline-Depth "0";' \
      'Acquire::https::CaInfo "/etc/ssl/certs/ca-certificates.crt";' \
      > /etc/apt/apt.conf.d/99-browser-build-network \
    && sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get --error-on=any update \
    && find /opt/browser-build-apt-cache -maxdepth 1 -type f -name '*.deb' \
         -exec cp -t /var/cache/apt/archives/ {} + \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates python3 firefox-esr keepassxc-full xvfb x11vnc fluxbox dbus-x11 \
      procps util-linux locales-all tzdata fonts-liberation fonts-noto-core \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' keepassxc-full)" ge 2.7.7 \
    && groupadd -g 987 kincli && useradd -u 10099 -g 987 -m -d /home/kincli kincli \
    && mkdir -p /opt/browser/firefox /opt/browser-tools \
    && ln -s /usr/bin/firefox-esr /opt/browser/firefox/firefox \
    && rm -rf /var/lib/apt/lists/* /opt/browser-build-apt-cache
COPY --from=account-runtime /opt/official-codex/ /opt/official-codex/
COPY --from=account-runtime /opt/claude/ /opt/claude/
COPY claude-apt-cache/ /opt/claude-build-apt-cache/
COPY claude-apt-lists/ /var/lib/apt/lists/
# Optional original Claude runtime; never changes host binfmt registration.
RUN set -eu; if [ -x /opt/claude/kin-kernel ]; then \
      if [ "$(dpkg --print-architecture)" = arm64 ]; then \
        dpkg --add-architecture amd64; apt-get --error-on=any update; \
        find /opt/claude-build-apt-cache -maxdepth 1 -type f -name '*.deb' \
          -exec cp -t /var/cache/apt/archives/ {} +; \
        DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libc6:amd64 libstdc++6:amd64; \
      fi; \
      ln -s "/opt/claude/kin-worker-$(dpkg --print-architecture)" /usr/local/bin/kin-worker; \
    fi; rm -rf /opt/claude-build-apt-cache /var/lib/apt/lists/*
# WM_DELETE_WINDOW lets Firefox flush cookies, history, and site storage.
COPY claude-apt-lists/ /var/lib/apt/lists/
RUN apt-get --error-on=any update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends wmctrl \
    && rm -rf /var/lib/apt/lists/*
COPY extensions/ /opt/extensions/
COPY tools/ /opt/browser-tools/
RUN python3 /opt/browser-tools/fetch-firefox-extensions.py /opt/extensions
COPY transport/ /opt/codex-bridge/
COPY node_modules/ /opt/browser-tools/node_modules/
COPY firefox.json /usr/lib/firefox-esr/distribution/policies.json
COPY firefox.json /etc/firefox/policies/policies.json
COPY keepassxc-native.json /usr/lib/mozilla/native-messaging-hosts/org.keepassxc.keepassxc_browser.json
ARG CLAUDE_RUNTIME=""
LABEL vm2api.browser.family="firefox" vm2api.passkeys="keepassxc" vm2api.adblock="ublock-origin"
LABEL vm2api.claude.runtime="${CLAUDE_RUNTIME}"
ENV HOME=/home/kincli CODEX_HOME=/home/kincli/.codex LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 TZ=UTC
WORKDIR /home/kincli
USER 10099:987
CMD ["python3", "/opt/browser-tools/environment.py"]
