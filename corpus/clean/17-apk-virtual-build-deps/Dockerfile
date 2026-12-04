FROM alpine:3.22
COPY hello.c /tmp/hello.c
RUN apk add --no-cache --virtual .build-deps build-base \
 && gcc -O2 -o /usr/local/bin/hello /tmp/hello.c \
 && strip /usr/local/bin/hello \
 && rm /tmp/hello.c \
 && apk del .build-deps
CMD ["hello"]
