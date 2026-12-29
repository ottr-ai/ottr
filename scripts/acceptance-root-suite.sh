#!/bin/sh
# OTTR-1573 acceptance: the full suite green as uid 0 in the worker image — the
# card's acceptance item this container cannot run (no docker engine). Run on a
# host with docker; the merge's own ci.yml root-tests job proves the same shape
# on GitHub. Build, run, report, and remove the image unless --keep-image.
#
# Usage: scripts/acceptance-root-suite.sh [--keep-image]
# Restore: the image tag is removed at exit (or docker rmi ottr-worker:acceptance).
set -eu
IMAGE=ottr-worker:acceptance
KEEP=0
for arg in "$@"; do
	case "$arg" in
	--keep-image) KEEP=1 ;;
	*) echo "usage: $0 [--keep-image]" >&2; exit 2 ;;
	esac
done
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cleanup() {
	if [ "$KEEP" -eq 0 ]; then
		docker rmi "$IMAGE" >/dev/null 2>&1 || true
	fi
}
trap cleanup EXIT
docker build -f Dockerfile.worker -t "$IMAGE" "$ROOT"
# The checkout belongs to the invoking user, so git as uid 0 needs the pin; it
# names exactly the mounted checkout (a wildcard would defeat the suite's
# foreign-UID control), mirroring .github/workflows/ci.yml root-tests.
docker run --rm --user 0:0 --entrypoint /bin/sh \
	-v "$ROOT:/src" -w /src "$IMAGE" \
	-c 'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="/src" && bun install --frozen-lockfile && bun test --timeout 20000'
echo "acceptance: the uid-0 suite passed in the worker image"
