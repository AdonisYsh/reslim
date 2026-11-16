# Fixture a: Debian, one long chained RUN, no cleanup.
# Deliberate problems: apt lists stay in the layer, recommended packages are
# pulled in, and the compiler toolchain ships in the final image.
# Also built with the legacy builder as a-legacy, so no BuildKit-only syntax.
FROM debian:13.6

RUN apt-get update \
 && apt-get install -y build-essential \
 && apt-get install -y curl \
 && apt-get install -y git

CMD ["bash"]
