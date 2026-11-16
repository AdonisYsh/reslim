# syntax=docker/dockerfile:1
FROM golang:1.24-alpine AS builder
ENV CGO_ENABLED=0 GOOS=linux
WORKDIR /go/src/app
COPY go.mod .
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY . .
RUN --mount=type=cache,target=/root/.cache/go-build \
    go build -ldflags="-s -w" -o /usr/local/bin/app ./main.go

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=builder /usr/local/bin/app /app
ENTRYPOINT ["/app"]
