FROM busybox:1.37
RUN adduser -D -H static
USER static
WORKDIR /home/static
COPY --chown=static:static index.html .
EXPOSE 8080
CMD ["busybox", "httpd", "-f", "-v", "-p", "8080"]
