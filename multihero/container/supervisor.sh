#!/bin/sh
# Runs the server in its container and starts it again if it dies.
#
# When Node.js dies, the engines notice, save their games and end.  The next
# Node.js finds them on the disk, and because it has the same CONTAINER_ID, it
# still owns them.  Without this script the container would end with Node.js,
# and what the engines have saved would be lost.
#
# Usage: supervisor.sh COMMAND...
# The command ends with 0 when it is done, and with 3 when it must not be
# started again (server/container.mjs).
set -u

MAX_QUICK=5     # so many deaths, each within a minute, and it gives up
CONTAINER_ID=$(cat /proc/sys/kernel/random/uuid)
export CONTAINER_ID

pid=
stopping=
stop() {
    stopping=1
    [ -z "$pid" ] || kill -TERM "$pid" 2>/dev/null
}
trap stop TERM INT

quick=0
while [ -z "$stopping" ]; do
    began=$(date +%s)
    "$@" &
    pid=$!
    [ -z "$stopping" ] || stop      # a signal just before "pid=$!"
    # a signal ends "wait", but not the command
    while :; do
        wait "$pid"
        status=$?
        kill -0 "$pid" 2>/dev/null || break
    done
    pid=
    case $status in
    0|3) exit "$status" ;;
    esac
    [ -z "$stopping" ] || break
    if [ $(($(date +%s) - began)) -lt 60 ]; then
        quick=$((quick + 1))
    else
        quick=1
    fi
    echo "supervisor: the server has ended with $status" >&2
    if [ $quick -ge $MAX_QUICK ]; then
        echo "supervisor: giving up" >&2
        exit 1
    fi
    sleep 1
done
exit 1
