#!/bin/sh
# Build a test engine in a directory of its own, leaving the source tree alone.
#
#   build-engine.sh [-r REV | -c] [-s] [-p] OUT
#
#   -r REV  build a commit instead of the working tree
#   -c      OUT has the sources already, and needn't be in a git repository
#   -s      with the address and undefined behaviour sanitizers
#   -p      a production engine, without -DNH_TESTSEED
#
# The engine and its data files end up in OUT/playground.
#
# If SOURCE_DATE_EPOCH is set, the engine has that date, and the same sources
# in the same directory give the same engine.
set -eu

# the crash reporter hashes the whole program at every start
rev= hassources= sanitize= testflag="-DNH_TESTSEED -DNOCRASHREPORT"
while getopts r:csp opt; do
    case $opt in
    r) rev=$OPTARG ;;
    c) hassources=1 ;;
    s) sanitize="USE_ASAN=1 USE_UBSAN=1" ;;
    p) testflag=-DNOCRASHREPORT ;;
    *) exit 2 ;;
    esac
done
shift $((OPTIND - 1))
[ -z "${SOURCE_DATE_EPOCH:-}" ] || testflag="$testflag -DREPRODUCIBLE_BUILD"
[ $# -eq 1 ] || { echo "usage: $0 [-r REV | -c] [-s] [-p] OUT" >&2; exit 2; }

top=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$1"
out=$(cd "$1" && pwd)
# test files that run at the same time may want the same engine
exec 9> "$out/lock"
flock 9

if [ -n "$hassources" ]; then
    :
elif [ -n "$rev" ]; then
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
# sysconf is that of the game's directory, and not the one from here
sed -i 's|-DSYSCF_FILE=\\"$(HACKDIR)/sysconf\\"|-DSYSCF_FILE=\\"sysconf\\"|' \
    sys/unix/hints/linux.501
log=$out/build.log
# in a function with a subshell: "set -e" has no effect in what stands before
# "||", so a failed make would go unnoticed and leave the old engine there
build() (
    set -e
    (cd sys/unix && sh setup.sh hints/linux.501)
    # first, because later src/ and util/ would both make it at the same time,
    # and one might see the other's unfinished file
    # shellcheck disable=SC2086
    make -C src $sanitize MYCFLAGS='-Dluai_makeseed\(\)=1u' hacklib.a
    # shellcheck disable=SC2086
    make -j"$(nproc)" $sanitize MYCFLAGS='-Dluai_makeseed\(\)=1u' all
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
