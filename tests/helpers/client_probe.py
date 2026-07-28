#!/usr/bin/env python3
"""Generate deterministic TCP/UDP probes and an optional bulk download."""

from __future__ import annotations

import argparse
import json
import socket
import time
from pathlib import Path


def tcp_request(host: str, port: int, request: bytes) -> bytes:
    with socket.create_connection((host, port), timeout=5) as sock:
        sock.settimeout(10)
        sock.sendall(request)
        response = bytearray()
        while True:
            try:
                chunk = sock.recv(65536)
            except socket.timeout:
                break
            if not chunk:
                break
            response.extend(chunk)
        return bytes(response)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", required=True)
    parser.add_argument("--tcp-port", type=int, required=True)
    parser.add_argument("--udp-port", type=int, required=True)
    parser.add_argument("--bulk-bytes", type=int, default=0)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    request = (
        b"GET /REAL-TCP-MARKER HTTP/1.1\r\n"
        + f"Host: {args.host}\r\n".encode()
        + b"Connection: close\r\n\r\n"
    )
    started = time.monotonic_ns()
    response = tcp_request(args.host, args.tcp_port, request)
    tcp_elapsed = time.monotonic_ns() - started
    if b"FLOWFAKE-TEST-OK" not in response:
        raise RuntimeError("TCP server response marker is missing")

    udp_payload = b"REAL-UDP-MARKER:one-datagram-only"
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.settimeout(5)
        started = time.monotonic_ns()
        sock.sendto(udp_payload, (args.host, args.udp_port))
        udp_response, _ = sock.recvfrom(65535)
        udp_elapsed = time.monotonic_ns() - started
    if udp_response != b"UDP-OK:" + udp_payload:
        raise RuntimeError("unexpected UDP echo response")

    bulk_elapsed = 0
    bulk_received = 0
    bulk_mbps = 0.0
    if args.bulk_bytes:
        bulk_request = (
            f"GET /bulk/{args.bulk_bytes} HTTP/1.1\r\n".encode()
            + f"Host: {args.host}\r\nConnection: close\r\n\r\n".encode()
        )
        started = time.monotonic_ns()
        bulk_response = tcp_request(args.host, args.tcp_port, bulk_request)
        bulk_elapsed = time.monotonic_ns() - started
        separator = bulk_response.find(b"\r\n\r\n")
        if separator < 0:
            raise RuntimeError("bulk HTTP response has no header terminator")
        bulk_received = len(bulk_response) - separator - 4
        if bulk_received != args.bulk_bytes:
            raise RuntimeError(
                f"bulk response was {bulk_received} bytes, expected {args.bulk_bytes}"
            )
        bulk_mbps = (bulk_received * 8) / (bulk_elapsed / 1_000_000_000) / 1_000_000

    result = {
        "tcp_elapsed_ms": round(tcp_elapsed / 1_000_000, 3),
        "udp_elapsed_ms": round(udp_elapsed / 1_000_000, 3),
        "bulk_bytes": bulk_received,
        "bulk_elapsed_ms": round(bulk_elapsed / 1_000_000, 3),
        "bulk_mbps": round(bulk_mbps, 3),
    }
    args.output.write_text(
        json.dumps(result, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

