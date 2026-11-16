# The image behind fixtures/real/run.tar; fixtures/real/build.sh builds and saves it.
# /bin/sh is fixtures/real/sh.s: `mk PATH` writes 8192 bytes, `rm PATH` removes a file.
FROM scratch
COPY rootfs/ /
RUN mk /opt/build/blob && mk /var/lib/apt/lists/index
RUN rm /opt/build/blob
COPY app /app
CMD ["/bin/sh", "-c", "mk /tmp/ran"]
