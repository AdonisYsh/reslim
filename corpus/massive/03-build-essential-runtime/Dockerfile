FROM debian:bookworm-slim
RUN apt-get update && \
    apt-get install -y build-essential
WORKDIR /src
COPY hello.c Makefile ./
RUN make && cp hello /usr/local/bin/hello
CMD ["hello"]
