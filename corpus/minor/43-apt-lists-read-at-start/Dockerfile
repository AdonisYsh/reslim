FROM debian:bookworm-slim
RUN apt-get update
# The container installs when it starts, from the lists the RUN above left.
CMD ["sh", "-c", "apt-get install -y --no-install-recommends ca-certificates >/dev/null && echo installed"]
