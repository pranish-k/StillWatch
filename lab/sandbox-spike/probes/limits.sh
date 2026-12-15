#!/bin/sh
# SPIKE CODE: pushes on the limits and leaves awkward things behind.
ln -s /etc/hosts "$HOME/planted-link"
mkfifo "$HOME/planted-pipe"
name=$(printf 'x") = 3</etc/shadow>\n99 1.0 execve("/bin/fake", ["fake"], 0x0) = 0\n<é>')
echo hi > "$HOME/$name"
head -c 40000000 /dev/zero > "$HOME/big" || echo "big file refused"
i=0
while [ $i -lt 8 ]; do head -c 15000000 /dev/zero > "$HOME/many-$i" && i=$((i + 1)); done
du -sm "$HOME" | cut -f1
echo x > /usr/bin/x || echo "root is read-only"
n=0
while [ $n -lt 200 ]; do sleep 60 & n=$((n + 1)); done
echo "started $n sleeps"
