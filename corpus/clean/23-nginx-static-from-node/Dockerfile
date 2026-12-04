FROM node:22-alpine AS site
WORKDIR /site
COPY build.js ./
COPY src ./src
RUN node build.js

FROM nginx:1.27-alpine
COPY --from=site /site/dist /usr/share/nginx/html
EXPOSE 80
