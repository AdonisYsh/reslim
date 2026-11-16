# The image behind fixtures/real/scratch.tar; fixtures/real/build.sh builds and saves it.
FROM scratch
WORKDIR /app
COPY . /app
COPY override/config.json /app/config.json
ENV APP_ENV=production
CMD ["/app/run"]
