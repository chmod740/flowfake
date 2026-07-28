#!/usr/bin/env python3
"""Analyze FlowFake OFF/ON pcaps without external Python dependencies."""

from __future__ import annotations

import argparse
import json
import struct
from pathlib import Path
from typing import Any, Iterator


CLIENT_IP = "198.18.0.2"
SERVER_IP = "198.19.1.2"
FAKE_MARKER = b"speedtest.example.com"
REAL_TCP_MARKER = b"REAL-TCP-MARKER"
REAL_UDP_MARKER = b"REAL-UDP-MARKER"


def pcap_records(path: Path) -> Iterator[tuple[int, int, bytes]]:
    with path.open("rb") as stream:
        magic = stream.read(4)
        formats = {
            b"\xd4\xc3\xb2\xa1": ("<", 1_000),
            b"\xa1\xb2\xc3\xd4": (">", 1_000),
            b"\x4d\x3c\xb2\xa1": ("<", 1),
            b"\xa1\xb2\x3c\x4d": (">", 1),
        }
        if magic not in formats:
            raise ValueError(f"{path}: unsupported pcap magic {magic.hex()}")
        endian, fraction_to_ns = formats[magic]
        global_header = stream.read(20)
        if len(global_header) != 20:
            raise ValueError(f"{path}: truncated global header")
        _major, _minor, _zone, _sigfigs, _snaplen, linktype = struct.unpack(
            endian + "HHiIII", global_header
        )
        if linktype != 1:
            raise ValueError(f"{path}: expected Ethernet link type, got {linktype}")

        index = 0
        while True:
            record_header = stream.read(16)
            if not record_header:
                return
            if len(record_header) != 16:
                raise ValueError(f"{path}: truncated record header")
            seconds, fraction, captured_len, _wire_len = struct.unpack(
                endian + "IIII", record_header
            )
            frame = stream.read(captured_len)
            if len(frame) != captured_len:
                raise ValueError(f"{path}: truncated packet data")
            timestamp_ns = seconds * 1_000_000_000 + fraction * fraction_to_ns
            yield index, timestamp_ns, frame
            index += 1


def ip_string(value: bytes) -> str:
    return ".".join(str(octet) for octet in value)


def ones_complement_sum(data: bytes) -> int:
    if len(data) % 2:
        data += b"\x00"
    total = sum(struct.unpack(f"!{len(data) // 2}H", data))
    while total >> 16:
        total = (total & 0xFFFF) + (total >> 16)
    return total


def udp_checksum_valid(src: bytes, dst: bytes, udp: bytes) -> bool:
    pseudo = src + dst + b"\x00\x11" + struct.pack("!H", len(udp))
    return ones_complement_sum(pseudo + udp) == 0xFFFF


def parse_ipv4(frame: bytes) -> dict[str, Any] | None:
    if len(frame) < 14:
        return None
    offset = 14
    ethertype = struct.unpack("!H", frame[12:14])[0]
    while ethertype in (0x8100, 0x88A8):
        if len(frame) < offset + 4:
            return None
        ethertype = struct.unpack("!H", frame[offset + 2 : offset + 4])[0]
        offset += 4
    if ethertype != 0x0800 or len(frame) < offset + 20:
        return None

    first = frame[offset]
    if first >> 4 != 4:
        return None
    ihl = (first & 0x0F) * 4
    if ihl < 20 or len(frame) < offset + ihl:
        return None
    total_len = struct.unpack("!H", frame[offset + 2 : offset + 4])[0]
    if total_len < ihl or len(frame) < offset + total_len:
        return None
    flags_fragment = struct.unpack("!H", frame[offset + 6 : offset + 8])[0]
    if flags_fragment & 0x1FFF:
        return None

    protocol = frame[offset + 9]
    src_raw = frame[offset + 12 : offset + 16]
    dst_raw = frame[offset + 16 : offset + 20]
    transport = frame[offset + ihl : offset + total_len]
    packet: dict[str, Any] = {
        "ttl": frame[offset + 8],
        "protocol": protocol,
        "src": ip_string(src_raw),
        "dst": ip_string(dst_raw),
        "payload": b"",
    }

    if protocol == 6:
        if len(transport) < 20:
            return None
        header_len = (transport[12] >> 4) * 4
        if header_len < 20 or len(transport) < header_len:
            return None
        packet["src_port"], packet["dst_port"] = struct.unpack("!HH", transport[:4])
        packet["payload"] = transport[header_len:]
    elif protocol == 17:
        if len(transport) < 8:
            return None
        src_port, dst_port, udp_len, checksum = struct.unpack("!HHHH", transport[:8])
        packet.update(
            {
                "src_port": src_port,
                "dst_port": dst_port,
                "udp_length": udp_len,
                "udp_ip_payload_length": len(transport),
                "udp_length_valid": udp_len == len(transport) and udp_len >= 8,
                "udp_checksum_present": checksum != 0,
                "udp_checksum_valid": checksum != 0
                and udp_len == len(transport)
                and udp_checksum_valid(src_raw, dst_raw, transport),
                "payload": transport[8:udp_len] if 8 <= udp_len <= len(transport) else b"",
            }
        )
    return packet


