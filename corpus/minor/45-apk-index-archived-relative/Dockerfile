FROM alpine:3.22
RUN apk add curl
RUN cd /var/cache && ls -l apk/ | grep -c APKINDEX > /opt/apkcache.count
