FROM debian:bookworm-slim
RUN apt-get update
COPY install.sh /usr/local/bin/install.sh
# The script installs from the lists the RUN above downloaded: removed there, its install fails.
RUN /usr/local/bin/install.sh
CMD ["sh", "-c", "dpkg -s ca-certificates | sed -n 2p"]
