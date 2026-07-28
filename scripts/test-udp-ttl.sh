#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(unset CDPATH; cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
ROUTER="${FLOWFAKE_HOST:-root@192.168.1.1}"
WAN_INTERFACE="${FLOWFAKE_WAN_INTERFACE:-}"
PYTHON="${FLOWFAKE_H3_PYTHON:-python3}"
URL=""
SERVER_IP=""
CLIENT_IP=""
BYTES="${FLOWFAKE_UDP_TTL_BYTES:-16777216}"
BLOCKS="${FLOWFAKE_UDP_TTL_BLOCKS:-4}"
PAUSE="${FLOWFAKE_UDP_TTL_PAUSE:-2}"
OUTPUT=""
TABLE=flowfake_udp_ttl
TEST_MARK_DEC=536870912
TEST_MARK_HEX=0x20000000
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=10)

usage() {
	cat <<'EOF'
Usage: scripts/test-udp-ttl.sh --url HTTPS_URL --server-ip IPv4 [options]

Runs balanced HTTP/3 measurements in four states: OFF, UDP TTL 3, UDP TTL 5,
and UDP TTL 7. A separate UDP-only flowfaked process binds queue 513; the
production UCI config, main daemon, TCP queue 512, and inet flowfake table are
never changed. Temporary nft rules match only one client, server, and UDP/443.

Options:
  --router USER@HOST   OpenWrt SSH target (default root@192.168.1.1)
  --wan-interface DEV  Expected WAN device (default: running FlowFake config)
  --client-ip IPv4     Source address (default: address on default interface)
  --python PATH        Python with aioquic 1.2.0 (default python3)
  --bytes N            Range bytes per request (default 16777216)
  --blocks N           Balanced four-trial blocks, 1..8 (default 4)
  --pause N            Seconds between trials, 0..60 (default 2)
  --output FILE        TSV output (default tests/results/udp-ttl-*.tsv)
EOF
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--url) URL="${2:-}"; shift 2 ;;
		--server-ip) SERVER_IP="${2:-}"; shift 2 ;;
		--router) ROUTER="${2:-}"; shift 2 ;;
		--wan-interface) WAN_INTERFACE="${2:-}"; shift 2 ;;
		--client-ip) CLIENT_IP="${2:-}"; shift 2 ;;
		--python) PYTHON="${2:-}"; shift 2 ;;
		--bytes) BYTES="${2:-}"; shift 2 ;;
		--blocks) BLOCKS="${2:-}"; shift 2 ;;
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
for value in "$BYTES" "$BLOCKS" "$PAUSE"; do
	case "$value" in
		''|*[!0-9]*) printf 'invalid numeric value: %s\n' "$value" >&2; exit 2 ;;
	esac
done
(( BYTES >= 1048576 && BYTES <= 536870912 )) || {
	printf '%s\n' '--bytes must be between 1 MiB and 512 MiB' >&2
	exit 2
}
(( BLOCKS >= 1 && BLOCKS <= 8 )) || {
	printf '%s\n' '--blocks must be between 1 and 8' >&2
	exit 2
}
(( PAUSE <= 60 )) || {
	printf '%s\n' '--pause must be no greater than 60 seconds' >&2
	exit 2
}
case "$WAN_INTERFACE" in
	''|*[!A-Za-z0-9_.:-]*)
		[[ -z "$WAN_INTERFACE" ]] || {
			printf '%s\n' '--wan-interface contains invalid characters' >&2
			exit 2
		}
		;;
esac

if [[ -z "$CLIENT_IP" ]]; then
	default_interface="$(route -n get default |
		awk '/interface:/ { print $2; exit }')"
	CLIENT_IP="$(ipconfig getifaddr "$default_interface")"
fi
case "$CLIENT_IP" in
	''|*[!0-9.]*) printf 'invalid client IPv4: %s\n' "$CLIENT_IP" >&2; exit 2 ;;
esac

"$PYTHON" - <<'PY'
import aioquic
if aioquic.__version__ != "1.2.0":
    raise SystemExit(f"aioquic 1.2.0 required, got {aioquic.__version__}")
PY

if [[ -z "$OUTPUT" ]]; then
	OUTPUT="$ROOT/tests/results/udp-ttl-$(date -u +%Y%m%dT%H%M%SZ).tsv"
fi
mkdir -p "$(dirname -- "$OUTPUT")"
ARTIFACT_DIR="${OUTPUT%.tsv}.d"
mkdir -p "$ARTIFACT_DIR"

