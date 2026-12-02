FROM alpine:3.22
# What `mvn install` does: the project's own artifact lands in the local repository (not a .jar here:
# jars are never junk). The next RUN resolves it from there, as a second module's build would.
RUN mkdir -p /root/.m2/repository/com/acme/common/1.0 \
 && head -c 2000000 /dev/urandom > /root/.m2/repository/com/acme/common/1.0/common-1.0.bin
RUN cp /root/.m2/repository/com/acme/common/1.0/common-1.0.bin /app.bin
CMD ["sh", "-c", "wc -c < /app.bin"]
