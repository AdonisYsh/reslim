FROM nginx:1.27-alpine
COPY default.conf /etc/nginx/conf.d/default.conf
RUN sed -i 's/listen       80;/listen       8080;/' /etc/nginx/conf.d/default.conf
EXPOSE 8080