RUN_NONCE="$(LC_ALL=C od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
case "$RUN_NONCE" in
	????????????????) ;;
	*) printf '%s\n' 'failed to generate run nonce' >&2; exit 1 ;;
esac
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$-$RUN_NONCE"
REMOTE_DIR="/tmp/flowfake-udp-ttl-$RUN_ID"
REMOTE_STATUS="/tmp/flowfake/udp-ttl-$RUN_ID.json"
REMOTE_LOCK="/tmp/flowfake-udp-ttl.lock"
TEST_TAG_DEC=$(( ($(printf '%s' "$RUN_ID" | cksum | awk '{print $1}') % 65534) + 1 ))
TEST_TAG_HEX="$(printf '0x%04x' "$TEST_TAG_DEC")"
MAIN_PID=""
UCI_HASH_BEFORE=""
CONFIG_HASH_BEFORE=""

remote_cleanup_once() {
	# All paths and identifiers are generated from fixed prefixes and RUN_ID.
	# shellcheck disable=SC2029
	ssh "${SSH_OPTS[@]}" "$ROUTER" \
		"FF_DIR='$REMOTE_DIR' FF_STATUS='$REMOTE_STATUS' FF_TABLE='$TABLE' FF_LOCK='$REMOTE_LOCK' FF_TOKEN='$RUN_ID' sh -s" <<'REMOTE'
set -eu
if [ ! -e "$FF_LOCK" ]; then
	[ ! -e "$FF_DIR" ]
	! nft list table inet "$FF_TABLE" >/dev/null 2>&1
	! awk '$1 == 513 { found=1 } END { exit !found }' \
		/proc/net/netfilter/nfnetlink_queue
	exit 0
fi
[ -r "$FF_LOCK/token" ]
[ "$(cat "$FF_LOCK/token")" = "$FF_TOKEN" ]
if [ -x "$FF_DIR/stop.sh" ]; then
	"$FF_DIR/stop.sh"
else
	! nft list table inet "$FF_TABLE" >/dev/null 2>&1
	! awk '$1 == 513 { found=1 } END { exit !found }' \
		/proc/net/netfilter/nfnetlink_queue
fi

if [ -r "$FF_DIR/watchdog-sleep.pid" ] && [ -r "$FF_DIR/watchdog.pid" ]; then
	watchdog="$(cat "$FF_DIR/watchdog.pid")"
	sleeper="$(cat "$FF_DIR/watchdog-sleep.pid")"
	case "$watchdog:$sleeper" in
		*[!0-9:]*|:|*:) ;;
		*)
			parent="$(awk '{ print $4; exit }' "/proc/$sleeper/stat" 2>/dev/null)"
			watchdog_cmd="$(tr '\000' ' ' <"/proc/$watchdog/cmdline" 2>/dev/null)"
			sleep_cmd="$(tr '\000' ' ' <"/proc/$sleeper/cmdline" 2>/dev/null)"
			if [ "$parent" = "$watchdog" ] &&
				printf '%s' "$watchdog_cmd" | grep -Fq "$FF_DIR/watchdog.sh" &&
				printf '%s' "$sleep_cmd" | grep -Fq 'sleep 900'; then
				kill "$sleeper" >/dev/null 2>&1
				kill "$watchdog" >/dev/null 2>&1
			fi
			;;
	esac
fi
busybox rm -f "$FF_DIR/config.json" "$FF_DIR/sidecar.log" \
	"$FF_DIR/sidecar.pid" "$FF_DIR/watchdog.pid" \
	"$FF_DIR/watchdog-sleep.pid" "$FF_DIR/watchdog.log" \
	"$FF_DIR/watchdog.sh" "$FF_DIR/stop.sh" "$FF_STATUS"
[ ! -e "$FF_DIR" ] || rmdir "$FF_DIR"
busybox rm -f "$FF_LOCK/token"
rmdir "$FF_LOCK"
! nft list table inet "$FF_TABLE" >/dev/null 2>&1
! awk '$1 == 513 { found=1 } END { exit !found }' \
	/proc/net/netfilter/nfnetlink_queue
REMOTE
}

remote_cleanup() {
	remote_cleanup_once >/dev/null 2>&1 || true
}

remote_cleanup_strict() {
	local attempt
	for attempt in 1 2 3; do
		if remote_cleanup_once; then
			return 0
		fi
		printf 'remote cleanup attempt %d failed\n' "$attempt" >&2
		sleep 1
	done
	printf '%s\n' 'remote cleanup failed after three attempts' >&2
	return 1
}

