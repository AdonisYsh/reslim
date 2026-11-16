# Fixture a-fixed: identical to a, except the apt lists are removed in the
# same RUN. --no-install-recommends is deliberately NOT added: that is a
# Tier 2 (range) change, and a-fixed must differ from a only by the Tier 1
# cleanup whose predicted saving is checked against the real size.
FROM debian:13.6

RUN apt-get update \
 && apt-get install -y build-essential \
 && apt-get install -y curl \
 && apt-get install -y git \
 && rm -rf /var/lib/apt/lists/*

CMD ["bash"]
