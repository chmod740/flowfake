#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
RESULT_DIR="$REPO_DIR/tests/results/run-$TIMESTAMP-$$"
IMAGE="flowfake-netns-test:$TIMESTAMP-$$"
CONTAINER="flowfake-netns-test-$TIMESTAMP-$$"
KEEP_IMAGE=0
SKIP_BUILD=0
IMAGE_CREATED=0
QOS_EMULATION="${FLOWFAKE_QOS_EMULATION:-0}"

usage() {
  cat <<'EOF'
Usage: scripts/test-netns.sh [options]

Build and run the isolated Linux Docker/netns packet test. It never starts,
stops, or modifies pre-existing containers.

Options:
  --result-dir DIR  Store pcaps, logs, report.json and report.md in DIR.
  --image NAME      Use/build NAME instead of a unique temporary image.
  --skip-build      Use an already-built --image.
  --keep-image      Do not remove the image after the test.
  --qos-emulation   Enable the labelled deterministic ISP-priority emulator.
  --no-qos          Disable the emulator (packet-level OFF/ON still runs).
  -h, --help        Show this help.

Exit codes:
  0   all assertions passed
  1   build, execution, or packet assertion failed
  77  Docker/NFQUEUE capability is unavailable; test was explicitly skipped
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --result-dir)
      [[ $# -ge 2 ]] || { printf '%s\n' "--result-dir needs a value" >&2; exit 2; }
      RESULT_DIR="$2"
      shift 2
      ;;
    --image)
      [[ $# -ge 2 ]] || { printf '%s\n' "--image needs a value" >&2; exit 2; }
      IMAGE="$2"
      shift 2
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    --keep-image)
      KEEP_IMAGE=1
      shift
      ;;
    --qos-emulation)
      QOS_EMULATION=1
      shift
      ;;
    --no-qos)
      QOS_EMULATION=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

mkdir -p "$RESULT_DIR"
RESULT_DIR="$(CDPATH='' cd -- "$RESULT_DIR" && pwd)"

# Invoked by EXIT/INT/TERM traps.
# shellcheck disable=SC2329
cleanup() {
  set +e
  if command -v docker >/dev/null 2>&1; then
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    if [[ "$KEEP_IMAGE" -eq 0 && "$IMAGE_CREATED" -eq 1 ]]; then
      docker image rm "$IMAGE" >/dev/null 2>&1 || true
    fi
  fi
}
trap cleanup EXIT INT TERM

if ! command -v docker >/dev/null 2>&1; then
  printf 'FLOWFAKE_SKIP: Docker CLI is not installed\n' >&2
  exit 77
fi
if ! docker info >/dev/null 2>"$RESULT_DIR/docker-info.log"; then
  printf 'FLOWFAKE_SKIP: Docker daemon is unavailable (see %s)\n' \
    "$RESULT_DIR/docker-info.log" >&2
  exit 77
fi
if [[ "$(docker info --format '{{.OSType}}' 2>/dev/null)" != "linux" ]]; then
  printf 'FLOWFAKE_SKIP: the Docker engine is not Linux\n' >&2
  exit 77
fi

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  printf '[flowfake-test] building %s\n' "$IMAGE"
  docker build \
    --file "$REPO_DIR/tests/docker/Dockerfile" \
    --tag "$IMAGE" \
    "$REPO_DIR" \
    2>&1 | tee "$RESULT_DIR/docker-build.log"
  IMAGE_CREATED=1
elif ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  printf 'FLOWFAKE_FAIL: requested image does not exist: %s\n' "$IMAGE" >&2
  exit 1
fi

printf '[flowfake-test] running private container %s\n' "$CONTAINER"
set +e
docker run \
  --name "$CONTAINER" \
  --network none \
  --privileged \
  --security-opt seccomp=unconfined \
  --env "FLOWFAKE_QOS_EMULATION=$QOS_EMULATION" \
  --env "FLOWFAKE_BULK_BYTES=${FLOWFAKE_BULK_BYTES:-1048576}" \
  --mount "type=bind,source=$RESULT_DIR,target=/results" \
  "$IMAGE" \
  2>&1 | tee "$RESULT_DIR/docker-run.log"
status=${PIPESTATUS[0]}
set -e

docker rm "$CONTAINER" >/dev/null 2>&1 || true
if [[ "$KEEP_IMAGE" -eq 0 && "$IMAGE_CREATED" -eq 1 ]]; then
  docker image rm "$IMAGE" >/dev/null 2>&1 || true
fi

case "$status" in
  0)
    printf '[flowfake-test] PASS\n'
    printf '[flowfake-test] JSON: %s\n' "$RESULT_DIR/report.json"
    printf '[flowfake-test] Markdown: %s\n' "$RESULT_DIR/report.md"
    ;;
  77)
    printf '[flowfake-test] SKIP: NFQUEUE/container capability unavailable\n' >&2
    printf '[flowfake-test] Report: %s\n' "$RESULT_DIR/report.md" >&2
    ;;
  *)
    printf '[flowfake-test] FAIL (container exit %s)\n' "$status" >&2
    if [[ -f "$RESULT_DIR/report.md" ]]; then
      printf '[flowfake-test] Report: %s\n' "$RESULT_DIR/report.md" >&2
    fi
    ;;
esac
exit "$status"
