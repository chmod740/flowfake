#!/usr/bin/env python3
"""Perform one measured HTTP/3 Range download without storing the response."""

from __future__ import annotations

import argparse
import asyncio
import json
import ssl
import sys
import time
from dataclasses import dataclass, field
from typing import Dict, Optional
from urllib.parse import urlsplit

import certifi
from aioquic.asyncio.client import connect
from aioquic.asyncio.protocol import QuicConnectionProtocol
from aioquic.h3.connection import H3_ALPN, H3Connection
from aioquic.h3.events import DataReceived, HeadersReceived
from aioquic.quic.configuration import QuicConfiguration
from aioquic.quic.events import (
    ConnectionTerminated,
    HandshakeCompleted,
    QuicEvent,
)


@dataclass
class Response:
    headers: Dict[str, str] = field(default_factory=dict)
    body_bytes: int = 0


class H3DownloadProtocol(QuicConnectionProtocol):
    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self.http = H3Connection(self._quic)
        self.alpn: Optional[str] = None
        self.stream_id: Optional[int] = None
        self.response = Response()
        self.waiter: Optional[asyncio.Future[Response]] = None

    async def get(self, url: str, byte_count: int) -> Response:
        parsed = urlsplit(url)
        path = parsed.path or "/"
        if parsed.query:
            path += "?" + parsed.query

        self.stream_id = self._quic.get_next_available_stream_id()
        self.waiter = self._loop.create_future()
        self.http.send_headers(
            stream_id=self.stream_id,
            headers=[
                (b":method", b"GET"),
                (b":scheme", b"https"),
                (b":authority", parsed.netloc.encode("ascii")),
                (b":path", path.encode("ascii")),
                (b"user-agent", b"flowfake-h3-test/1"),
                (b"accept-encoding", b"identity"),
                (b"range", f"bytes=0-{byte_count - 1}".encode("ascii")),
            ],
            end_stream=True,
        )
        self.transmit()
        return await asyncio.shield(self.waiter)

    def quic_event_received(self, event: QuicEvent) -> None:
        if isinstance(event, HandshakeCompleted):
            self.alpn = event.alpn_protocol
        elif isinstance(event, ConnectionTerminated):
            if self.waiter is not None and not self.waiter.done():
                self.waiter.set_exception(
                    ConnectionError(
                        f"QUIC terminated: code={event.error_code} "
                        f"reason={event.reason_phrase!r}"
                    )
                )

        for http_event in self.http.handle_event(event):
            if self.stream_id is None or http_event.stream_id != self.stream_id:
                continue
            if isinstance(http_event, HeadersReceived):
                self.response.headers.update(
                    (key.decode("ascii"), value.decode("ascii"))
                    for key, value in http_event.headers
                )
            elif isinstance(http_event, DataReceived):
                self.response.body_bytes += len(http_event.data)

            if getattr(http_event, "stream_ended", False):
                if self.waiter is not None and not self.waiter.done():
                    self.waiter.set_result(self.response)


async def download(args: argparse.Namespace) -> dict:
    parsed = urlsplit(args.url)
    if parsed.scheme != "https" or not parsed.hostname:
        raise ValueError("--url must be an HTTPS URL")
    if parsed.port not in (None, 443):
        raise ValueError("--url must use port 443")

    flow_limit = max(args.bytes * 2, 16 * 1024 * 1024)
    configuration = QuicConfiguration(
        is_client=True,
        alpn_protocols=H3_ALPN,
        cafile=certifi.where(),
        congestion_control_algorithm=args.congestion_control,
        max_data=flow_limit,
        max_stream_data=flow_limit,
        server_name=parsed.hostname,
        verify_mode=ssl.CERT_REQUIRED,
    )

    overall_start = time.perf_counter()
    async with connect(
        args.server_ip,
        443,
        configuration=configuration,
        create_protocol=H3DownloadProtocol,
        local_port=args.local_port,
    ) as protocol:
        if not isinstance(protocol, H3DownloadProtocol):
            raise TypeError("unexpected QUIC protocol instance")
        transport = protocol._transport
        if transport is None:
            raise RuntimeError("QUIC transport is unavailable")
        socket_name = transport.get_extra_info("sockname")
        actual_local_port = int(socket_name[1])
        handshake_seconds = time.perf_counter() - overall_start
        download_start = time.perf_counter()
        response = await protocol.get(args.url, args.bytes)
        download_seconds = time.perf_counter() - download_start
        alpn = protocol.alpn

    status = int(response.headers.get(":status", "0"))
    if alpn not in H3_ALPN:
        raise RuntimeError(f"HTTP/3 was not negotiated: ALPN={alpn!r}")
    if status != 206:
        raise RuntimeError(f"expected HTTP 206, got {status}")
    if response.body_bytes != args.bytes:
        raise RuntimeError(
            f"expected {args.bytes} response bytes, got {response.body_bytes}"
        )

    return {
        "alpn": alpn,
        "body_bytes": response.body_bytes,
        "congestion_control": args.congestion_control,
        "download_seconds": download_seconds,
        "handshake_seconds": handshake_seconds,
        "http_status": status,
        "local_port": actual_local_port,
        "mbps": response.body_bytes * 8 / download_seconds / 1_000_000,
        "server_ip": args.server_ip,
    }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", required=True)
    parser.add_argument("--server-ip", required=True)
    parser.add_argument("--bytes", type=int, default=16 * 1024 * 1024)
    parser.add_argument("--local-port", type=int, default=0)
    parser.add_argument("--timeout", type=float, default=300)
    parser.add_argument(
        "--congestion-control", choices=("reno", "cubic"), default="cubic"
    )
    args = parser.parse_args()
    if not 1 * 1024 * 1024 <= args.bytes <= 512 * 1024 * 1024:
        parser.error("--bytes must be between 1 MiB and 512 MiB")
    if not 0 <= args.local_port <= 65535:
        parser.error("--local-port must be between 0 and 65535")
    return args


def main() -> int:
    args = parse_args()
    try:
        result = asyncio.run(asyncio.wait_for(download(args), timeout=args.timeout))
    except Exception as exc:
        print(f"h3-download: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
