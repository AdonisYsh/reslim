FROM alpine:3.22
RUN mkdir -p /build/obj && dd if=/dev/zero of=/build/obj/main.o bs=1M count=50 2>/dev/null
RUN echo "linked" > /usr/local/bin/app && chmod +x /usr/local/bin/app
RUN rm -rf /build
CMD ["/usr/local/bin/app"]