def empty_metrics() -> dict[str, Any]:
    return {
        "captured_packets": 0,
        "fake_tcp_count": 0,
        "fake_tcp_first_packet": None,
        "fake_tcp_first_time_ns": None,
        "fake_tcp_ttls": [],
        "real_tcp_count": 0,
        "real_tcp_first_packet": None,
        "real_tcp_first_time_ns": None,
        "fake_udp_count": 0,
        "fake_udp_first_packet": None,
        "fake_udp_first_time_ns": None,
        "fake_udp_ttls": [],
        "fake_udp_lengths_valid": [],
        "fake_udp_checksums_present": [],
        "fake_udp_checksums_valid": [],
        "real_udp_count": 0,
        "real_udp_first_packet": None,
        "real_udp_first_time_ns": None,
    }


def record_match(
    metrics: dict[str, Any],
    kind: str,
    index: int,
    timestamp_ns: int,
    packet: dict[str, Any],
) -> None:
    metrics[f"{kind}_count"] += 1
    if metrics[f"{kind}_first_packet"] is None:
        metrics[f"{kind}_first_packet"] = index
        metrics[f"{kind}_first_time_ns"] = timestamp_ns
    if kind in ("fake_tcp", "fake_udp"):
        metrics[f"{kind}_ttls"].append(packet["ttl"])
    if kind == "fake_udp":
        metrics["fake_udp_lengths_valid"].append(packet["udp_length_valid"])
        metrics["fake_udp_checksums_present"].append(packet["udp_checksum_present"])
        metrics["fake_udp_checksums_valid"].append(packet["udp_checksum_valid"])


def analyze(path: Path) -> dict[str, Any]:
    metrics = empty_metrics()
    for index, timestamp_ns, frame in pcap_records(path):
        metrics["captured_packets"] += 1
        packet = parse_ipv4(frame)
        if not packet:
            continue
        if packet["src"] != CLIENT_IP or packet["dst"] != SERVER_IP:
            continue
        payload = packet["payload"]
        if packet["protocol"] == 6:
            if FAKE_MARKER in payload:
                record_match(metrics, "fake_tcp", index, timestamp_ns, packet)
            if REAL_TCP_MARKER in payload:
                record_match(metrics, "real_tcp", index, timestamp_ns, packet)
        elif packet["protocol"] == 17:
            if FAKE_MARKER in payload:
                record_match(metrics, "fake_udp", index, timestamp_ns, packet)
            if REAL_UDP_MARKER in payload:
                record_match(metrics, "real_udp", index, timestamp_ns, packet)
    return metrics


