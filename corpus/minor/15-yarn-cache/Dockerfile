FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN yarn install --production
COPY index.js ./
CMD ["node", "index.js"]
