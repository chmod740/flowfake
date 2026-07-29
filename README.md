# FlowFake

**English** | [简体中文](README.zh-CN.md)

[![Release](https://img.shields.io/github/v/release/chmod740/flowfake?display_name=tag)](https://github.com/chmod740/flowfake/releases)
[![License](https://img.shields.io/badge/license-GPL--3.0--or--later-blue.svg)](LICENSE)
[![Go](https://img.shields.io/badge/Go-1.24%2B-00ADD8?logo=go&logoColor=white)](go.mod)
[![OpenWrt](https://img.shields.io/badge/OpenWrt-24.10-00B5E2?logo=openwrt&logoColor=white)](https://openwrt.org/)

A unified low-TTL TCP/UDP prelude injector for OpenWrt.

FlowFake draws on the packet strategies of
[FakeHTTP](https://github.com/MikeWang000000/FakeHTTP) and
[FakeSIP](https://github.com/MikeWang000000/FakeSIP). It combines TCP and UDP
processing in one daemon with two independent NFQUEUEs and provides UCI,
procd, nftables, LuCI, status diagnostics, and controlled A/B testing.

> [!IMPORTANT]
> FlowFake is a network research and diagnostics tool. It does not guarantee
> higher bandwidth and cannot prove whether an ISP uses any particular traffic
> classification policy. Use it only on networks you manage or are authorized
> to test. The project is disabled by default after installation.

## What's new in v0.3.0

- Uses English as the LuCI source language and adds a complete Simplified
  Chinese catalog.
- Bundles both languages in the GitHub Release IPK and follows the current LuCI
  language automatically.
- Adds PO/POT completeness checks and verifies the generated LMO catalog
  against the OpenWrt 24.10 format during package testing.

## v0.2.0 highlights

- Redesigned the LuCI control center to show core service, TCP, UDP, and system
  integration status together.
- Grouped TCP/UDP settings into General, Payload, and Advanced tabs, with a
  responsive single-column layout on narrow screens.
- Service buttons now follow live state and show busy feedback to prevent
  duplicate start or stop commands.
- The A/B page now presents test parameters first and adds start confirmation,
  structured results, and raw JSON details.
- Uses theme-aware semantic colors and locally scoped styles for compatibility
  with LuCI Bootstrap and the Argon dark theme.
- Added PassWall bypass guidance and a LuCI CSS packaging gate.

## Features

| Protocol | Trigger point | Available decoy payloads |
|---|---|---|
| TCP | Before the real handshake completes | HTTP Host, TLS ClientHello/SNI, custom binary |
| UDP | Before the real datagram is released | SIP INVITE, custom binary |

- Copies the real post-NAT WAN five-tuple so LAN addresses are not exposed.
- Rebuilds IPv4/IPv6 and TCP/UDP lengths and checksums.
- Uses independent TCP and UDP queues 512/513 by default so they do not block
  each other.
- Supports fixed TTL and dynamic TTL estimated from reply hop counts.
- Generates a random IPv4 ID / IPv6 flow label at each start and filters only
  ICMP errors that refer to that exact marker; it does not globally drop ICMP.
- Uses a dedicated `table inet flowfake` and never flushes fw4, PassWall, or
  Wifidog.
- Uses `queue ... bypass` so traffic fails open if an NFQUEUE listener is
  unavailable.
- Provides four LuCI pages: Status, TCP, UDP, and Diagnostics/A/B.

## Data path

```mermaid
flowchart LR
    C["LAN client"] --> R["OpenWrt / nftables"]
    R --> QT["NFQUEUE 512 / TCP"]
    R --> QU["NFQUEUE 513 / UDP"]
    QT --> D["flowfaked"]
    QU --> D
    D --> F["Low-TTL decoy packet"]
    D --> A["NF_ACCEPT real packet"]
    F --> O["Upstream observation point"]
    O -. "TTL expires" .-> X["Expires before destination"]
    A --> S["Real destination"]
```

A low TTL only reduces the chance that a decoy packet reaches the destination;
it is not a protocol guarantee. The decoy payload can still arrive when the TTL
is too high, the destination is nearby, or the route changes.

## Compatibility

- Verified on OpenWrt 24.10, Linux kernel 6.6, and x86_64.
- The current Release provides an x86_64 IPK.
- The packaging script also supports common ARM, AArch64, MIPS, and RISC-V
  OpenWrt architectures, but packet behavior and connectivity must be
  revalidated on each target device.
- The daemon is a pure-Go static binary and does not depend on the
  `libnetfilter_queue` userspace library.
- The kernel requires `kmod-nfnetlink-queue` and `kmod-nft-queue`.

### PassWall

FlowFake uses internal mark `0x40000000` to identify its generated packets. At
the earliest OUTPUT hook it sets them to `notrack`, then changes the mark to the
bypass value `0xff`. This is compatible with the exact
`meta mark 0xff return` rule commonly used by PassWall in nftables mode. If
PassWall uses a different bypass value, set the same value in
`flowfake.main.bypass_mark`.

Coexistence does not mean every proxied flow triggers FlowFake. Direct traffic
is matched by its original port. After PassWall proxying, FlowFake sees the
outer connection to the proxy node on the WAN side, so injection occurs only
when that outer protocol and port also fall within FlowFake's configured
range. QUIC blocked by PassWall or proxy connections remapped to other ports
do not enter the corresponding FlowFake rules.

## Install from a Release

```sh
VERSION=0.3.0
BASE="https://github.com/chmod740/flowfake/releases/download/v${VERSION}"

wget "${BASE}/flowfake_${VERSION}_x86_64.ipk"
wget "${BASE}/flowfake_${VERSION}_x86_64.ipk.sha256"
sha256sum -c "flowfake_${VERSION}_x86_64.ipk.sha256"

opkg update
opkg install kmod-nfnetlink-queue kmod-nft-queue
opkg install "./flowfake_${VERSION}_x86_64.ipk"
```

When upgrading from v0.1.0 or v0.2.0, back up `/etc/config/flowfake` before
installing the v0.3.0 IPK. This file is a conffile and a normal upgrade
preserves the existing configuration. The upgrade stops the old service, and
the new package does not automatically resume active injection. During a
maintenance window, verify `main.enabled`, explicitly run
`/etc/init.d/flowfake restart`, then check status, queues, and firewall rules.

Open LuCI after installation:

```text
Services → FlowFake
```

The combined FlowFake IPK from GitHub Releases contains both English and
Simplified Chinese interfaces; no separate FlowFake language package is
required. The page follows the current LuCI language. A Simplified Chinese
system still needs OpenWrt's `luci-i18n-base-zh-cn` base language package.
Native OpenWrt buildroot builds use the standard separate
`luci-i18n-flowfake-zh-cn` package generated by `luci.mk`.

The package registers a boot service, but the master switch remains off. Check
the WAN interface, ports, TTL, and queue numbers before enabling it explicitly:

```sh
uci set flowfake.main.enabled='1'
uci commit flowfake
/etc/init.d/flowfake restart
/usr/libexec/flowfake-status
```

Status should include at least:

```text
running=true
firewall=true
tcp_queue_bound=true     # when TCP is enabled
udp_queue_bound=true     # when UDP is enabled
tcp.errors=0
udp.errors=0
```

## Recommended starting configuration

The master switch and UDP are safely disabled by default. The package installs
these initial values:

| Setting | TCP | UDP |
|---|---|---|
| enabled | configured on; master switch off | off |
| direction | outbound | outbound |
| ports | `80,443` | `443,3478,5004,5060,19302-19309` |
| ttl | 3 | 3 |
| repeat | 2 | 2 |
| packet_limit | 1 | 5 |
| queue | 512 | 513 |

Start a real deployment with a narrower destination port range:

- Do not include infrastructure UDP ports such as DNS, DHCP, or NTP.
- The configuration layer explicitly rejects inbound UDP injection.
- Dynamic UDP mode neither guesses a TTL nor injects before observing the first
  reverse datagram.
- TCP Fast Open cookies are removed without changing option length by default;
  connections carrying SYN data skip injection.
- IPv6 is disabled by default. Enable it only after validating ICMPv6, PMTU,
  and real applications.

Measure TTL on the real path. At minimum, test ordinary ICMP, PMTU, TCP,
QUIC/connected UDP, local proxies, and destination logs. If you observe
reconnections, asynchronous errors, or decoy payloads arriving at the
destination, lower the TTL, narrow the port range, or disable the affected
protocol.

## Build

Go 1.24+ is required:

```sh
go test -race ./...
go vet ./...

VERSION=0.3.0 \
OPENWRT_ARCH=x86_64 \
./scripts/package-openwrt.sh
```

Output is written to `dist/openwrt/`:

```text
flowfake_0.3.0_x86_64.ipk
flowfake_0.3.0_x86_64.ipk.sha256
```

Example for another architecture:

```sh
VERSION=0.3.0 OPENWRT_ARCH=aarch64_generic ./scripts/package-openwrt.sh
```

## Testing

### Unit and OpenWrt package gates

```sh
go test -race ./...
go vet ./...
./scripts/test-openwrt-package.sh
```

### Docker/netns packet tests

```sh
./scripts/test-netns.sh
./scripts/test-ab.sh
```

The tests build this topology in isolated network namespaces:

```text
client → router/FlowFake → ISP observer → server
```

Main assertions include:

- OFF produces no decoy packet; ON injects according to configuration.
- Decoy TCP/UDP packets precede real application data.
- After NAT, decoy and real packets use the same WAN five-tuple.
- UDP length and checksum are valid, and the real datagram is delivered once.
- The observer sees low-TTL packets, but they do not reach the test server.
- ICMP errors containing the exact marker are isolated while ordinary ICMP is
  retained.

`test-ab.sh` uses an explicitly labeled, deterministic local classifier to
simulate a priority change. It proves only that FlowFake can drive that
classifier, not that any real ISP will increase throughput.

If the Docker kernel lacks NFQUEUE support, the test returns exit code `77` and
`FLOWFAKE_SKIP`; it never reports a skipped test as a pass.

### A/B testing against your own endpoint

The repository also provides:

- `scripts/test-download-ab.sh`: balanced paired TCP/HTTPS Range tests.
- `scripts/test-udp-ttl.sh`: balanced-block HTTP/3 tests for OFF and TTL 3/5/7.
- `scripts/h3-download.py`: strict HTTP/3 Range client with no HTTP/2 fallback.

These scripts modify the specified OpenWrt test device and must be used only in
an authorized environment. URLs may contain credentials; never commit real
URLs, tokens, or server configuration.

## Operations and rollback

Stopping the service removes only FlowFake's own nft table:

```sh
/etc/init.d/flowfake stop
nft list table inet flowfake
```

The last command should report that the table does not exist. Full deployment
and rollback scripts:

```sh
FLOWFAKE_HOST=root@192.168.1.1 \
./scripts/deploy-openwrt.sh --package dist/openwrt/flowfake_0.3.0_x86_64.ipk

FLOWFAKE_HOST=root@192.168.1.1 \
./scripts/rollback-openwrt.sh
```

`deploy-openwrt.sh` uses backups and a timed fail-safe.
`rollback-openwrt.sh` disables injection by default and does not uninstall
shared kernel NFQUEUE modules.

## Documentation

- [Implementation and packet boundaries (Chinese)](docs/IMPLEMENTATION.md)
- [Validation methods and results (Chinese)](docs/VALIDATION.md)
- [Deployment, health checks, and rollback (Chinese)](docs/DEPLOYMENT.md)
- [Isolated test guide](tests/README.md)

## Relationship to FakeHTTP / FakeSIP

FlowFake does not copy the upstream C files; it is an independent
implementation based on publicly observable behavior and source analysis. It
unifies TCP/UDP processing, the OpenWrt lifecycle, post-NAT five-tuples, precise
ICMP guards, status visibility, and fail-open handling. See the
[implementation notes (Chinese)](docs/IMPLEMENTATION.md) for detailed
differences.

## License

FlowFake is licensed under [GPL-3.0-or-later](LICENSE). [NOTICE](NOTICE)
retains attribution for FakeHTTP, FakeSIP, and related contributors. Licenses
for Go modules distributed with the binary are listed in
[THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES). The host-side LMO conversion
helper is licensed under [Apache-2.0](LICENSES/Apache-2.0.txt).
