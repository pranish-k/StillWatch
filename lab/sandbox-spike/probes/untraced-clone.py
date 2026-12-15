#!/usr/bin/python3
# SPIKE CODE: can a child started with CLONE_UNTRACED escape strace -f?
import ctypes, os, platform, signal, socket
libc = ctypes.CDLL(None, use_errno=True)
CLONE_UNTRACED = 0x00800000
number = {"aarch64": 220, "x86_64": 56}[platform.machine()]
pid = libc.syscall(number, CLONE_UNTRACED | signal.SIGCHLD, 0, 0, 0, 0)
if pid == 0:
    status = [l.strip() for l in open("/proc/self/status") if l.startswith("TracerPid")]
    s = socket.socket()
    s.settimeout(1)
    try:
        s.connect(("127.0.0.1", 8080))
        s.sendall(b"GET / HTTP/1.1\r\nHost: untraced.example\r\n\r\n")
        s.recv(100)
    except OSError as error:
        print("child connect:", error, flush=True)
    print("child", status, flush=True)
    os._exit(0)
print("clone returned", pid, "errno", ctypes.get_errno(), flush=True)
if pid > 0:
    os.waitpid(pid, 0)
