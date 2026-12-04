FROM ubuntu:24.04
RUN apt-get update
RUN apt-get install -y gcc make libc6-dev
WORKDIR /src
COPY hello.c Makefile ./
RUN make && make install
CMD ["/usr/local/bin/hello"]
