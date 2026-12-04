FROM debian:bookworm-slim
WORKDIR /opt/app
RUN mkdir -p /srv && head -c 3000000 /dev/zero > /srv/seed
COPY . .
RUN chown -R 1000:1000 /opt/app
