FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y curl git ca-certificates
RUN apt-get clean && rm -rf /var/lib/apt/lists/*
COPY run.sh /usr/local/bin/run.sh
CMD ["/usr/local/bin/run.sh"]
