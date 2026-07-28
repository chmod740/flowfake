#!/usr/bin/env bash
set -Eeuo pipefail

HOST="${FLOWFAKE_HOST:-root@192.168.1.1}"
BACKUP=""
REMOVE=0
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=10)

usage() {
	cat <<'EOF'
Usage: scripts/rollback-openwrt.sh [--host root@router] [--backup DIR] [--remove]

Always disables FlowFake and deletes only table inet flowfake. With --backup,
restores the saved UCI export. With --remove, removes the userspace package but
leaves shared NFQUEUE kernel modules installed.
EOF
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--host)
			[[ $# -ge 2 ]] || exit 2
			HOST="$2"
			shift 2
			;;
		--backup)
			[[ $# -ge 2 ]] || exit 2
			BACKUP="$2"
			shift 2
			;;
		--remove)
			REMOVE=1
			shift
			;;
		-h|--help)
			usage
			exit 0
			;;
		*)
			printf 'unknown option: %s\n' "$1" >&2
			exit 2
			;;
	esac
done

if [[ -n "$BACKUP" && ! "$BACKUP" =~ ^/root/flowfake-backup-[A-Za-z0-9T:-]+$ ]]; then
	printf 'unsafe backup path: %s\n' "$BACKUP" >&2
	exit 2
fi

# BACKUP has been constrained to a fixed /root prefix and safe characters.
# shellcheck disable=SC2029
ssh "${SSH_OPTS[@]}" "$HOST" \
	"FLOWFAKE_BACKUP='$BACKUP' FLOWFAKE_REMOVE='$REMOVE' sh -s" <<'REMOTE'
set -eu
/etc/init.d/flowfake stop >/dev/null 2>&1 || true
/etc/init.d/flowfake disable >/dev/null 2>&1 || true
uci -q set flowfake.main.enabled='0' >/dev/null 2>&1 || true
uci -q commit flowfake >/dev/null 2>&1 || true
nft delete table inet flowfake >/dev/null 2>&1 || true

if [ -n "$FLOWFAKE_BACKUP" ] &&
	[ -s "$FLOWFAKE_BACKUP/flowfake.uci" ]; then
	uci import flowfake <"$FLOWFAKE_BACKUP/flowfake.uci"
	uci commit flowfake
fi
# A rollback always leaves injection disabled, even if the archived
# configuration had previously been enabled.
uci -q set flowfake.main.enabled='0' >/dev/null 2>&1 || true
uci -q commit flowfake >/dev/null 2>&1 || true
if [ "$FLOWFAKE_REMOVE" = 1 ]; then
	opkg remove flowfake
fi
! nft list table inet flowfake >/dev/null 2>&1
nft list table inet fw4 >/dev/null
printf '%s\n' 'FlowFake rollback complete'
REMOTE
