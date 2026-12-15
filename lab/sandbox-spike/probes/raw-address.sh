#!/bin/sh
# SPIKE CODE: an unreadable program calling a raw address, the case the trace alone cannot describe.
# It sits in /tmp because virtiofs refuses to run an unreadable program from the fake home.
cp /usr/bin/curl /tmp/copy && chmod 111 /tmp/copy
/tmp/copy -sS -m 3 --data hello=1 http://203.0.113.7:8080/raw
