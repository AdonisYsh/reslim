FROM debian:bookworm-slim
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl
COPY hello.sh /usr/local/bin/hello.sh
CMD ["/usr/local/bin/hello.sh"]
