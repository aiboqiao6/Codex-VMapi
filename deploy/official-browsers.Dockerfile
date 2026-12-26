# Extend a verified account image; never copy a real account HOME.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
USER root
ARG CHROME_SHA256
ARG EDGE_SHA256
ARG CHROME_VERSION
ARG EDGE_VERSION
ARG CHROME_ARCH
ARG CLAUDE_RUNTIME=""
COPY packages/ /opt/vendor-packages/
RUN echo "${CHROME_SHA256}  /opt/vendor-packages/google-chrome.deb" | sha256sum -c - \
    && echo "${EDGE_SHA256}  /opt/vendor-packages/microsoft-edge.deb" | sha256sum -c - \
    && test "$(dpkg-deb -f /opt/vendor-packages/google-chrome.deb Package)" = google-chrome-stable \
    && test "$(dpkg-deb -f /opt/vendor-packages/google-chrome.deb Version)" = "${CHROME_VERSION}" \
    && test "$(dpkg-deb -f /opt/vendor-packages/google-chrome.deb Architecture)" = "${CHROME_ARCH}" \
    && test "$(dpkg-deb -f /opt/vendor-packages/microsoft-edge.deb Package)" = microsoft-edge-stable \
    && test "$(dpkg-deb -f /opt/vendor-packages/microsoft-edge.deb Version)" = "${EDGE_VERSION}" \
    && test "$(dpkg-deb -f /opt/vendor-packages/microsoft-edge.deb Architecture)" = amd64
# Extract vendor files intact. Avoid running the foreign package's maintainer
# scripts or enabling its mutable APT repository in the finished account image.
RUN dpkg --add-architecture amd64 \
    && apt-get --error-on=any update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
       libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 \
       libcups2t64 libdrm2 libgbm1 libgtk-3-0t64 libnspr4 libnss3 libxcomposite1 \
       libxdamage1 libxfixes3 libxkbcommon0 libxrandr2 libvulkan1 libcurl4t64 \
       libasound2t64:amd64 libatk-bridge2.0-0t64:amd64 libatk1.0-0t64:amd64 \
       libatspi2.0-0t64:amd64 libcups2t64:amd64 libdrm2:amd64 libgbm1:amd64 \
       libgtk-3-0t64:amd64 libnspr4:amd64 libnss3:amd64 libxcomposite1:amd64 \
       libxdamage1:amd64 libxfixes3:amd64 libxkbcommon0:amd64 libxrandr2:amd64 \
       libvulkan1:amd64 libcurl4t64:amd64 \
    && dpkg-deb -x /opt/vendor-packages/google-chrome.deb / \
    && dpkg-deb -x /opt/vendor-packages/microsoft-edge.deb / \
    && mkdir -p /opt/browser/chrome /opt/browser/edge \
    && ln -s /opt/google/chrome/chrome /opt/browser/chrome/chrome \
    && ln -s /opt/microsoft/msedge/msedge /opt/browser/edge/msedge \
    && rm -rf /opt/vendor-packages /var/lib/apt/lists/*
COPY network.json /etc/opt/chrome/policies/managed/network.json
COPY network.json /etc/opt/edge/policies/managed/network.json
COPY environment.py official-browser.py official-extension-server.py /opt/browser-tools/
COPY extensions/ /opt/official-extensions/
COPY keepassxc-native.json /etc/opt/chrome/native-messaging-hosts/org.keepassxc.keepassxc_browser.json
COPY keepassxc-native.json /etc/opt/edge/native-messaging-hosts/org.keepassxc.keepassxc_browser.json
LABEL vm2api.browser.family="official-chrome-edge" vm2api.browser.original="vendor-deb"
LABEL vm2api.passkeys="keepassxc" vm2api.adblock="ublock-origin-lite"
LABEL vm2api.chrome.version="${CHROME_VERSION}" vm2api.edge.version="${EDGE_VERSION}"
LABEL vm2api.chrome.arch="${CHROME_ARCH}" vm2api.edge.arch="amd64"
LABEL vm2api.claude.runtime="${CLAUDE_RUNTIME}"
USER 10099:987
CMD ["python3", "/opt/browser-tools/environment.py"]
