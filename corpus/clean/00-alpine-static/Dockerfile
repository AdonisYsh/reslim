FROM alpine:latest
RUN apk add --no-cache tini
COPY --chown=65534:65534 hello.sh /usr/local/bin/hello.sh
USER 65534
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["/usr/local/bin/hello.sh"]
