PREFIX ?= /usr/local
hello: hello.c
	$(CC) -O2 -s -o hello hello.c
install: hello
	install -D hello $(PREFIX)/bin/hello
clean:
	rm -f hello
