#!/bin/sh
# Build a test engine in a directory of its own, leaving the source tree alone.
#
#   build-engine.sh [-r REV] [-s] [-p] OUT
#
#   -r REV  build a commit instead of the working tree
#   -s      with the address and undefined behaviour sanitizers
#   -p      a production engine, without -DNH_TESTSEED
#
# The engine and its data files end up in OUT/playground.
set -eu

# the crash reporter hashes the whole program at every start
rev= sanitize= testflag="-DNH_TESTSEED -DNOCRASHREPORT"
while getopts r:sp opt; do
    case $opt in
    r) rev=$OPTARG ;;
    s) sanitize="USE_ASAN=1 USE_UBSAN=1" ;;
    p) testflag=-DNOCRASHREPORT ;;
    *) exit 2 ;;
    esac
done
shift $((OPTIND - 1))
[ $# -eq 1 ] || { echo "usage: $0 [-r REV] [-s] [-p] OUT" >&2; exit 2; }

top=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$1"
out=$(cd "$1" && pwd)
# test files that run at the same time may want the same engine
exec 9> "$out/lock"
flock 9

if [ -n "$rev" ]; then
    git -C "$top" archive "$rev" | tar -x -C "$out"
else
    # tracked and new files; rsync keeps times, so that make rebuilds only
    # what has changed
    (cd "$top" && git ls-files -co --exclude-standard -- \
        . ':!nhweb' ':!playground' ':!util/bonecheck-run' \
        | while IFS= read -r f; do [ -e "$f" ] && printf '%s\n' "$f"; done) \
        | rsync -a --files-from=- "$top/" "$out/"
fi

cd "$out"
sed -i "s/^CCFLAGS = -g\$/CCFLAGS = -g -O2 -Wno-unused-result $testflag/" \
    sys/unix/hints/include/compiler.501
log=$out/build.log
# in a function with a subshell: "set -e" has no effect in what stands before
# "||", so a failed make would go unnoticed and leave the old engine there
build() (
    set -e
    (cd sys/unix && sh setup.sh hints/linux.501)
    # twice, because in src/ and util/ hacklib.a is made at the same time and
    # one may see the other's unfinished file; a real error stays an error
    for _ in 1 2; do
        # shellcheck disable=SC2086
        make -j"$(nproc)" $sanitize MYCFLAGS='-Dluai_makeseed\(\)=1u' all \
            && made=1 && break
    done
    [ "${made:-}" ]
    [ -f playground/perm ] || make $sanitize install
    # by renaming, because the old ones may be in use by a running game
    for f in src/nethack dat/nhdat; do
        cp "$f" playground/new && mv playground/new "playground/${f##*/}"
    done
)
set +e
build > "$log" 2>&1
status=$?
set -e
[ $status -eq 0 ] || { tail -40 "$log" >&2; exit 1; }

# a stack trace from gdb takes seconds and isn't needed in tests
sed -i -e 's/^PANICTRACE_GDB=.*/PANICTRACE_GDB=0/' \
    -e "s/^WIZARDS=.*/WIZARDS=*/" playground/sysconf
grep -E 'warning:' "$log" || true
