FROM debian:bookworm-slim
RUN head -c 3000000 /dev/urandom > /opt/blob; command exit 0
RUN rm /opt/blob && echo after > /opt/after
