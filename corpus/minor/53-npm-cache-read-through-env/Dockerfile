FROM debian:bookworm-slim
COPY fakenpm.sh /usr/local/bin/npm
ENV NCACHE=/root/.npm
RUN chmod 755 /usr/local/bin/npm && npm install
RUN ls -la $NCACHE/_cacache >/dev/null
