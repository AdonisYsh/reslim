FROM alpine:3.22
ADD https://go.dev/dl/go1.23.4.linux-amd64.tar.gz /tmp/go.tgz
RUN tar -C /opt -xzf /tmp/go.tgz
RUN rm -f /tmp/go.tgz
ENV PATH=/opt/go/bin:$PATH
CMD ["ls", "/opt/go"]