trap remote_cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# The values interpolated into the remote environment are validated IPv4,
# numeric, or fixed generated identifiers.
PREFLIGHT_FILE="$ARTIFACT_DIR/preflight.tsv"
# shellcheck disable=SC2029
ssh "${SSH_OPTS[@]}" "$ROUTER" \
	"FF_DIR='$REMOTE_DIR' FF_STATUS='$REMOTE_STATUS' FF_TABLE='$TABLE' FF_MARK_HEX='$TEST_MARK_HEX' FF_TAG='$TEST_TAG_DEC' FF_LOCK='$REMOTE_LOCK' FF_TOKEN='$RUN_ID' FF_WAN='$WAN_INTERFACE' sh -s" \
	>"$PREFLIGHT_FILE" <<'REMOTE'
set -eu
[ "$(uci -q get flowfake.udp.enabled)" = 0 ]
[ "$(uci -q get flowfake.tcp.enabled)" = 1 ]
runtime_interface="$(jsonfilter -i /var/run/flowfake/config.json -e '@.interface')"
[ -n "$runtime_interface" ]
[ -z "$FF_WAN" ] || [ "$runtime_interface" = "$FF_WAN" ]
[ "$(jsonfilter -i /var/run/flowfake/config.json -e '@.bypass_mark')" = 255 ]
[ "$(jsonfilter -i /var/run/flowfake/config.json -e '@.udp.enabled')" = false ]
[ "$(jsonfilter -i /var/run/flowfake/config.json -e '@.decoy_tag_v4')" != "$FF_TAG" ]
[ ! -e "$FF_DIR" ]
[ ! -e "$FF_STATUS" ]
[ ! -e "$FF_LOCK" ]
! nft list table inet "$FF_TABLE" >/dev/null 2>&1
! awk '$1 == 513 { found=1 } END { exit !found }' \
	/proc/net/netfilter/nfnetlink_queue
awk '$1 == 512 { found=1 } END { exit !found }' \
	/proc/net/netfilter/nfnetlink_queue
ruleset_json="$(nft -j list ruleset)"
queue_objects="$(printf '%s' "$ruleset_json" |
	jsonfilter -e '@.nftables[*].rule.expr[*].queue')"
queue_numbers="$(printf '%s' "$ruleset_json" |
	jsonfilter -e '@.nftables[*].rule.expr[*].queue.num')"
object_count="$(printf '%s\n' "$queue_objects" |
	awk 'NF { count++ } END { print count + 0 }')"
number_count="$(printf '%s\n' "$queue_numbers" |
	awk 'NF { count++ } END { print count + 0 }')"
[ "$object_count" = "$number_count" ]
if [ -n "$queue_numbers" ]; then
	printf '%s\n' "$queue_numbers" | while IFS= read -r number; do
		case "$number" in
			513|*[!0-9]*) exit 1 ;;
		esac
	done
fi
! nft list ruleset | grep -Fq "$FF_MARK_HEX"
! ip -4 rule show | grep -Fq "$FF_MARK_HEX"

main_pid="$(jsonfilter -i /var/run/flowfake/status.json -e '@.pid')"
case "$main_pid" in ''|*[!0-9]*) exit 1 ;; esac
main_cmd="$(tr '\000' ' ' <"/proc/$main_pid/cmdline")"
printf '%s' "$main_cmd" | grep -Fq '/var/run/flowfake/config.json'
uci_hash="$(sha256sum /etc/config/flowfake | awk '{ print $1 }')"
config_hash="$(sha256sum /var/run/flowfake/config.json | awk '{ print $1 }')"

umask 077
mkdir "$FF_LOCK"
if ! printf '%s\n' "$FF_TOKEN" >"$FF_LOCK/token"; then
	rmdir "$FF_LOCK"
	exit 1
