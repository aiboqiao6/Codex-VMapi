# Build on an isolated builder; install as a new immutable image only.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
USER root
# Original project Claude payload is x86_64. Explicit user-mode emulation also
# supports ARM hosts without changing host binfmt registration or Docker.
RUN if [ "$(uname -m)" = aarch64 ]; then dpkg --add-architecture amd64; \
      sed -i '/^Types:/a Architectures: arm64' /etc/apt/sources.list.d/ubuntu.sources; \
      printf 'deb [arch=amd64] http://archive.ubuntu.com/ubuntu noble main universe\ndeb [arch=amd64] http://archive.ubuntu.com/ubuntu noble-updates main universe\ndeb [arch=amd64] http://security.ubuntu.com/ubuntu noble-security main universe\n' > /etc/apt/sources.list.d/claude-amd64.list; \
      apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      qemu-user libc6:amd64 libstdc++6:amd64; fi
COPY runtime/ /opt/claude/
RUN cd /opt/claude && sha256sum -c SHA256SUMS \
    && chmod 755 cli-node.bin kin-kernel.bin cli-node kin-kernel kin-worker-* qemu-x86_64 \
    && if [ "$(uname -m)" = aarch64 ]; then ln -s /opt/claude/kin-worker-arm64 /usr/local/bin/kin-worker; \
       else ln -s /opt/claude/kin-worker-amd64 /usr/local/bin/kin-worker; fi
COPY environment.py /opt/browser-tools/environment.py
COPY browser-proxy.mjs /opt/browser-tools/browser-proxy.mjs
LABEL vm2api.claude.runtime=original-cli-v1
USER 10099:987
