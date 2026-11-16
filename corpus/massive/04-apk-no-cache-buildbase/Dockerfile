FROM alpine:3.22
RUN apk update
RUN apk add build-base python3 py3-pip git
COPY app.py /app/app.py
CMD ["python3", "/app/app.py"]
