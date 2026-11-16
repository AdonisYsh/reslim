# Fixture c: Go app built in a single stage.
# Deliberate problems: the Go toolchain and build cache ship in the final
# image, and the binary is unstripped (a default go build keeps the symbol
# table and DWARF debug info).
FROM golang:1.27.1-alpine3.24

WORKDIR /src

COPY . .

RUN go build -o /usr/local/bin/hello-api .

EXPOSE 8080
CMD ["hello-api"]
