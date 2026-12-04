FROM debian:bookworm-slim AS data
RUN mkdir /data && dd if=/dev/zero of=/data/dataset.bin bs=1M count=40 2>/dev/null

FROM debian:bookworm-slim
RUN useradd -m app
COPY --from=data /data /app/data
COPY run.sh /app/run.sh
RUN chown -R app:app /app
USER app
CMD ["/app/run.sh"]
