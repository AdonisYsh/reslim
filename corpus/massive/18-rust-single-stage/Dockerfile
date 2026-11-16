FROM alpine:3.22
RUN apk add --no-cache cargo
WORKDIR /src
COPY Cargo.toml ./
COPY src ./src
RUN cargo build --release && cp target/release/hello /usr/local/bin/hello
CMD ["hello"]
