FROM alpine:3.22 AS build
RUN apk add --no-cache build-base
COPY hello.c /hello.c
RUN gcc -O2 -static -s -o /hello /hello.c

FROM scratch
COPY --from=build /hello /hello
CMD ["/hello"]
