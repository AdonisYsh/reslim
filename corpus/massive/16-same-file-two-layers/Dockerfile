FROM alpine:3.22
RUN mkdir /models && dd if=/dev/zero of=/models/model.bin bs=1M count=30 2>/dev/null
RUN echo "# calibrated" >> /models/model.bin
CMD ["ls", "-l", "/models"]