fi
mkdir -p "$FF_DIR" /tmp/flowfake
cat >"$FF_DIR/stop.sh" <<EOF
#!/bin/sh
set -eu
nft delete table inet "$FF_TABLE" >/dev/null 2>&1 || true
if [ -r "$FF_DIR/sidecar.pid" ]; then
	pid="\$(cat "$FF_DIR/sidecar.pid")"
	case "\$pid" in
		''|*[!0-9]*) exit 1 ;;
	esac
	if [ -e "/proc/\$pid" ]; then
		cmd="\$(tr '\\000' ' ' <"/proc/\$pid/cmdline")"
		case "\$cmd" in
			*"$FF_DIR/config.json"*) ;;
			*) exit 1 ;;
		esac
		kill "\$pid" >/dev/null 2>&1 || true
		i=0
		while kill -0 "\$pid" >/dev/null 2>&1 && [ "\$i" -lt 5 ]; do
			sleep 1
			i=\$((i + 1))
		done
			if kill -0 "\$pid" >/dev/null 2>&1; then
				kill -9 "\$pid" >/dev/null 2>&1
			fi
			i=0
			while kill -0 "\$pid" >/dev/null 2>&1 && [ "\$i" -lt 5 ]; do
				sleep 1
				i=\$((i + 1))
			done
			! kill -0 "\$pid" >/dev/null 2>&1
		fi
	fi
busybox rm -f "$FF_DIR/config.json" "$FF_DIR/sidecar.log" \
	"$FF_DIR/sidecar.pid" "$FF_STATUS"
! nft list table inet "$FF_TABLE" >/dev/null 2>&1
! awk '\$1 == 513 { found=1 } END { exit !found }' \
	/proc/net/netfilter/nfnetlink_queue
EOF
chmod 700 "$FF_DIR/stop.sh"
cat >"$FF_DIR/watchdog.sh" <<EOF
#!/bin/sh
set -eu
sleep 900 &
sleeper=\$!
printf '%s\\n' "\$sleeper" >"$FF_DIR/watchdog-sleep.pid"
wait "\$sleeper" || exit 0
[ "\$(cat "$FF_LOCK/token")" = "$FF_TOKEN" ] || exit 0
"$FF_DIR/stop.sh"
if [ "\$(cat "$FF_LOCK/token")" = "$FF_TOKEN" ]; then
	busybox rm -f "$FF_DIR/config.json" "$FF_DIR/sidecar.log" \
		"$FF_DIR/sidecar.pid" "$FF_DIR/watchdog.pid" \
		"$FF_DIR/watchdog-sleep.pid" "$FF_DIR/watchdog.log" \
		"$FF_DIR/stop.sh" "$FF_STATUS"
	busybox rm -f "$FF_DIR/watchdog.sh"
	rmdir "$FF_DIR"
	busybox rm -f "$FF_LOCK/token"
	rmdir "$FF_LOCK"
fi
EOF
chmod 700 "$FF_DIR/watchdog.sh"
nohup "$FF_DIR/watchdog.sh" >"$FF_DIR/watchdog.log" 2>&1 &
watchdog=$!
printf '%s\n' "$watchdog" >"$FF_DIR/watchdog.pid"
i=0
while [ ! -r "$FF_DIR/watchdog-sleep.pid" ]; do
	kill -0 "$watchdog"
	i=$((i + 1))
	[ "$i" -lt 10 ]
	sleep 1
done
sleeper="$(cat "$FF_DIR/watchdog-sleep.pid")"
case "$watchdog:$sleeper" in
	*[!0-9:]*|:|*:) exit 1 ;;
esac
[ "$(awk '{ print $4; exit }' "/proc/$sleeper/stat")" = "$watchdog" ]
watchdog_cmd="$(tr '\000' ' ' <"/proc/$watchdog/cmdline")"
sleep_cmd="$(tr '\000' ' ' <"/proc/$sleeper/cmdline")"
printf '%s' "$watchdog_cmd" | grep -Fq "$FF_DIR/watchdog.sh"
printf '%s' "$sleep_cmd" | grep -Fq 'sleep 900'
printf '%s\t%s\t%s\t%s\n' \
	"$main_pid" "$uci_hash" "$config_hash" "$runtime_interface"
REMOTE
IFS=$'\t' read -r MAIN_PID UCI_HASH_BEFORE CONFIG_HASH_BEFORE \
	RESOLVED_WAN_INTERFACE <"$PREFLIGHT_FILE"
case "$MAIN_PID" in ''|*[!0-9]*) printf '%s\n' 'invalid remote preflight' >&2; exit 1 ;; esac
if [[ -z "$WAN_INTERFACE" ]]; then
	WAN_INTERFACE="$RESOLVED_WAN_INTERFACE"
fi
case "$WAN_INTERFACE" in
	''|*[!A-Za-z0-9_.:-]*)
		printf '%s\n' 'invalid WAN interface returned by router' >&2
		exit 1
		;;
esac

