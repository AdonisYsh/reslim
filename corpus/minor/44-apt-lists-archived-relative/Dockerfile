FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates
RUN tar -C /var/lib --sort=name --mtime=@0 -cf /opt/aptstate.tar apt/lists && echo archived
