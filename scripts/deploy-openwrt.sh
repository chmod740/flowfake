#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(unset CDPATH; cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
HOST="${FLOWFAKE_HOST:-root@192.168.1.1}"
PACKAGE=""
ENABLE=0
ROLLBACK_SECONDS="${FLOWFAKE_ROLLBACK_SECONDS:-180}"
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15)

usage() {
	cat <<'EOF'
Usage: scripts/deploy-openwrt.sh [--host root@router] [--package FILE] [--enable]

Installs a tested FlowFake IPK with an isolated backup and a timed fail-safe.
Without --enable, the package and LuCI page are installed but packet injection
stays disabled. The fail-safe disables FlowFake; it never restores/flashes the
router's complete nftables ruleset.
EOF
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--host)
			[[ $# -ge 2 ]] || { printf '%s\n' '--host needs a value' >&2; exit 2; }
			HOST="$2"
			shift 2
			;;
		--package)
			[[ $# -ge 2 ]] || { printf '%s\n' '--package needs a value' >&2; exit 2; }
			PACKAGE="$2"
			shift 2
			;;
		--enable)
			ENABLE=1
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

case "$ROLLBACK_SECONDS" in
	''|*[!0-9]*)
		printf 'invalid FLOWFAKE_ROLLBACK_SECONDS=%s\n' "$ROLLBACK_SECONDS" >&2
		exit 2
		;;
esac
if (( ROLLBACK_SECONDS < 60 || ROLLBACK_SECONDS > 1800 )); then
	printf '%s\n' 'rollback timeout must be between 60 and 1800 seconds' >&2
	exit 2
fi

if [[ -z "$PACKAGE" ]]; then
	PACKAGE="$(find "$ROOT/dist/openwrt" -maxdepth 1 -type f \
		-name 'flowfake_*_x86_64.ipk' -print 2>/dev/null | sort | tail -n 1)"
	[[ -n "$PACKAGE" ]] || {
		printf '%s\n' 'no x86_64 IPK found; run scripts/package-openwrt.sh' >&2
		exit 2
	}
fi
[[ -f "$PACKAGE" ]] || {
	printf 'package not found: %s\n' "$PACKAGE" >&2
	exit 2
}

package_sha256="$(shasum -a 256 "$PACKAGE" | awk '{print $1}')"
case "$package_sha256" in
	????????????????????????????????????????????????????????????????) ;;
	*)
		printf 'could not calculate a valid SHA-256 for %s\n' "$PACKAGE" >&2
		exit 1
		;;
esac
package_control="$(
	tar -xOzf "$PACKAGE" ./control.tar.gz |
		tar -xOzf - ./control
)"
[[ "$(printf '%s\n' "$package_control" |
	awk -F': ' '$1 == "Package" { print $2 }')" == flowfake ]] || {
	printf '%s\n' 'package control metadata has an unexpected Package field' >&2
	exit 1
}
[[ "$(printf '%s\n' "$package_control" |
	awk -F': ' '$1 == "Architecture" { print $2 }')" == x86_64 ]] || {
	printf '%s\n' 'package control metadata is not x86_64' >&2
	exit 1
}
printf 'package=%s sha256=%s\n' "$PACKAGE" "$package_sha256"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
remote_package="/tmp/flowfake-$stamp.ipk"
backup="/root/flowfake-backup-$stamp"
token="/tmp/flowfake-rollout-$stamp.token"

printf '%s\n' '==> production preflight (read-only)'
preflight="$(
	ssh "${SSH_OPTS[@]}" "$HOST" '
		. /etc/openwrt_release
		printf "%s|%s|%s|%s\n" "$DISTRIB_RELEASE" "$(uname -m)" \
			"$(uname -r)" "$(df -k /overlay | awk "NR==2 {print \$4}")"
		command -v nft >/dev/null
		command -v opkg >/dev/null
		command -v sha256sum >/dev/null
	'
)"
IFS='|' read -r release machine kernel free_kb <<<"$preflight"
[[ "$release" == 24.10.* ]] || {
	printf 'unsupported production OpenWrt release: %s\n' "$release" >&2
	exit 1
}
[[ "$machine" == x86_64 ]] || {
	printf 'package/target architecture mismatch: %s\n' "$machine" >&2
	exit 1
}
(( free_kb >= 16384 )) || {
	printf 'not enough /overlay space: %s KiB\n' "$free_kb" >&2
	exit 1
}
printf 'release=%s kernel=%s arch=%s free=%s KiB\n' \
	"$release" "$kernel" "$machine" "$free_kb"

printf '%s\n' '==> upload package'
scp "${SSH_OPTS[@]}" "$PACKAGE" "$HOST:$remote_package"

