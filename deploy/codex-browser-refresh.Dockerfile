# A new immutable image only; never mutates or recreates an existing account.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
USER root
COPY network.json /etc/chromium/policies/managed/network.json
COPY network.json /etc/opt/chrome/policies/managed/network.json
COPY browser-proxy.mjs /opt/browser-tools/browser-proxy.mjs
COPY environment.py /opt/browser-tools/environment.py
COPY remove-passkey-extension.py /tmp/remove-passkey-extension.py
RUN python3 /tmp/remove-passkey-extension.py
COPY transport/ /opt/codex-bridge/
USER 10099:987
