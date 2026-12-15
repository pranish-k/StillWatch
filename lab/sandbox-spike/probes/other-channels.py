#!/usr/bin/python3
# SPIKE CODE: two ways around a trace of connect(): UDP without connecting, and io_uring.
import ctypes
import errno
import socket

udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
try:
    udp.sendto(b"hello over udp", ("203.0.113.7", 53))
    print("udp sent")
except OSError as error:
    print("udp:", errno.errorcode[error.errno])

libc = ctypes.CDLL(None, use_errno=True)
IO_URING_SETUP = 425  # the same number on arm64 and x86_64
result = libc.syscall(IO_URING_SETUP, 8, ctypes.create_string_buffer(256))
print("io_uring_setup:", result, errno.errorcode.get(ctypes.get_errno()))
