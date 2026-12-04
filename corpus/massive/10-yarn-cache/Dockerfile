FROM node:22-slim
WORKDIR /usr/src/app
COPY package.json ./
RUN yarn install
COPY server.js .
EXPOSE 3000
CMD ["node", "server.js"]
