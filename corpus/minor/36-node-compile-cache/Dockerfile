# syntax=docker/dockerfile:1
FROM node:22-alpine
WORKDIR /usr/src/app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev
COPY index.js ./
USER node
EXPOSE 3000
CMD ["node", "index.js"]
