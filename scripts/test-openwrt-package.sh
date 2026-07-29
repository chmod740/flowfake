#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(unset CDPATH; cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="${VERSION:-0.3.0}"
OPENWRT_ARCH="${OPENWRT_ARCH:-x86_64}"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/flowfake-ipk-test.XXXXXX")"

cleanup() {
	rm -rf "$WORK_DIR"
}
trap cleanup EXIT INT TERM

require_file() {
	[[ -f "$1" ]] || {
		printf 'missing package file: %s\n' "$1" >&2
		exit 1
	}
}

printf '%s\n' '==> Go tests'
(
	cd "$ROOT"
	go test -race ./...
	go vet ./...
)

printf '%s\n' '==> OpenWrt shell, JSON and LuCI syntax'
while IFS= read -r script; do
	sh -n "$script"
done < <(find "$ROOT/openwrt/files" -type f \
	\( -path '*/etc/init.d/*' -o -path '*/etc/hotplug.d/*' -o -path '*/usr/libexec/*' \) | sort)
while IFS= read -r json; do
	python3 -m json.tool "$json" >/dev/null
done < <(find "$ROOT/openwrt/luci-app-flowfake" -type f -name '*.json' | sort)
if command -v node >/dev/null 2>&1; then
	while IFS= read -r javascript; do
		node --check "$javascript" >/dev/null
	done < <(find "$ROOT/openwrt/luci-app-flowfake" -type f -name '*.js' | sort)
fi
"$ROOT/scripts/check-luci-i18n.py"

printf '%s\n' '==> Build combined OpenWrt IPK'
package="$(
	VERSION="$VERSION" OPENWRT_ARCH="$OPENWRT_ARCH" \
		"$ROOT/scripts/package-openwrt.sh"
)"
require_file "$package"
checksum_file="${package}.sha256"
require_file "$checksum_file"
read -r expected_checksum checksum_name <"$checksum_file"
[[ "$checksum_name" == "$(basename "$package")" ]]
if command -v sha256sum >/dev/null 2>&1; then
	actual_checksum="$(sha256sum "$package" | awk '{print $1}')"
else
	actual_checksum="$(shasum -a 256 "$package" | awk '{print $1}')"
fi
[[ "$actual_checksum" == "$expected_checksum" ]]
tar -xzf "$package" -C "$WORK_DIR"
tar -xzf "$WORK_DIR/data.tar.gz" -C "$WORK_DIR"
mkdir -p "$WORK_DIR/control"
tar -xzf "$WORK_DIR/control.tar.gz" -C "$WORK_DIR/control"

for path in \
	usr/sbin/flowfaked \
	etc/config/flowfake \
	etc/init.d/flowfake \
	usr/libexec/flowfake-config \
	usr/libexec/flowfake-firewall \
	usr/libexec/flowfake-status \
	usr/libexec/flowfake-logread \
	usr/libexec/flowfake-ab \
	usr/share/licenses/flowfake/LICENSE \
	usr/share/licenses/flowfake/NOTICE \
	usr/share/licenses/flowfake/THIRD_PARTY_NOTICES \
	usr/share/licenses/flowfake/Apache-2.0.txt \
	usr/lib/lua/luci/i18n/flowfake.zh-cn.lmo \
	etc/uci-defaults/luci-i18n-flowfake-zh-cn \
	usr/share/luci/menu.d/luci-app-flowfake.json \
	usr/share/rpcd/acl.d/luci-app-flowfake.json \
	www/luci-static/resources/view/flowfake/status.js \
	www/luci-static/resources/view/flowfake/tcp.js \
	www/luci-static/resources/view/flowfake/udp.js \
	www/luci-static/resources/flowfake/flowfake.css \
	www/luci-static/resources/view/flowfake/diagnostics.js; do
	require_file "$WORK_DIR/$path"
done
[[ -d "$WORK_DIR/etc/flowfake/payloads" ]]
[[ -x "$WORK_DIR/etc/uci-defaults/luci-i18n-flowfake-zh-cn" ]]
grep -q "luci.languages.zh_cn='简体中文 (Simplified Chinese)'" \
	"$WORK_DIR/etc/uci-defaults/luci-i18n-flowfake-zh-cn"
grep -Fq '/etc/init.d/flowfake enable' \
	"$WORK_DIR/etc/uci-defaults/luci-i18n-flowfake-zh-cn"
if grep -q '^exit ' "$WORK_DIR/etc/uci-defaults/luci-i18n-flowfake-zh-cn"; then
	printf '%s\n' 'language defaults must remain safe to source' >&2
	exit 1
fi
grep -Fq "( . \"\$defaults\" ) && rm -f \"\$defaults\"" \
	"$WORK_DIR/control/postinst"
grep -Fq 'rm -f /tmp/luci-indexcache.*' "$WORK_DIR/control/postinst"
grep -Fq 'rm -rf /tmp/luci-modulecache/' "$WORK_DIR/control/postinst"
host_goos="$(go env GOHOSTOS)"
host_goarch="$(go env GOHOSTARCH)"
(
	cd "$ROOT"
	unset GOARM GOMIPS
	GOOS="$host_goos" GOARCH="$host_goarch" go run ./tools/po2lmo \
		"$ROOT/openwrt/luci-app-flowfake/po/zh_Hans/flowfake.po" \
		"$WORK_DIR/flowfake.expected.zh-cn.lmo"
)
cmp "$WORK_DIR/flowfake.expected.zh-cn.lmo" \
	"$WORK_DIR/usr/lib/lua/luci/i18n/flowfake.zh-cn.lmo"

grep -q '^Architecture: '"$OPENWRT_ARCH"'$' "$WORK_DIR/control/control"
grep -q '^Version: '"$VERSION"'$' "$WORK_DIR/control/control"
grep -q 'kmod-nfnetlink-queue' "$WORK_DIR/control/control"
grep -q 'kmod-nft-queue' "$WORK_DIR/control/control"
file "$WORK_DIR/usr/sbin/flowfaked" | grep -q 'statically linked'
[[ ! -e "$WORK_DIR/._debian-binary" ]]
if find "$WORK_DIR" -name '._*' -print | grep -q .; then
	printf '%s\n' 'AppleDouble files were bundled' >&2
	exit 1
fi

printf 'PASS: %s\n' "$package"
