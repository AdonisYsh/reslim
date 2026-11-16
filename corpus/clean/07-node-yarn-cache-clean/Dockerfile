FROM node:22-alpine
WORKDIR /srv
COPY package.json ./
RUN yarn install --production --non-interactive && yarn cache clean
COPY index.js ./
CMD ["node", "index.js"]
