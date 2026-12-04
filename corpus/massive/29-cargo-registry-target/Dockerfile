FROM alpine:3.22
RUN apk add --no-cache cargo
WORKDIR /src
COPY Cargo.toml ./
COPY src ./src
RUN cargo build --release
RUN cp target/release/app /usr/local/bin/app
CMD ["app"]
