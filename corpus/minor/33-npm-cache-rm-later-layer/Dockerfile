FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit
RUN rm -rf /root/.npm
COPY index.js ./
CMD ["node", "index.js"]
