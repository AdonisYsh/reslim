FROM alpine:3.22
RUN mkdir -p /opt/app/assets && \
    dd if=/dev/zero of=/opt/app/assets/pack.bin bs=1M count=40 2>/dev/null
COPY start.sh /opt/app/start.sh
RUN chmod -R 755 /opt/app
CMD ["/opt/app/start.sh"]
