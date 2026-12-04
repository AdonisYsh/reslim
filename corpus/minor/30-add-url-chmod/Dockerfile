FROM alpine:3.22
ADD https://github.com/krallin/tini/releases/download/v0.19.0/tini-static-amd64 /sbin/tini
RUN chmod +x /sbin/tini
COPY hello.sh /usr/local/bin/hello.sh
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["/usr/local/bin/hello.sh"]
