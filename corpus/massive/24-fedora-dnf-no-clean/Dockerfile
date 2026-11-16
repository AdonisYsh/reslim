FROM fedora:41
RUN dnf -y update
RUN dnf -y install gcc make python3-devel git
COPY hello.sh /usr/local/bin/hello.sh
CMD ["/usr/local/bin/hello.sh"]
