#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(unset CDPATH; cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
ROUTER="${FLOWFAKE_HOST:-root@192.168.1.1}"
URL=""
SERVER_IP=""
CLIENT_IP=""
BYTES="${FLOWFAKE_DOWNLOAD_BYTES:-67108864}"
PAIRS="${FLOWFAKE_DOWNLOAD_PAIRS:-4}"
PAUSE="${FLOWFAKE_DOWNLOAD_PAUSE:-3}"
OUTPUT=""
TABLE=flowfake_download_ab
AB_OFF=/var/run/flowfake/ab.off
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=10)

usage() {
	cat <<'EOF'
Usage: scripts/test-download-ab.sh --url HTTPS_URL --server-ip IPv4 [options]

Runs paired HTTP download measurements through an OpenWrt FlowFake router.
Each odd pair is OFF->ON and each even pair is ON->OFF. The script forces
HTTP/1.1, a new TCP connection, an exact server IP, and a temporary Passwall
bypass mark scoped to this client/server/port. FlowFake is restored ON and all
temporary nft/runtime state is removed on every exit path.

Options:
  --router USER@HOST   OpenWrt SSH target (default root@192.168.1.1)
  --client-ip IPv4     Source address (default: address on default interface)
  --bytes N            Range bytes per download (default 67108864)
  --pairs N            Number of OFF/ON pairs (default 4)
  --pause N            Seconds between downloads (default 3)
  --output FILE        TSV result path (default tests/results/download-ab-*.tsv)
EOF
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--url) URL="${2:-}"; shift 2 ;;
		--server-ip) SERVER_IP="${2:-}"; shift 2 ;;
		--router) ROUTER="${2:-}"; shift 2 ;;
		--client-ip) CLIENT_IP="${2:-}"; shift 2 ;;
		--bytes) BYTES="${2:-}"; shift 2 ;;
		--pairs) PAIRS="${2:-}"; shift 2 ;;
		--pause) PAUSE="${2:-}"; shift 2 ;;
		--output) OUTPUT="${2:-}"; shift 2 ;;
		-h|--help) usage; exit 0 ;;
		*) printf 'unknown option: %s\n' "$1" >&2; usage >&2; exit 2 ;;
	esac
done

[[ "$URL" =~ ^https://([^/:]+)(/.*)?$ ]] || {
	printf '%s\n' '--url must be an HTTPS URL without an explicit port' >&2
	exit 2
}
HOSTNAME="${BASH_REMATCH[1]}"
case "$SERVER_IP" in
	''|*[!0-9.]*) printf '%s\n' '--server-ip must be IPv4' >&2; exit 2 ;;
esac
for value in "$BYTES" "$PAIRS" "$PAUSE"; do
	case "$value" in
		''|*[!0-9]*) printf 'invalid numeric value: %s\n' "$value" >&2; exit 2 ;;
	esac
done
(( BYTES >= 1048576 && BYTES <= 1073741824 )) || {
	printf '%s\n' '--bytes must be between 1 MiB and 1 GiB' >&2
	exit 2
}
(( PAIRS >= 1 && PAIRS <= 12 )) || {
	printf '%s\n' '--pairs must be between 1 and 12' >&2
	exit 2
}
(( PAUSE <= 60 )) || {
	printf '%s\n' '--pause must be no greater than 60 seconds' >&2
	exit 2
}

if [[ -z "$CLIENT_IP" ]]; then
	default_interface="$(route -n get default |
		awk '/interface:/ { print $2; exit }')"
	CLIENT_IP="$(ipconfig getifaddr "$default_interface")"
fi
case "$CLIENT_IP" in
	''|*[!0-9.]*) printf 'invalid client IPv4: %s\n' "$CLIENT_IP" >&2; exit 2 ;;
esac

if [[ -z "$OUTPUT" ]]; then
	OUTPUT="$ROOT/tests/results/download-ab-$(date -u +%Y%m%dT%H%M%SZ).tsv"
fi
mkdir -p "$(dirname -- "$OUTPUT")"

remote_cleanup() {
	# The runtime path and table name are fixed local constants.
	# shellcheck disable=SC2029
	ssh "${SSH_OPTS[@]}" "$ROUTER" "
		busybox rm -f '$AB_OFF'
		/usr/libexec/flowfake-firewall apply >/dev/null 2>&1 || true
		nft delete table inet '$TABLE' >/dev/null 2>&1 || true
	" >/dev/null 2>&1 || true
}
trap remote_cleanup EXIT HUP INT TERM

# The three values are constrained to IPv4/name-safe strings above.
# shellcheck disable=SC2029
ssh "${SSH_OPTS[@]}" "$ROUTER" \
	"FLOWFAKE_CLIENT='$CLIENT_IP' FLOWFAKE_SERVER='$SERVER_IP' FLOWFAKE_TABLE='$TABLE' sh -s" <<'REMOTE'
set -eu
status="$(/usr/libexec/flowfake-status)"
printf '%s\n' "$status" | jsonfilter -e '@.running' | grep -qx true
printf '%s\n' "$status" | jsonfilter -e '@.tcp_queue_bound' | grep -qx true
[ "$(uci -q get flowfake.tcp.enabled)" = 1 ]
case ",$(uci -q get flowfake.tcp.ports)," in
	*,443,*|*,443-443,*) ;;
	*) printf '%s\n' 'FlowFake TCP ports do not include 443' >&2; exit 1 ;;
