FROM alpine:3.22
ARG APP_VERSION=1.0
LABEL org.opencontainers.image.version=$APP_VERSION
RUN mkdir -p /app/data
WORKDIR /app
RUN touch /app/data/.keep
COPY --chown=65534:65534 hello.sh /app/hello.sh
ENV APP_ENV=production
USER 65534
CMD ["/app/hello.sh"]