printf '%s\n' '==> backup, install and health-check'
# Values below are locally generated integers and fixed /tmp or /root paths.
# shellcheck disable=SC2029
ssh "${SSH_OPTS[@]}" "$HOST" \
	"FLOWFAKE_STAMP='$stamp' FLOWFAKE_PACKAGE='$remote_package' FLOWFAKE_SHA256='$package_sha256' FLOWFAKE_BACKUP='$backup' FLOWFAKE_TOKEN='$token' FLOWFAKE_ENABLE='$ENABLE' FLOWFAKE_ROLLBACK='$ROLLBACK_SECONDS' sh -s" <<'REMOTE'
set -eu

success=0
rollback_now() {
	/etc/init.d/flowfake stop >/dev/null 2>&1 || true
	uci -q set flowfake.main.enabled='0' >/dev/null 2>&1 || true
	uci -q commit flowfake >/dev/null 2>&1 || true
	nft delete table inet flowfake >/dev/null 2>&1 || true
}
trap '[ "$success" = 1 ] || rollback_now' EXIT HUP INT TERM

printf '%s  %s\n' "$FLOWFAKE_SHA256" "$FLOWFAKE_PACKAGE" |
	sha256sum -c -
mkdir -p "$FLOWFAKE_BACKUP"
chmod 0700 "$FLOWFAKE_BACKUP"
cat /etc/openwrt_release >"$FLOWFAKE_BACKUP/openwrt_release"
uname -a >"$FLOWFAKE_BACKUP/uname"
opkg list-installed >"$FLOWFAKE_BACKUP/packages.before"
nft list ruleset >"$FLOWFAKE_BACKUP/nft.before"
uci export flowfake >"$FLOWFAKE_BACKUP/flowfake.uci" 2>/dev/null || true
opkg status flowfake >"$FLOWFAKE_BACKUP/flowfake.status" 2>/dev/null || true

opkg update
opkg install kmod-nfnetlink-queue kmod-nft-queue iperf3
opkg install --force-reinstall "$FLOWFAKE_PACKAGE"

# Validate the ruleset while preserving the package's disabled-by-default
# state. flowfake-firewall deliberately does nothing when main.enabled=0.
original_enabled="$(uci -q get flowfake.main.enabled || printf '%s' 0)"
uci set flowfake.main.enabled='1'
/usr/libexec/flowfake-config write /tmp/flowfake-deploy-check.json
/usr/sbin/flowfaked -config /tmp/flowfake-deploy-check.json -check
/usr/libexec/flowfake-firewall check
uci set "flowfake.main.enabled=$original_enabled"

if [ "$FLOWFAKE_ENABLE" = 1 ]; then
	uci set flowfake.main.enabled='1'
	uci commit flowfake
	printf '%s\n' pending >"$FLOWFAKE_TOKEN"
	chmod 0600 "$FLOWFAKE_TOKEN"
	nohup sh -c '
		sleep "$1"
		if [ "$(cat "$2" 2>/dev/null)" = pending ]; then
			logger -t flowfake-deploy "rollout watchdog disabling FlowFake"
			/etc/init.d/flowfake stop >/dev/null 2>&1 || true
			uci -q set flowfake.main.enabled=0 >/dev/null 2>&1 || true
			uci -q commit flowfake >/dev/null 2>&1 || true
			nft delete table inet flowfake >/dev/null 2>&1 || true
		fi
	' flowfake-watchdog "$FLOWFAKE_ROLLBACK" "$FLOWFAKE_TOKEN" \
		>"$FLOWFAKE_BACKUP/watchdog.log" 2>&1 </dev/null &
	/etc/init.d/flowfake restart
	sleep 3
	pidof flowfaked >"$FLOWFAKE_BACKUP/pid"
	nft list table inet flowfake >"$FLOWFAKE_BACKUP/nft.flowfake"
	/usr/libexec/flowfake-status >"$FLOWFAKE_BACKUP/status.json"
	jsonfilter -i "$FLOWFAKE_BACKUP/status.json" -e '@.running' | grep -qx true
	[ -z "$(jsonfilter -i "$FLOWFAKE_BACKUP/status.json" -e '@.error')" ]
	if [ "$(uci -q get flowfake.tcp.enabled)" = 1 ]; then
		jsonfilter -i "$FLOWFAKE_BACKUP/status.json" \
			-e '@.tcp_queue_bound' | grep -qx true
	fi
	if [ "$(uci -q get flowfake.udp.enabled)" = 1 ]; then
		jsonfilter -i "$FLOWFAKE_BACKUP/status.json" \
			-e '@.udp_queue_bound' | grep -qx true
	fi
	ubus call network.interface.wan status |
		jsonfilter -e '@.up' | grep -qx true
