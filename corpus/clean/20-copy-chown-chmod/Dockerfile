FROM alpine:3.22
RUN addgroup -S app && adduser -S -G app app
WORKDIR /opt/app
COPY --chown=app:app --chmod=0755 run.sh ./run.sh
COPY --chown=app:app --chmod=0644 settings.conf ./settings.conf
USER app
ENTRYPOINT ["/opt/app/run.sh"]
