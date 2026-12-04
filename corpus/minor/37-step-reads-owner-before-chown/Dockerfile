FROM debian:bookworm-slim AS data
RUN mkdir /data && dd if=/dev/zero of=/data/dataset.bin bs=1M count=4 2>/dev/null

FROM debian:bookworm-slim
RUN useradd --uid 1000 --create-home app
COPY --from=data /data /app/data
# Reads the owner the COPY gave (root): with COPY --chown it would record app instead.
RUN ls -ln /app/data > /etc/owners-at-build
RUN chown -R app:app /app
USER app
CMD ["cat", "/etc/owners-at-build"]
