# sh.s: the whole of /bin/sh in the image behind run.tar (x86-64 Linux, no libc).
#
# The fixture needs real RUN layers, and a RUN needs a shell in the image.
# Shipping somebody else's shell would put their binary and licence in this
# repository, so this is ours: `sh -c "mk PATH && rm PATH && ..."`.
#   mk PATH   create PATH holding 8192 zero bytes
#   rm PATH   unlink PATH
# Commands are joined by " && ". Any failure exits 1.
# Built by build.sh:  as -o sh.o sh.s && ld -s -static -o sh sh.o

        .globl _start
        .bss
buf:    .skip 8192

        .text
_start:
        mov     24(%rsp), %r12          # argv[2]: the command line after -c
        test    %r12, %r12
        jz      fail
next:
        lea     3(%r12), %r13           # the path, after "mk " or "rm "
        mov     %r13, %r14
scan:
        movb    (%r14), %al
        test    %al, %al
        jz      found
        cmp     $' ', %al
        je      found
        inc     %r14
        jmp     scan
found:
        movb    (%r14), %r15b           # what ended the path: 0 or a space
        movb    $0, (%r14)
        cmpb    $'m', (%r12)
        jne     remove

        mov     $2, %eax                # open(path, O_WRONLY|O_CREAT|O_TRUNC, 0644)
        mov     %r13, %rdi
        mov     $0x241, %esi
        mov     $0644, %edx
        syscall
        test    %rax, %rax
        js      fail
        mov     %rax, %rbx
        mov     $1, %eax                # write(fd, buf, 8192)
        mov     %rbx, %rdi
        lea     buf(%rip), %rsi
        mov     $8192, %edx
        syscall
        cmp     $8192, %rax
        jne     fail
        mov     $3, %eax                # close(fd)
        mov     %rbx, %rdi
        syscall
        jmp     done
remove:
        mov     $87, %eax               # unlink(path)
        mov     %r13, %rdi
        syscall
        test    %rax, %rax
        js      fail
done:
        test    %r15b, %r15b
        jz      ok
        lea     4(%r14), %r12           # past " && "
        jmp     next
ok:
        mov     $60, %eax               # exit(0)
        xor     %edi, %edi
        syscall
fail:
        mov     $60, %eax               # exit(1)
        mov     $1, %edi
        syscall
