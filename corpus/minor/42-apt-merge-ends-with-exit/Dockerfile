FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates
# apt-cache reads the lists; the `exit 0` at its end would skip a cleanup merged after it.
RUN apt-cache policy ca-certificates > /etc/ca-policy.txt && exit 0
CMD ["cat", "/etc/ca-policy.txt"]
