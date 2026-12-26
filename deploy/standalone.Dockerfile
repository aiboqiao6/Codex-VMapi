# One immutable runtime image, with separate writable mounts for each account.
FROM node:22-trixie-slim
# Keep signed APT indexes and packages across retries without embedding the cache.
RUN --mount=type=cache,id=vmapi-lists,target=/var/lib/apt/lists,sharing=locked \
    --mount=type=cache,id=vmapi-archives,target=/var/cache/apt,sharing=locked \
    set -eu; export DEBIAN_FRONTEND=noninteractive; \
    if [ -f /etc/apt/apt.conf.d/docker-clean ]; then mv /etc/apt/apt.conf.d/docker-clean /tmp/docker-clean; fi; \
    apt-get -o Acquire::Retries=3 update; \
    apt-get install -y --no-install-recommends ca-certificates curl python3 git \
      firefox-esr keepassxc-full xvfb x11vnc fluxbox dbus-x11 procps util-linux \
      locales-all tzdata fonts-liberation fonts-noto-core wmctrl; \
    mkdir -p /etc/apt/keyrings; \
    curl -fsSL --retry 3 https://dl.google.com/linux/linux_signing_key.pub -o /etc/apt/keyrings/google.asc; \
    echo 'deb [signed-by=/etc/apt/keyrings/google.asc] https://dl.google.com/linux/chrome/deb/ stable main' > /etc/apt/sources.list.d/google-chrome.list; \
    apt-get -o Acquire::Retries=3 --error-on=any update; \
    apt-get install -y --no-install-recommends google-chrome-stable; \
    if [ -f /tmp/docker-clean ]; then mv /tmp/docker-clean /etc/apt/apt.conf.d/docker-clean; fi; \
    dpkg --compare-versions "$(dpkg-query -W -f='${Version}' keepassxc-full)" ge 2.7.7; \
    test -x /usr/bin/keepassxc-proxy; \
    groupadd -g 987 kincli; useradd -m -u 10099 -g 987 -d /home/kincli kincli; \
    mkdir -p /opt/browser/firefox /opt/browser/chrome /etc/firefox/policies \
      /usr/lib/firefox-esr/distribution /run/kin /home/kincli/.codex; \
    ln -s /usr/bin/firefox-esr /opt/browser/firefox/firefox; \
    ln -s /opt/google/chrome/chrome /opt/browser/chrome/chrome
COPY bin/official-codex/*/package/ /opt/official-codex/
COPY src/lib/transport/codex-app-server-*.mjs src/lib/transport/codex-native-server.mjs /opt/codex-bridge/
COPY node_modules/ /opt/browser-tools/node_modules/
COPY scripts/browser-login-runner.mjs scripts/firefox-browser.py scripts/official-browser.py scripts/official-extension-server.py src/lib/browser/browser-proxy.mjs /opt/browser-tools/
COPY scripts/browser-environment.py /opt/browser-tools/environment.py
COPY passkeys/extensions/ /opt/official-extensions/
COPY passkeys/firefox/ /opt/extensions/
COPY passkeys/passkeys.json /etc/opt/chrome/policies/managed/passkeys.json
COPY passkeys/chrome-native.json /etc/opt/chrome/native-messaging-hosts/org.keepassxc.keepassxc_browser.json
COPY passkeys/firefox-native.json /usr/lib/mozilla/native-messaging-hosts/org.keepassxc.keepassxc_browser.json
RUN chmod -R a+rX /opt/browser-tools /opt/codex-bridge /opt/official-codex /opt/official-extensions /opt/extensions \
      /etc/opt/chrome/policies/managed /etc/opt/chrome/native-messaging-hosts /usr/lib/mozilla/native-messaging-hosts
ENV HOME=/home/kincli CODEX_HOME=/home/kincli/.codex LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 TZ=UTC
WORKDIR /home/kincli
USER 10099:987
RUN test -r /etc/opt/chrome/policies/managed/passkeys.json && test -x /opt/official-codex/bin/codex \
    && node --input-type=module -e "import '/opt/browser-tools/browser-proxy.mjs'" \
    && test -x /opt/browser/chrome/chrome && test -x /opt/browser/firefox/firefox
CMD ["python3", "/opt/browser-tools/environment.py"]
