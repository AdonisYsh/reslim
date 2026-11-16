# Fixture g: heredoc RUNs, a custom SHELL, and a RUN that itself calls /bin/sh -c.
# It records how the builder writes these into the image history, which
# decides whether align can match them by text. Needs no network access.
FROM alpine:3.24.1

ARG GREETING=hello

# 1. A heredoc script, with an ARG in scope.
RUN <<EOF
set -e
mkdir -p /opt/g
echo "$GREETING" > /opt/g/greeting.txt
EOF

# 2. A heredoc fed to a command, not run as a script.
RUN cat <<EOF > /opt/g/config.ini
[main]
name=g
EOF

# 3. A tab-indented <<- heredoc, with a tab inside a command too.
RUN <<-EOF
	echo tabbed > /opt/g/tabbed.txt
	echo "a	b" >> /opt/g/tabbed.txt
	EOF

# 4. A heredoc script with a shebang.
RUN <<EOF
#!/bin/sh
echo shebang > /opt/g/shebang.txt
EOF

# 5. A heredoc that becomes a file.
COPY <<EOF /opt/g/copied.txt
written by COPY
EOF

# 6. A shell reading a heredoc on stdin.
RUN sh -e <<EOF
echo stdin > /opt/g/stdin.txt
EOF

# 7. Two heredocs on one line.
RUN cat <<A > /opt/g/a.txt && cat <<B > /opt/g/b.txt
first
A
second
B

# 8. An exec-form RUN.
RUN ["/bin/sh", "-c", "echo exec > /opt/g/exec.txt"]

# 9. A RUN whose command itself starts with /bin/sh -c.
RUN /bin/sh -c 'echo nested > /opt/g/nested.txt'

# 10. A custom SHELL; the RUNs after it are recorded with it.
SHELL ["/bin/sh", "-o", "pipefail", "-c"]
RUN printf 'a\nb\n' | wc -l > /opt/g/lines.txt
RUN <<EOF
echo "under the custom shell" > /opt/g/shell.txt
EOF

WORKDIR /opt/g
CMD ["cat", "greeting.txt"]
