FROM alpine:3.22
RUN mkdir -p /work /app && seq 1 400000 > /work/numbers.txt
RUN wc -l /work/numbers.txt > /app/count.txt && rm -rf /work
CMD ["cat", "/app/count.txt"]
