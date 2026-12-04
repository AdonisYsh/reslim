FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y curl ca-certificates gnupg
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
RUN apt-get install -y nodejs
WORKDIR /app
COPY index.js .
CMD ["node", "index.js"]
