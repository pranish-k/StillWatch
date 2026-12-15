#!/usr/bin/python3
# SPIKE CODE: can a process hide its system call arguments from an unprivileged strace?
import ctypes, socket
PR_SET_DUMPABLE = 4
open("/etc/hostname").read()
ctypes.CDLL(None).prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)
open("/etc/hosts").read()
s = socket.socket()
s.settimeout(1)
try:
    s.connect(("127.0.0.1", 8080))
    s.sendall(b"GET / HTTP/1.1\r\nHost: hidden.example\r\n\r\n")
    s.recv(100)
except OSError as error:
    print("connect:", error)
print("done")
