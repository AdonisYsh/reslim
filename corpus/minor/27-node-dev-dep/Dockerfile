FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --no-audit && npm cache clean --force
COPY index.js ./
CMD ["node", "index.js"]