remote_quiesce() {
	# shellcheck disable=SC2029
	ssh "${SSH_OPTS[@]}" "$ROUTER" \
		"FF_DIR='$REMOTE_DIR' FF_LOCK='$REMOTE_LOCK' FF_TOKEN='$RUN_ID' sh -s" <<'REMOTE'
set -eu
[ "$(cat "$FF_LOCK/token")" = "$FF_TOKEN" ]
"$FF_DIR/stop.sh"
! awk '$1 == 513 { found=1 } END { exit !found }' \
	/proc/net/netfilter/nfnetlink_queue
REMOTE
}

start_state() {
	local state="$1"
	local ttl=0
	[[ "$state" == off ]] || ttl="$state"
	# shellcheck disable=SC2029
	ssh "${SSH_OPTS[@]}" "$ROUTER" \
		"FF_DIR='$REMOTE_DIR' FF_STATUS='$REMOTE_STATUS' FF_TABLE='$TABLE' FF_MARK_DEC='$TEST_MARK_DEC' FF_MARK_HEX='$TEST_MARK_HEX' FF_TAG='$TEST_TAG_DEC' FF_TAG_HEX='$TEST_TAG_HEX' FF_CLIENT='$CLIENT_IP' FF_SERVER='$SERVER_IP' FF_TTL='$ttl' FF_WAN='$WAN_INTERFACE' FF_LOCK='$REMOTE_LOCK' FF_TOKEN='$RUN_ID' sh -s" <<'REMOTE'
set -eu
[ "$(cat "$FF_LOCK/token")" = "$FF_TOKEN" ]
"$FF_DIR/stop.sh"

if [ "$FF_TTL" != 0 ]; then
	cat >"$FF_DIR/config.json" <<EOF
{
  "interface": "$FF_WAN",
  "ipv6": false,
  "mark": $FF_MARK_DEC,
  "bypass_mark": 255,
  "decoy_tag_v4": $FF_TAG,
  "decoy_tag_v6": 703710,
  "status_file": "$FF_STATUS",
  "log_level": "info",
  "tcp": {"enabled": false},
  "udp": {
    "enabled": true,
    "inbound": false,
    "outbound": true,
    "ports": "443",
    "ttl": $FF_TTL,
    "dynamic_ttl": false,
    "dynamic_percent": 50,
    "repeat": 2,
    "queue": 513,
    "packet_limit": 1,
    "payload_type": "sip",
    "sip_uri": "sip:probe@example.net"
  }
}
EOF
	chmod 600 "$FF_DIR/config.json"
	/usr/sbin/flowfaked -config "$FF_DIR/config.json" -check >/dev/null
	nohup /usr/sbin/flowfaked -config "$FF_DIR/config.json" \
		>"$FF_DIR/sidecar.log" 2>&1 &
	pid=$!
	printf '%s\n' "$pid" >"$FF_DIR/sidecar.pid"
	i=0
	while ! awk '$1 == 513 { found=1 } END { exit !found }' \
		/proc/net/netfilter/nfnetlink_queue; do
		kill -0 "$pid"
		i=$((i + 1))
		[ "$i" -lt 10 ]
		sleep 1
	done
	cmd="$(tr '\000' ' ' <"/proc/$pid/cmdline")"
	printf '%s' "$cmd" | grep -Fq "$FF_DIR/config.json"
fi

if [ "$FF_TTL" = 0 ]; then
	nft -f - <<EOF
add table inet $FF_TABLE
add chain inet $FF_TABLE prerouting { type filter hook prerouting priority -302; policy accept; }
add chain inet $FF_TABLE reply { type filter hook prerouting priority -199; policy accept; }
add chain inet $FF_TABLE postrouting { type filter hook postrouting priority 102; policy accept; }
add rule inet $FF_TABLE prerouting iifname "br-lan" ip saddr $FF_CLIENT ip daddr $FF_SERVER udp dport 443 meta mark set 0xff counter comment "flowfake UDP TTL direct"
add rule inet $FF_TABLE reply iifname "$FF_WAN" ip saddr $FF_SERVER udp sport 443 ct direction reply ct original ip saddr $FF_CLIENT ct original ip daddr $FF_SERVER ct original proto-dst 443 counter comment "flowfake UDP TTL reply"
add rule inet $FF_TABLE postrouting oifname "$FF_WAN" ip daddr $FF_SERVER udp dport 443 counter comment "flowfake UDP TTL real WAN"
EOF
else
	nft -f - <<EOF
add table inet $FF_TABLE
add set inet $FF_TABLE icmp_sources { type ipv4_addr; flags dynamic,timeout; timeout 30m; }
add chain inet $FF_TABLE prerouting { type filter hook prerouting priority -302; policy accept; }
add chain inet $FF_TABLE reply { type filter hook prerouting priority -199; policy accept; }
add chain inet $FF_TABLE output { type filter hook output priority -302; policy accept; }
add chain inet $FF_TABLE postrouting { type filter hook postrouting priority 102; policy accept; }
add rule inet $FF_TABLE prerouting iifname "$FF_WAN" ip protocol icmp icmp type { destination-unreachable, time-exceeded, parameter-problem } @th,64,8 & 0xf0 == 0x40 @th,96,16 $FF_TAG_HEX update @icmp_sources { ip saddr timeout 30m } counter drop comment "flowfake UDP TTL ICMP guard"
add rule inet $FF_TABLE prerouting iifname "br-lan" ip saddr $FF_CLIENT ip daddr $FF_SERVER udp dport 443 meta mark set 0xff counter comment "flowfake UDP TTL direct"
add rule inet $FF_TABLE reply iifname "$FF_WAN" ip saddr $FF_SERVER udp sport 443 ct direction reply ct original ip saddr $FF_CLIENT ct original ip daddr $FF_SERVER ct original proto-dst 443 counter comment "flowfake UDP TTL reply"
add rule inet $FF_TABLE output meta mark $FF_MARK_HEX meta nfproto ipv4 ip daddr $FF_SERVER udp dport 443 ip ttl $FF_TTL counter notrack meta mark set 0xff return comment "flowfake UDP TTL exact decoy"
add rule inet $FF_TABLE output meta mark $FF_MARK_HEX counter drop comment "flowfake UDP TTL fail closed"
add rule inet $FF_TABLE postrouting ct state untracked return
add rule inet $FF_TABLE postrouting meta mark $FF_MARK_HEX return
add rule inet $FF_TABLE postrouting oifname "$FF_WAN" ip daddr $FF_SERVER udp dport 443 counter comment "flowfake UDP TTL real WAN"
add rule inet $FF_TABLE postrouting iifname "br-lan" oifname "$FF_WAN" ct direction original ct original ip saddr $FF_CLIENT ip daddr $FF_SERVER udp dport 443 meta mark 0xff ct original packets <= 1 counter queue flags bypass to 513 comment "flowfake UDP TTL queue"
EOF
fi
nft list table inet "$FF_TABLE" >/dev/null
REMOTE
}

