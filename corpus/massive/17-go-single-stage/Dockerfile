FROM golang:1.24-alpine
WORKDIR /src
COPY go.mod main.go ./
RUN go build -o /usr/local/bin/hello .
CMD ["hello"]
