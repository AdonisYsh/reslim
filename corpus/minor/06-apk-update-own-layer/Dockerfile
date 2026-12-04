FROM alpine:3.22
RUN apk update
RUN apk add --no-cache tini curl
COPY hello.sh /usr/local/bin/hello.sh
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["/usr/local/bin/hello.sh"]
