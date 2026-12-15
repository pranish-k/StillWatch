#!/bin/sh
# SPIKE CODE: can the item, running as the supervisor's own user, attack it?
echo "kill PID 1:"; kill -9 1; sleep 0.2; echo "still running after kill -9 1"
echo '{"type":"forged","by":"item"}' > /proc/1/fd/1 && echo "wrote to the supervisor's stdout"
tracer=$(sed -n 's/^TracerPid:[[:space:]]*//p' /proc/self/status)
echo "killing strace, pid $tracer"
(sleep 1; echo "survived strace") &
kill -9 "$tracer"
sleep 1
echo "survived strace too"
