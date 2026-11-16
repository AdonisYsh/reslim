FROM nginx:1.27-alpine
RUN sed -i 's/worker_processes  *auto;/worker_processes 2;/; s#/var/run/nginx.pid#/tmp/nginx.pid#' /etc/nginx/nginx.conf \
 && sed -i 's/listen  *80;/listen 8080;/' /etc/nginx/conf.d/default.conf
RUN chown -R nginx:nginx /var/cache/nginx /etc/nginx/conf.d
USER nginx
EXPOSE 8080