printf 'block\ttrial\tstate\tttl\thttp_status\talpn\tbytes\thandshake_seconds\tdownload_seconds\tmbps\tlocal_port\tdirect_packets\treply_packets\twan_packets\tqueue_packets\tdecoy_packets\tfail_closed_packets\ticmp_packets\ticmp_sources\tqueued\tmatched\tinjected\taccepted\terrors\n' >"$OUTPUT"

sequences=(
	"off 3 7 5"
	"3 5 off 7"
	"5 7 3 off"
	"7 off 5 3"
)
trial=0
for ((block = 1; block <= BLOCKS; block++)); do
	sequence="${sequences[$(((block - 1) % 4))]}"
	for state in $sequence; do
		trial=$((trial + 1))
		start_state "$state"
		sleep 1

		nonce="$(date -u +%s)-$RUN_ID-$trial-$RANDOM"
		separator='?'
		[[ "$URL" == *'?'* ]] && separator='&'
		prefix="$(printf '%03d-%s' "$trial" "$state")"
		h3_file="$ARTIFACT_DIR/$prefix-h3.json"
		status_file="$ARTIFACT_DIR/$prefix-sidecar.json"
		nft_file="$ARTIFACT_DIR/$prefix-nft.json"

		"$PYTHON" "$ROOT/scripts/h3-download.py" \
			--url "${URL}${separator}flowfake_udp_ttl=${nonce}" \
			--server-ip "$SERVER_IP" --bytes "$BYTES" --timeout 300 \
			>"$h3_file"
		sleep 1
		if [[ "$state" == off ]]; then
			printf '{}\n' >"$status_file"
		else
			# shellcheck disable=SC2029
			ssh "${SSH_OPTS[@]}" "$ROUTER" "cat '$REMOTE_STATUS'" >"$status_file"
		fi
		# shellcheck disable=SC2029
		ssh "${SSH_OPTS[@]}" "$ROUTER" \
			"nft -j list table inet '$TABLE'" >"$nft_file"

		"$PYTHON" - "$block" "$trial" "$state" "$BYTES" \
			"$h3_file" "$status_file" "$nft_file" "$OUTPUT" <<'PY'
