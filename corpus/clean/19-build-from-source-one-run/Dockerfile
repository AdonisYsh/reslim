# syntax=docker/dockerfile:1.7
FROM debian:bookworm-slim
RUN --mount=type=bind,source=src,target=/src \
    set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends build-essential; \
    cp -r /src /tmp/build; \
    make -C /tmp/build; \
    make -C /tmp/build install PREFIX=/usr/local; \
    rm -rf /tmp/build; \
    apt-get purge -y --auto-remove build-essential; \
    rm -rf /var/lib/apt/lists/*
CMD ["hello"]
