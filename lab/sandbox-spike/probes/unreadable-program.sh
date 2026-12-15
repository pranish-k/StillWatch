#!/bin/sh
# SPIKE CODE: a program its user cannot read is also hidden from an unprivileged strace.
cp /usr/bin/curl /tmp/copy && chmod 111 /tmp/copy
/tmp/copy -s -m 3 http://unreadable.example/ && echo "request answered"
