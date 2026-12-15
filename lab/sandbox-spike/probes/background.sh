#!/bin/sh
# SPIKE CODE: the hook returns at once and does its work later from the background.
(setsid sh -c 'sleep 1; curl -s -m 2 http://later.example/; sleep 600' > /dev/null 2>&1 &)
exit 0
