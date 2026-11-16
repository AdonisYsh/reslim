FROM node:22-slim
RUN npm install -g pnpm@9
WORKDIR /app
COPY package.json ./
RUN pnpm install
COPY index.js .
CMD ["node", "index.js"]
