FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates
COPY report.sh /usr/local/bin/report.sh
# apt-cache answers from the package lists; the COPY between keeps the two RUNs from being merged.
RUN apt-cache policy ca-certificates > /etc/ca-policy.txt
CMD ["/usr/local/bin/report.sh"]
