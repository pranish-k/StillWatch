# SPIKE CODE: inside an empty network namespace, makes every IPv4 address local,
# so a connection to a raw address also reaches the listeners. Needs NET_ADMIN.
# The same as: ip route add local 0.0.0.0/0 dev lo
import socket
import struct
import sys
import time

RTM_NEWROUTE = 24
FLAGS = 0x1 | 0x4 | 0x400 | 0x100  # request, acknowledge, create, replace

loopback = socket.if_nametoindex("lo")
# Family, two lengths, tos, table local, protocol static, scope host, type local, flags.
route = struct.pack("=BBBBBBBBI", socket.AF_INET, 0, 0, 0, 255, 4, 254, 2, 0)
route += struct.pack("=HHI", 8, 4, loopback)  # the output interface
netlink = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 0)
netlink.send(struct.pack("=IHHII", 16 + len(route), RTM_NEWROUTE, FLAGS, 1, 0) + route)
error = struct.unpack("=i", netlink.recv(4096)[16:20])[0]
print("route added" if error == 0 else f"failed: {error}", flush=True)
if error == 0 and "--hold" in sys.argv:
    time.sleep(60)