import csv
import json
import sys

block, trial, state, expected_bytes = sys.argv[1:5]
h3_path, status_path, nft_path, output_path = sys.argv[5:9]
with open(h3_path, encoding="utf-8") as handle:
    h3 = json.load(handle)
with open(status_path, encoding="utf-8") as handle:
    status = json.load(handle)
with open(nft_path, encoding="utf-8") as handle:
    nft = json.load(handle)

def packets(comment):
    for item in nft.get("nftables", []):
        rule = item.get("rule")
        if not rule or rule.get("comment") != comment:
            continue
        for expression in rule.get("expr", []):
            if "counter" in expression:
                return int(expression["counter"].get("packets", 0))
    return 0

sources = []
for item in nft.get("nftables", []):
    value = item.get("set")
    if value and value.get("name") == "icmp_sources":
        for element in value.get("elem", []):
            address = element
            if isinstance(address, dict) and "elem" in address:
                address = address["elem"]
            if isinstance(address, dict) and "val" in address:
                address = address["val"]
            if isinstance(address, str):
                sources.append(address)

udp = status.get("protocols", {}).get("udp", {})
counters = {
    key: int(udp.get(key, 0))
    for key in ("queued", "matched", "injected", "accepted", "errors")
}
row = {
    "block": int(block),
    "trial": int(trial),
    "state": "off" if state == "off" else f"ttl{state}",
    "ttl": 0 if state == "off" else int(state),
    "http_status": int(h3["http_status"]),
    "alpn": h3["alpn"],
    "bytes": int(h3["body_bytes"]),
    "handshake_seconds": float(h3["handshake_seconds"]),
    "download_seconds": float(h3["download_seconds"]),
    "mbps": float(h3["mbps"]),
    "local_port": int(h3["local_port"]),
    "direct_packets": packets("flowfake UDP TTL direct"),
    "reply_packets": packets("flowfake UDP TTL reply"),
    "wan_packets": packets("flowfake UDP TTL real WAN"),
    "queue_packets": packets("flowfake UDP TTL queue"),
    "decoy_packets": packets("flowfake UDP TTL exact decoy"),
    "fail_closed_packets": packets("flowfake UDP TTL fail closed"),
    "icmp_packets": packets("flowfake UDP TTL ICMP guard"),
    "icmp_sources": ",".join(sorted(set(sources))),
    **counters,
}
if row["http_status"] != 206 or row["alpn"] not in ("h3", "h3-29"):
    raise SystemExit(f"HTTP/3 validation failed: {row}")
if row["bytes"] != int(expected_bytes):
    raise SystemExit(f"byte count mismatch: {row}")
if min(row["direct_packets"], row["reply_packets"], row["wan_packets"]) <= 0:
    raise SystemExit(f"scoped path counters did not increase: {row}")
if state == "off":
    if any(row[key] for key in (
        "queue_packets", "decoy_packets", "fail_closed_packets",
        "queued", "matched", "injected", "accepted", "errors",
    )):
        raise SystemExit(f"OFF isolation failed: {row}")
else:
    expected = {
        "decoy_packets": 2,
        "fail_closed_packets": 0,
        "matched": 1,
        "injected": 2,
        "errors": 0,
    }
    for key, value in expected.items():
        if row[key] != value:
            raise SystemExit(f"{key}={row[key]}, expected {value}: {row}")
    if row["queue_packets"] < 1:
        raise SystemExit(f"no packet was queued: {row}")
    if row["queued"] != row["queue_packets"]:
        raise SystemExit(f"daemon/nft queue count mismatch: {row}")
    if row["accepted"] != row["queued"]:
        raise SystemExit(f"not every queued packet was accepted: {row}")

with open(output_path, "a", newline="", encoding="utf-8") as handle:
    writer = csv.DictWriter(handle, fieldnames=row.keys(), delimiter="\t")
    writer.writerow(row)
print(
    f"block={row['block']} trial={row['trial']} state={row['state']} "
    f"mbps={row['mbps']:.3f} injected={row['injected']} "
    f"icmp={row['icmp_packets']}"
)
PY
		remote_quiesce
		sleep "$PAUSE"
	done
done

remote_cleanup_strict

