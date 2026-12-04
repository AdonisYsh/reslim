FROM alpine:3.22
ARG ROOTFS_URL=https://dl-cdn.alpinelinux.org/alpine/v3.22/releases/x86_64/alpine-minirootfs-3.22.0-x86_64.tar.gz
RUN set -eux; \
    wget -q -O /tmp/rootfs.tar.gz "$ROOTFS_URL"; \
    mkdir -p /opt/rootfs; \
    tar -xzf /tmp/rootfs.tar.gz -C /opt/rootfs; \
    rm -f /tmp/rootfs.tar.gz
CMD ["ls", "/opt/rootfs"]
