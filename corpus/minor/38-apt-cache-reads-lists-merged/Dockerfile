FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates
# apt-cache answers from the package lists: removed before it, it reports another candidate and priority.
RUN apt-cache policy ca-certificates > /etc/ca-policy.txt
CMD ["cat", "/etc/ca-policy.txt"]