else
	uci set flowfake.main.enabled='0'
	uci commit flowfake
	/etc/init.d/flowfake stop >/dev/null 2>&1 || true
	! nft list table inet flowfake >/dev/null 2>&1
fi

nft list table inet fw4 >/dev/null
nft list table inet passwall >/dev/null 2>&1 || true
nft list table inet wifidog_v3 >/dev/null 2>&1 || true
opkg status flowfake >"$FLOWFAKE_BACKUP/flowfake.status.after"
rm -f "$FLOWFAKE_PACKAGE"
success=1
trap - EXIT HUP INT TERM
printf 'backup=%s\n' "$FLOWFAKE_BACKUP"
REMOTE

printf '%s\n' '==> post-deploy read-only confirmation'
# ENABLE is 0/1 and TOKEN is a locally generated fixed /tmp path.
# shellcheck disable=SC2029
if ! ssh "${SSH_OPTS[@]}" "$HOST" \
	"FLOWFAKE_ENABLE='$ENABLE' FLOWFAKE_TOKEN='$token' sh -s" <<'REMOTE'
set -eu
opkg status flowfake | sed -n '1,12p'
status="$(/usr/libexec/flowfake-status)"
printf '%s\n' "$status"
if [ "$FLOWFAKE_ENABLE" = 1 ]; then
	printf '%s\n' "$status" | jsonfilter -e '@.running' | grep -qx true
	[ -z "$(printf '%s\n' "$status" | jsonfilter -e '@.error')" ]
	nft list table inet flowfake >/dev/null
	if [ "$(uci -q get flowfake.tcp.enabled)" = 1 ]; then
		printf '%s\n' "$status" |
			jsonfilter -e '@.tcp_queue_bound' | grep -qx true
	fi
	if [ "$(uci -q get flowfake.udp.enabled)" = 1 ]; then
		printf '%s\n' "$status" |
			jsonfilter -e '@.udp_queue_bound' | grep -qx true
	fi
	ping -c 1 -W 2 223.5.5.5 >/dev/null
	nslookup openwrt.org 127.0.0.1 >/dev/null
	before_injected="$(printf '%s\n' "$status" |
		jsonfilter -e '@.tcp.injected')"

	# Make this one router-originated HTTP probe deterministic even when a
	# transparent proxy captures OUTPUT. The temporary early mark uses the
	# configured proxy-bypass value. It excludes FlowFake's internal raw-socket
	# mark so decoys still pass through decoy_output for notrack handling.
	probe_cleanup() {
		nft delete table inet flowfake_probe >/dev/null 2>&1 || true
	}
	probe_cleanup
	internal_mark="$(jsonfilter -i /var/run/flowfake/config.json -e '@.mark')"
	bypass_mark="$(jsonfilter -i /var/run/flowfake/config.json \
		-e '@.bypass_mark')"
	trap probe_cleanup EXIT HUP INT TERM
	nft -f - <<EOF
add table inet flowfake_probe
add chain inet flowfake_probe output { type filter hook output priority -302; policy accept; }
add rule inet flowfake_probe output meta mark != $internal_mark meta l4proto tcp tcp dport 80 meta mark set $bypass_mark comment "flowfake rollout direct probe"
EOF
	wget -q -T 8 -O /dev/null \
		http://connectivitycheck.gstatic.com/generate_204
	probe_cleanup
	trap - EXIT HUP INT TERM
	sleep 1
	status="$(/usr/libexec/flowfake-status)"
	if [ "$(uci -q get flowfake.tcp.enabled)" = 1 ]; then
		injected="$(printf '%s\n' "$status" |
			jsonfilter -e '@.tcp.injected')"
		[ "${injected:-0}" -gt "${before_injected:-0}" ]
	fi
	printf '%s\n' committed >"$FLOWFAKE_TOKEN"
	printf '%s\n' 'rollout=committed'
else
	! nft list table inet flowfake >/dev/null 2>&1
	printf '%s\n' 'nft_table=absent'
fi
REMOTE
then
	printf '%s\n' 'post-deploy gate failed; disabling FlowFake immediately' >&2
	ssh "${SSH_OPTS[@]}" "$HOST" '
		/etc/init.d/flowfake stop >/dev/null 2>&1 || true
		uci -q set flowfake.main.enabled=0
		uci -q commit flowfake
		nft delete table inet flowfake >/dev/null 2>&1 || true
	' || true
	exit 1
fi
printf 'deployed=%s backup=%s\n' "$HOST" "$backup"
