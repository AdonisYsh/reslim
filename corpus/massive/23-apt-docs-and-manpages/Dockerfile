FROM debian:bookworm
RUN apt-get update && \
    apt-get install -y --no-install-recommends python3 python3-doc manpages manpages-dev && \
    rm -rf /var/lib/apt/lists/*
CMD ["python3", "--version"]
