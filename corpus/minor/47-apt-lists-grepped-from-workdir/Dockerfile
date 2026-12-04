FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates
WORKDIR /var/lib
RUN grep -rl 'Codename: bookworm' . > /opt/hits
