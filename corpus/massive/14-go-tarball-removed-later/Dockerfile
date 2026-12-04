FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && \
    rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://go.dev/dl/go1.23.4.linux-amd64.tar.gz -o /tmp/go.tgz
RUN tar -C /usr/local -xzf /tmp/go.tgz
RUN rm /tmp/go.tgz
ENV PATH=/usr/local/go/bin:$PATH
CMD ["go", "version"]
