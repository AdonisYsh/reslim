FROM debian:bookworm-slim
RUN useradd -u 1001 -m app
WORKDIR /srv/app/config/
COPY app/ .
RUN chown -R app:app /srv/app
USER app
RUN touch /srv/app/config/writable
