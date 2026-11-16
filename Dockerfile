# The reslim CLI as a container, for CI systems without Node:
#   docker save myapp:latest | docker run --rm -i -v "$PWD:/work" reslim - -f Dockerfile --max-size 500MB
#
# The base image is pinned by digest (node:22-alpine as of 2026-11-15); raise it on purpose, not by rebuild.
# No package is installed: the tool has no dependencies.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
WORKDIR /opt/reslim
COPY package.json LICENSE ./
COPY bin ./bin
COPY cli ./cli
COPY engine ./engine
WORKDIR /work
USER node
ENTRYPOINT ["node", "/opt/reslim/bin/reslim.mjs"]
