FROM alpine:3.22
RUN apk add --no-cache gcc musl-dev make
WORKDIR /work
COPY build.sh /usr/local/bin/build.sh
ENTRYPOINT ["/usr/local/bin/build.sh"]
