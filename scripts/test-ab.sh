#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

# The packet-level test is always OFF then ON. This wrapper additionally turns
# on a clearly-labelled deterministic classifier: OFF stays at 2 Mbit/s; ON is
# promoted after the observer sees speedtest.example.com. It models the user's
# hypothesis but deliberately makes no claim about a real ISP.
export FLOWFAKE_QOS_EMULATION=1
export FLOWFAKE_BULK_BYTES="${FLOWFAKE_BULK_BYTES:-1048576}"

exec "$SCRIPT_DIR/test-netns.sh" --qos-emulation "$@"