def read_json(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def read_server_log(path: Path) -> dict[str, int]:
    counts = {
        "real_tcp_events": 0,
        "real_udp_events": 0,
        "fake_tcp_events": 0,
        "fake_udp_events": 0,
    }
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        event = json.loads(line)
        protocol = event.get("protocol")
        if event.get("real_marker"):
            counts[f"real_{protocol}_events"] += 1
        if event.get("fake_marker"):
            counts[f"fake_{protocol}_events"] += 1
    return counts


def add_assertion(assertions: list[dict[str, Any]], name: str, passed: bool, detail: str) -> None:
    assertions.append({"name": name, "passed": bool(passed), "detail": detail})


def main() -> int:
    parser = argparse.ArgumentParser()
    for mode in ("off", "on"):
        parser.add_argument(f"--observer-{mode}", type=Path, required=True)
        parser.add_argument(f"--server-{mode}", type=Path, required=True)
        parser.add_argument(f"--server-log-{mode}", type=Path, required=True)
        parser.add_argument(f"--client-{mode}", type=Path, required=True)
        parser.add_argument(f"--classifier-{mode}", type=Path, required=True)
        parser.add_argument(f"--icmp-guard-{mode}", type=Path, required=True)
    parser.add_argument("--qos-enabled", action="store_true")
    parser.add_argument("--output-json", type=Path, required=True)
    parser.add_argument("--output-markdown", type=Path, required=True)
    args = parser.parse_args()

    report: dict[str, Any] = {
        "schema_version": 1,
        "environment": "isolated Linux Docker container with four network namespaces",
        "qos_emulation": {
            "enabled": args.qos_enabled,
            "disclaimer": (
                "The rate change is a deterministic test emulator, not evidence of "
                "classification or prioritization by any real ISP."
            ),
        },
        "modes": {},
        "assertions": [],
    }
    for mode in ("off", "on"):
        report["modes"][mode] = {
            "observer": analyze(getattr(args, f"observer_{mode}")),
            "server": analyze(getattr(args, f"server_{mode}")),
            "server_application": read_server_log(
                getattr(args, f"server_log_{mode}")
            ),
            "client": read_json(getattr(args, f"client_{mode}")),
            "classifier": read_json(getattr(args, f"classifier_{mode}")),
            "icmp_guard": read_json(getattr(args, f"icmp_guard_{mode}")),
        }

    assertions = report["assertions"]
    off_observer = report["modes"]["off"]["observer"]
    on_observer = report["modes"]["on"]["observer"]
    off_server = report["modes"]["off"]["server"]
    on_server = report["modes"]["on"]["server"]
    on_app = report["modes"]["on"]["server_application"]
    on_mode = report["modes"]["on"]

    add_assertion(
        assertions,
        "OFF has no fake payloads",
        off_observer["fake_tcp_count"] == 0 and off_observer["fake_udp_count"] == 0,
        f"observer fake TCP={off_observer['fake_tcp_count']}, UDP={off_observer['fake_udp_count']}",
    )
    add_assertion(
        assertions,
        "ON observer sees fake TCP",
        on_observer["fake_tcp_count"] >= 1,
        f"observer fake TCP={on_observer['fake_tcp_count']}",
    )
    add_assertion(
        assertions,
        "ON observer sees fake UDP",
        on_observer["fake_udp_count"] >= 1,
        f"observer fake UDP={on_observer['fake_udp_count']}",
    )
    add_assertion(
        assertions,
        "fake TCP precedes real TCP payload",
        on_observer["fake_tcp_first_time_ns"] is not None
        and on_observer["real_tcp_first_time_ns"] is not None
        and on_observer["fake_tcp_first_time_ns"]
        < on_observer["real_tcp_first_time_ns"],
        (
            f"fake={on_observer['fake_tcp_first_time_ns']}, "
            f"real={on_observer['real_tcp_first_time_ns']}"
        ),
    )
    add_assertion(
        assertions,
        "fake UDP precedes real UDP payload",
        on_observer["fake_udp_first_time_ns"] is not None
        and on_observer["real_udp_first_time_ns"] is not None
        and on_observer["fake_udp_first_time_ns"]
        < on_observer["real_udp_first_time_ns"],
        (
            f"fake={on_observer['fake_udp_first_time_ns']}, "
            f"real={on_observer['real_udp_first_time_ns']}"
        ),
    )
    fake_ttls = on_observer["fake_tcp_ttls"] + on_observer["fake_udp_ttls"]
    add_assertion(
        assertions,
        "fake packets are visible at observer with TTL 1",
        bool(fake_ttls) and all(ttl == 1 for ttl in fake_ttls),
        f"observed fake TTLs={fake_ttls}",
    )
    add_assertion(
        assertions,
        "fake packets do not reach server",
        on_server["fake_tcp_count"] == 0
        and on_server["fake_udp_count"] == 0
        and on_app["fake_tcp_events"] == 0
        and on_app["fake_udp_events"] == 0,
        (
            f"server pcap fake TCP={on_server['fake_tcp_count']}, "
            f"UDP={on_server['fake_udp_count']}; app={on_app}"
        ),
    )
    add_assertion(
        assertions,
        "fake UDP Length fields are valid",
        bool(on_observer["fake_udp_lengths_valid"])
        and all(on_observer["fake_udp_lengths_valid"]),
        f"values={on_observer['fake_udp_lengths_valid']}",
    )
    add_assertion(
        assertions,
        "fake UDP checksums are present and valid",
        bool(on_observer["fake_udp_checksums_valid"])
        and all(on_observer["fake_udp_checksums_present"])
        and all(on_observer["fake_udp_checksums_valid"]),
        (
            f"present={on_observer['fake_udp_checksums_present']}, "
            f"valid={on_observer['fake_udp_checksums_valid']}"
        ),
    )
    add_assertion(
        assertions,
        "real UDP is delivered exactly once in OFF and ON",
        off_server["real_udp_count"] == 1
        and on_server["real_udp_count"] == 1
        and report["modes"]["off"]["server_application"]["real_udp_events"] == 1
        and on_app["real_udp_events"] == 1,
        (
            f"pcap OFF={off_server['real_udp_count']}, ON={on_server['real_udp_count']}; "
            f"app OFF={report['modes']['off']['server_application']['real_udp_events']}, "
            f"ON={on_app['real_udp_events']}"
        ),
    )
    add_assertion(
        assertions,
        "real TCP payload reaches server in OFF and ON",
        off_server["real_tcp_count"] >= 1 and on_server["real_tcp_count"] >= 1,
        f"server pcap OFF={off_server['real_tcp_count']}, ON={on_server['real_tcp_count']}",
    )
    add_assertion(
        assertions,
        "tagged ICMP errors are isolated while ordinary ICMP survives",
        on_mode["icmp_guard"]["tagged_errors_dropped"] >= 2
        and on_mode["icmp_guard"]["ordinary_time_exceeded_returned"],
        (
            f"dropped tagged errors={on_mode['icmp_guard']['tagged_errors_dropped']}, "
            f"ordinary returned={on_mode['icmp_guard']['ordinary_time_exceeded_returned']}"
        ),
    )

    if args.qos_enabled:
        off_classifier = report["modes"]["off"]["classifier"]
        on_classifier = report["modes"]["on"]["classifier"]
        off_mbps = report["modes"]["off"]["client"]["bulk_mbps"]
        on_mbps = report["modes"]["on"]["client"]["bulk_mbps"]
        add_assertion(
            assertions,
            "emulated classifier triggers only in ON",
            not off_classifier.get("triggered", False)
            and on_classifier.get("triggered", False),
            f"OFF={off_classifier}, ON={on_classifier}",
        )
        add_assertion(
            assertions,
            "emulated ON throughput exceeds OFF",
            off_mbps > 0 and on_mbps > off_mbps * 1.5,
            f"OFF={off_mbps} Mbit/s, ON={on_mbps} Mbit/s",
        )

    report["status"] = (
        "pass" if all(item["passed"] for item in assertions) else "fail"
    )
    args.output_json.write_text(
        json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )

    off = report["modes"]["off"]
    on = report["modes"]["on"]
    lines = [
        "# FlowFake isolated OFF/ON report",
        "",
        f"Result: **{report['status'].upper()}**",
        "",
        "| Measurement | OFF | ON |",
        "|---|---:|---:|",
        f"| Observer fake TCP payloads | {off['observer']['fake_tcp_count']} | {on['observer']['fake_tcp_count']} |",
        f"| Observer fake UDP payloads | {off['observer']['fake_udp_count']} | {on['observer']['fake_udp_count']} |",
        f"| Server fake TCP payloads | {off['server']['fake_tcp_count']} | {on['server']['fake_tcp_count']} |",
        f"| Server fake UDP payloads | {off['server']['fake_udp_count']} | {on['server']['fake_udp_count']} |",
        f"| Server real UDP payloads | {off['server']['real_udp_count']} | {on['server']['real_udp_count']} |",
        f"| Bulk throughput (Mbit/s) | {off['client']['bulk_mbps']} | {on['client']['bulk_mbps']} |",
        "",
        "## Assertions",
        "",
    ]
    for item in assertions:
        mark = "PASS" if item["passed"] else "FAIL"
        lines.append(f"- **{mark}** — {item['name']}: {item['detail']}")
    lines.extend(
        [
            "",
            "The optional QoS rate change is a deterministic emulator. It does not "
            "demonstrate that any real ISP uses the same classification policy.",
            "",
        ]
    )
    args.output_markdown.write_text("\n".join(lines), encoding="utf-8")

    print(json.dumps({"status": report["status"], "assertions": assertions}))
    return 0 if report["status"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())