esac
bypass_mark="$(jsonfilter -i /var/run/flowfake/config.json -e '@.bypass_mark')"
nft delete table inet "$FLOWFAKE_TABLE" >/dev/null 2>&1 || true
nft -f - <<EOF
add table inet $FLOWFAKE_TABLE
add chain inet $FLOWFAKE_TABLE prerouting { type filter hook prerouting priority -302; policy accept; }
add rule inet $FLOWFAKE_TABLE prerouting iifname "br-lan" ip saddr $FLOWFAKE_CLIENT ip daddr $FLOWFAKE_SERVER tcp dport 443 meta mark set $bypass_mark counter comment "flowfake paired download direct path"
EOF
REMOTE

set_state() {
	local state="$1"
	if [[ "$state" == off ]]; then
		# AB_OFF is a fixed runtime path.
		# shellcheck disable=SC2029
		ssh "${SSH_OPTS[@]}" "$ROUTER" "
			touch '$AB_OFF'
			/usr/libexec/flowfake-firewall remove
			! nft list table inet flowfake >/dev/null 2>&1
		"
	else
		# AB_OFF is a fixed runtime path.
		# shellcheck disable=SC2029
		ssh "${SSH_OPTS[@]}" "$ROUTER" "
			busybox rm -f '$AB_OFF'
			/usr/libexec/flowfake-firewall apply
			nft list table inet flowfake >/dev/null
		"
	fi
}

counter() {
	ssh "${SSH_OPTS[@]}" "$ROUTER" \
		"/usr/libexec/flowfake-status | jsonfilter -e '@.tcp.injected'"
}

printf 'pair\torder\tstate\thttp_code\tbytes\tseconds\tbytes_per_second\tmbps\tremote_ip\tinjected_before\tinjected_after\tinjected_delta\n' >"$OUTPUT"
run_index=0
range_end=$((BYTES - 1))
for ((pair = 1; pair <= PAIRS; pair++)); do
	if (( pair % 2 == 1 )); then states=(off on); else states=(on off); fi
	for state in "${states[@]}"; do
		run_index=$((run_index + 1))
		set_state "$state"
		sleep 1
		before="$(counter)"
		nonce="$(date -u +%s)-$pair-$run_index-$RANDOM"
		separator='?'
		[[ "$URL" == *'?'* ]] && separator='&'
		metrics="$(
			curl --fail --silent --show-error --noproxy '*' \
				--interface "$CLIENT_IP" -4 --http1.1 \
				--resolve "$HOSTNAME:443:$SERVER_IP" \
				--connect-timeout 10 --max-time 300 \
				-H 'Accept-Encoding: identity' \
				-H 'Connection: close' \
				-H "Range: bytes=0-$range_end" \
				-o /dev/null \
				-w $'%{http_code}\t%{size_download}\t%{time_total}\t%{speed_download}\t%{remote_ip}' \
				"${URL}${separator}flowfake_ab=${nonce}"
		)"
		IFS=$'\t' read -r code size seconds speed remote_ip <<<"$metrics"
		[[ "$code" == 206 && "$size" == "$BYTES" && "$remote_ip" == "$SERVER_IP" ]] || {
			printf 'unexpected response: %s\n' "$metrics" >&2
			exit 1
		}
		after="$(counter)"
		delta=$((after - before))
		mbps="$(awk -v speed="$speed" 'BEGIN { printf "%.3f", speed * 8 / 1000000 }')"
		printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
			"$pair" "$run_index" "$state" "$code" "$size" "$seconds" \
			"$speed" "$mbps" "$remote_ip" "$before" "$after" "$delta" |
			tee -a "$OUTPUT"
		sleep "$PAUSE"
	done
done

remote_cleanup
trap - EXIT HUP INT TERM

python3 - "$OUTPUT" <<'PY'
import csv
import json
import math
import random
import statistics
import sys

path = sys.argv[1]
with open(path, newline="", encoding="utf-8") as handle:
    rows = list(csv.DictReader(handle, delimiter="\t"))

by_state = {
    state: [float(row["mbps"]) for row in rows if row["state"] == state]
    for state in ("off", "on")
}
pairs = []
for pair in sorted({int(row["pair"]) for row in rows}):
    group = [row for row in rows if int(row["pair"]) == pair]
    values = {row["state"]: float(row["mbps"]) for row in group}
    pairs.append(values["on"] / values["off"])

def summary(values):
    if len(values) == 1:
        return {
            "median_mbps": values[0],
            "q1_mbps": values[0],
            "q3_mbps": values[0],
        }
    quartiles = statistics.quantiles(values, n=4, method="inclusive")
    return {
        "median_mbps": statistics.median(values),
        "q1_mbps": quartiles[0],
        "q3_mbps": quartiles[2],
    }

rng = random.Random(20260727)
boot = []
for _ in range(10000):
    sample = [rng.choice(pairs) for _ in pairs]
    boot.append(math.exp(statistics.mean(math.log(value) for value in sample)))
boot.sort()
geomean = math.exp(statistics.mean(math.log(value) for value in pairs))
result = {
    "off": summary(by_state["off"]),
    "on": summary(by_state["on"]),
    "paired_ratios": pairs,
    "on_wins": sum(value > 1 for value in pairs),
    "pairs": len(pairs),
    "paired_median_gain_percent": (statistics.median(pairs) - 1) * 100,
    "paired_geomean_gain_percent": (geomean - 1) * 100,
    "paired_geomean_ratio_ci95": [
        boot[int(len(boot) * 0.025)],
        boot[int(len(boot) * 0.975)],
    ],
}
print(json.dumps(result, ensure_ascii=False, indent=2))
print(f"results={path}")
PY