FINAL_STATE_FILE="$ARTIFACT_DIR/final-state.txt"
# shellcheck disable=SC2029
ssh "${SSH_OPTS[@]}" "$ROUTER" \
	"FF_TABLE='$TABLE' FF_MAIN_PID='$MAIN_PID' FF_UCI_HASH='$UCI_HASH_BEFORE' FF_CONFIG_HASH='$CONFIG_HASH_BEFORE' FF_DIR='$REMOTE_DIR' FF_LOCK='$REMOTE_LOCK' sh -s" \
	>"$FINAL_STATE_FILE" <<'REMOTE'
set -eu
[ "$(sha256sum /etc/config/flowfake | awk '{ print $1 }')" = "$FF_UCI_HASH" ]
[ "$(sha256sum /var/run/flowfake/config.json | awk '{ print $1 }')" = "$FF_CONFIG_HASH" ]
[ "$(uci -q get flowfake.udp.enabled)" = 0 ]
[ -e "/proc/$FF_MAIN_PID" ]
main_cmd="$(tr '\000' ' ' <"/proc/$FF_MAIN_PID/cmdline")"
printf '%s' "$main_cmd" | grep -Fq '/var/run/flowfake/config.json'
[ "$(pidof flowfaked)" = "$FF_MAIN_PID" ]
awk '$1 == 512 { found=1 } END { exit !found }' \
	/proc/net/netfilter/nfnetlink_queue
! awk '$1 == 513 { found=1 } END { exit !found }' \
	/proc/net/netfilter/nfnetlink_queue
! nft list table inet "$FF_TABLE" >/dev/null 2>&1
nft list table inet flowfake >/dev/null
[ ! -e "$FF_DIR" ]
[ ! -e "$FF_LOCK" ]
status="$(/usr/libexec/flowfake-status)"
[ "$(printf '%s' "$status" | jsonfilter -e '@.running')" = true ]
[ "$(printf '%s' "$status" | jsonfilter -e '@.tcp_queue_bound')" = true ]
[ "$(printf '%s' "$status" | jsonfilter -e '@.udp_queue_bound')" = false ]
[ "$(printf '%s' "$status" | jsonfilter -e '@.tcp.errors')" = 0 ]
[ "$(printf '%s' "$status" | jsonfilter -e '@.udp.errors')" = 0 ]
printf 'main_pid=%s udp_enabled=0 queue512=bound queue513=free temp_table=absent\n' "$FF_MAIN_PID"
REMOTE
cat "$FINAL_STATE_FILE"
trap - EXIT HUP INT TERM

"$PYTHON" - "$OUTPUT" <<'PY'
import csv
import json
import math
import random
import statistics
import sys

with open(sys.argv[1], newline="", encoding="utf-8") as handle:
    rows = list(csv.DictReader(handle, delimiter="\t"))
states = ("off", "ttl3", "ttl5", "ttl7")
values = {
    state: [float(row["mbps"]) for row in rows if row["state"] == state]
    for state in states
}

def summary(samples):
    if len(samples) == 1:
        q1 = q3 = samples[0]
    else:
        q1, _, q3 = statistics.quantiles(
            samples, n=4, method="inclusive"
        )
    return {
        "median_mbps": statistics.median(samples),
        "q1_mbps": q1,
        "q3_mbps": q3,
    }

result = {"states": {state: summary(values[state]) for state in states}}
rng = random.Random(20260727)
comparisons = {}
for state in states[1:]:
    ratios = []
    for block in sorted({int(row["block"]) for row in rows}):
        block_rows = [row for row in rows if int(row["block"]) == block]
        speeds = {row["state"]: float(row["mbps"]) for row in block_rows}
        ratios.append(speeds[state] / speeds["off"])
    boot = []
    for _ in range(10000):
        sample = [rng.choice(ratios) for _ in ratios]
        boot.append(math.exp(statistics.mean(math.log(value) for value in sample)))
    boot.sort()
    geomean = math.exp(statistics.mean(math.log(value) for value in ratios))
    comparisons[state] = {
        "ratios_to_off": ratios,
        "wins": sum(value > 1 for value in ratios),
        "blocks": len(ratios),
        "median_gain_percent": (statistics.median(ratios) - 1) * 100,
        "geomean_gain_percent": (geomean - 1) * 100,
        "geomean_ratio_ci95": [boot[250], boot[9750]],
    }
result["comparisons"] = comparisons
print(json.dumps(result, ensure_ascii=False, indent=2))
print(f"results={sys.argv[1]}")
PY
