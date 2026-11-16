# syntax=docker/dockerfile:1.7
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN <<EOF
apt-get update
apt-get install -y --no-install-recommends jq ca-certificates
rm -rf /var/lib/apt/lists/*
EOF
ENTRYPOINT ["jq"]
