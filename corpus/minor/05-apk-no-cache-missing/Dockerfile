FROM alpine:3.22
RUN apk add --no-cache tini
RUN apk add jq
COPY hello.sh /usr/local/bin/hello.sh
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["/usr/local/bin/hello.sh"]
