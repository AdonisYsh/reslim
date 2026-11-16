# Fixture b: Node app.
# Deliberate problems: no .dockerignore, so COPY . . brings in .git (fixtures/build-fixtures.sh
# creates one in the build context); npm ci installs devDependencies and
# leaves its cache in /root/.npm; the later chown -R rewrites every file under
# the app directory into a new layer.
FROM node:24.21.0-trixie-slim

WORKDIR /usr/src/app

COPY . .

RUN npm ci

RUN chown -R node:node /usr/src/app

USER node
EXPOSE 3000
CMD ["node", "src/server.js"]
