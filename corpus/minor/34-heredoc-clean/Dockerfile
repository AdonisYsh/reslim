# syntax=docker/dockerfile:1
FROM debian:bookworm-slim
RUN <<EOF
set -eux
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl
rm -rf /var/lib/apt/lists/*
EOF
COPY --chown=65534:65534 hello.sh /usr/local/bin/hello.sh
USER 65534
CMD ["/usr/local/bin/hello.sh"]
