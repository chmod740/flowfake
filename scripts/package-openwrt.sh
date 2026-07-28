#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(unset CDPATH; cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="${VERSION:-0.2.0}"
OPENWRT_ARCH="${OPENWRT_ARCH:-x86_64}"
OUT_DIR="${OUT_DIR:-$ROOT/dist/openwrt}"
COMMIT="${COMMIT:-$(git -C "$ROOT" rev-parse --short=12 HEAD 2>/dev/null || printf unknown)}"
BUILD_DATE="${BUILD_DATE:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/flowfake-ipk.XXXXXX")"

cleanup() {
	rm -rf "$WORK_DIR"
}
trap cleanup EXIT INT TERM

case "$VERSION" in
	''|*[!A-Za-z0-9._+~-]*)
		printf 'invalid package version: %s\n' "$VERSION" >&2
		exit 2
		;;
esac

map_target() {
	case "$OPENWRT_ARCH" in
		x86_64|amd64) GOARCH=amd64 ;;
		i386_pentium4|i386|386) GOARCH=386 ;;
		aarch64*|armvirt_64) GOARCH=arm64 ;;
		arm_*|armv7*) GOARCH=arm; GOARM="${GOARM:-7}" ;;
		mipsel*) GOARCH=mipsle; GOMIPS="${GOMIPS:-softfloat}" ;;
		mips64el*) GOARCH=mips64le ;;
		mips64*) GOARCH=mips64 ;;
		mips*) GOARCH=mips; GOMIPS="${GOMIPS:-softfloat}" ;;
		riscv64*) GOARCH=riscv64 ;;
		*)
			printf 'unsupported OPENWRT_ARCH=%s\n' "$OPENWRT_ARCH" >&2
			exit 2
			;;
	esac
}

install_tree() {
	local root="$WORK_DIR/root"
	install -d "$root/usr/sbin" "$root/etc/flowfake/payloads" \
		"$root/usr/share/licenses/flowfake"
	install -m 0644 "$ROOT/LICENSE" "$root/usr/share/licenses/flowfake/LICENSE"
	install -m 0644 "$ROOT/NOTICE" "$root/usr/share/licenses/flowfake/NOTICE"
	install -m 0644 "$ROOT/THIRD_PARTY_NOTICES" \
		"$root/usr/share/licenses/flowfake/THIRD_PARTY_NOTICES"
	(
		cd "$ROOT/openwrt/files"
		COPYFILE_DISABLE=1 tar -cf - .
	) | (
		cd "$root"
		tar -xf -
	)

	install -d "$root/www/luci-static/resources"
	(
		cd "$ROOT/openwrt/luci-app-flowfake/htdocs/luci-static/resources"
		COPYFILE_DISABLE=1 tar -cf - .
	) | (
		cd "$root/www/luci-static/resources"
		tar -xf -
	)
	if [[ -d "$ROOT/openwrt/luci-app-flowfake/root" ]]; then
		(
			cd "$ROOT/openwrt/luci-app-flowfake/root"
			COPYFILE_DISABLE=1 tar -cf - .
		) | (
			cd "$root"
			tar -xf -
		)
	fi

	find "$root/etc/init.d" "$root/etc/hotplug.d" "$root/usr/libexec" \
		-type f -exec chmod 0755 {} +
	find "$root/etc/config" "$root/usr/share" "$root/www" \
		-type f -exec chmod 0644 {} +
}

build_binary() {
	map_target
	(
		cd "$ROOT"
		export CGO_ENABLED=0 GOOS=linux GOARCH
		if [[ -n "${GOARM:-}" ]]; then export GOARM; else unset GOARM || true; fi
		if [[ -n "${GOMIPS:-}" ]]; then export GOMIPS; else unset GOMIPS || true; fi
		go build -trimpath \
			-ldflags="-s -w -X main.version=$VERSION -X main.commit=$COMMIT -X main.buildDate=$BUILD_DATE" \
			-o "$WORK_DIR/root/usr/sbin/flowfaked" ./cmd/flowfaked
	)
	chmod 0755 "$WORK_DIR/root/usr/sbin/flowfaked"
}

write_control() {
	local installed_size
	install -d "$WORK_DIR/control" "$WORK_DIR/ipkroot" "$OUT_DIR"
	installed_size="$(du -sk "$WORK_DIR/root" | awk '{print $1}')"
	cat >"$WORK_DIR/control/control" <<EOF
Package: flowfake
Version: $VERSION
Architecture: $OPENWRT_ARCH
Maintainer: FlowFake contributors
Section: net
Priority: optional
Depends: kmod-nfnetlink-queue, kmod-nft-queue, nftables-json, jsonfilter, libubox, ubus, uci, luci-base, rpcd, iperf3
Installed-Size: $installed_size
License: GPL-3.0-or-later
Description: Unified low-TTL TCP/UDP decoy injector with LuCI.
EOF
	cat >"$WORK_DIR/control/conffiles" <<'EOF'
/etc/config/flowfake
EOF
	cat >"$WORK_DIR/control/postinst" <<'EOF'
#!/bin/sh
[ -n "$IPKG_INSTROOT" ] || {
	/etc/init.d/flowfake enable >/dev/null 2>&1 || true
	rm -f /tmp/luci-indexcache /tmp/luci-modulecache/* >/dev/null 2>&1 || true
	/etc/init.d/rpcd reload >/dev/null 2>&1 || true
}
exit 0
EOF
	cat >"$WORK_DIR/control/prerm" <<'EOF'
#!/bin/sh
[ -n "$IPKG_INSTROOT" ] || {
	/etc/init.d/flowfake stop >/dev/null 2>&1 || true
	/etc/init.d/flowfake disable >/dev/null 2>&1 || true
	nft delete table inet flowfake >/dev/null 2>&1 || true
}
exit 0
EOF
	chmod 0755 "$WORK_DIR/control/postinst" "$WORK_DIR/control/prerm"
}

make_ipk() {
	local package="$OUT_DIR/flowfake_${VERSION}_${OPENWRT_ARCH}.ipk"
	printf '2.0\n' >"$WORK_DIR/ipkroot/debian-binary"
	(
		cd "$WORK_DIR/control"
		COPYFILE_DISABLE=1 tar --format ustar --uid 0 --gid 0 \
			--uname root --gname root -czf "$WORK_DIR/control.tar.gz" .
	)
	(
		cd "$WORK_DIR/root"
		COPYFILE_DISABLE=1 tar --format ustar --uid 0 --gid 0 \
			--uname root --gname root -czf "$WORK_DIR/data.tar.gz" .
	)
	cp "$WORK_DIR/control.tar.gz" "$WORK_DIR/ipkroot/control.tar.gz"
	cp "$WORK_DIR/data.tar.gz" "$WORK_DIR/ipkroot/data.tar.gz"
	(
		cd "$WORK_DIR/ipkroot"
		COPYFILE_DISABLE=1 tar --format ustar --uid 0 --gid 0 \
			--uname root --gname root -czf "$package" \
			./debian-binary ./data.tar.gz ./control.tar.gz
	)
	(
		cd "$OUT_DIR"
		if command -v sha256sum >/dev/null 2>&1; then
			sha256sum "$(basename "$package")"
		elif command -v shasum >/dev/null 2>&1; then
			shasum -a 256 "$(basename "$package")"
		else
			printf '%s\n' 'sha256sum or shasum is required' >&2
			exit 1
		fi >"$(basename "$package").sha256"
	)
	printf '%s\n' "$package"
}

install_tree
build_binary
write_control
make_ipk
