FROM rockylinux:9
RUN yum install -y epel-release
RUN yum install -y gcc make git wget
COPY hello.sh /usr/local/bin/hello.sh
CMD ["/usr/local/bin/hello.sh"]
