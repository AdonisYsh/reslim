# syntax=docker/dockerfile:1.7
ARG VERSION=3.22
FROM alpine:${VERSION}
ARG TARGETARCH
LABEL arch="${TARGETARCH}"
RUN apk add --no-cache ca-certificates
COPY --link hello.sh /usr/local/bin/hello.sh
COPY --link --chmod=0644 motd /etc/motd
CMD ["/bin/sh", "/usr/local/bin/hello.sh"]
