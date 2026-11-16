# Fixture e: Alpine, apk add both ways.
# The first RUN leaves the package index in /var/cache/apk; the second uses
# --no-cache and leaves nothing behind.
FROM alpine:3.24.1

RUN apk update && apk add curl ca-certificates

RUN apk add --no-cache jq bash

CMD ["sh"]
