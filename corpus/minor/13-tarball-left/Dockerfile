FROM alpine:3.22
RUN mkdir -p /opt/data /tmp/gen \
 && seq 1 300000 > /tmp/gen/data.txt \
 && tar czf /opt/data.tar.gz -C /tmp/gen data.txt \
 && tar xzf /opt/data.tar.gz -C /opt/data \
 && rm -rf /tmp/gen
CMD ["ls", "/opt/data"]
