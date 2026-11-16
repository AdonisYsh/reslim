# The reslim CLI as a container, for CI systems without Node:
#   docker save myapp:latest | docker run --rm -i -v "$PWD:/work" reslim - -f Dockerfile --max-size 500MB
#
# The image holds the Node binary, the three libraries it loads and this tool:
# no shell, no package manager, no npm. The base is pinned by digest
# (node:22-alpine as of 2026-11-15); raise it on purpose, not by rebuild.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS node
# The directories the tool needs at run time, made here because the final stage has no shell.
RUN mkdir -p /rootfs/tmp /rootfs/work /rootfs/lib /rootfs/usr/lib /rootfs/usr/local/bin \
 && chmod 1777 /rootfs/tmp \
 && cp /lib/ld-musl-*.so.1 /rootfs/lib/ \
 && cp /usr/lib/libstdc++.so.6 /usr/lib/libgcc_s.so.1 /rootfs/usr/lib/ \
 && cp /usr/local/bin/node /rootfs/usr/local/bin/node

FROM scratch
LABEL org.opencontainers.image.title="reslim" \
      org.opencontainers.image.description="Measures a container image layer by layer and proposes verified Dockerfile fixes" \
      org.opencontainers.image.source="https://github.com/AdonisYsh/reslim" \
      org.opencontainers.image.licenses="MIT"
COPY --from=node /rootfs/ /
COPY package.json LICENSE /opt/reslim/
COPY bin /opt/reslim/bin
COPY cli /opt/reslim/cli
COPY engine /opt/reslim/engine
ENV PATH=/usr/local/bin
WORKDIR /work
USER 1000:1000
# A command that runs once and ends: there is no service to probe.
HEALTHCHECK NONE
ENTRYPOINT ["node", "/opt/reslim/bin/reslim.mjs"]
