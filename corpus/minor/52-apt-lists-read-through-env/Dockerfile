FROM debian:bookworm-slim
ENV LISTS=/var/lib/apt/lists
RUN mkdir -p $LISTS && head -c 3000000 /dev/zero > $LISTS/index
RUN test -s $LISTS/index
