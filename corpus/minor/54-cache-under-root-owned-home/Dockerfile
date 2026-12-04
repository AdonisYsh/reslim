FROM debian:bookworm-slim
RUN groupadd -g 1000 app && useradd -u 1000 -g 1000 -m app && mkdir -p /home/app/.npm && chown 1000:1000 /home/app/.npm && chown 0:0 /home/app && chmod 755 /home/app
COPY fakenpm.sh /usr/local/bin/npm
RUN chmod 755 /usr/local/bin/npm
USER 1000
RUN npm install
