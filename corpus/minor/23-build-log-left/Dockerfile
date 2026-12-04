FROM debian:bookworm-slim
WORKDIR /app
COPY build.sh .
RUN ./build.sh > /app/build.log 2>&1
CMD ["tail", "-n", "1", "/app/build.log"]
