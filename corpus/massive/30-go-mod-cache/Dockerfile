FROM golang:1.24-alpine
WORKDIR /src
COPY go.mod main.go ./
RUN go mod tidy && go build -o /usr/local/bin/cli .
ENTRYPOINT ["/usr/local/bin/cli"]
