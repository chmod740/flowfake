#!/usr/bin/env python3
"""Small dual-protocol server used only by the isolated netns tests."""

from __future__ import annotations

import argparse
import hashlib
import json
import signal
import socket
import threading
import time
from pathlib import Path


STOP = threading.Event()
LOG_LOCK = threading.Lock()


def append_log(path: Path, event: dict) -> None:
    event = {"time_ns": time.time_ns(), **event}
    line = json.dumps(event, sort_keys=True, separators=(",", ":"))
    with LOG_LOCK:
        with path.open("a", encoding="utf-8") as stream:
            stream.write(line + "\n")
            stream.flush()


def tcp_worker(conn: socket.socket, peer: tuple[str, int], log_path: Path) -> None:
    with conn:
        conn.settimeout(5)
        request = bytearray()
        try:
            while len(request) < 65536 and b"\r\n\r\n" not in request:
                chunk = conn.recv(4096)
                if not chunk:
                    break
                request.extend(chunk)
        except (TimeoutError, socket.timeout):
            pass

        data = bytes(request)
        append_log(
            log_path,
            {
                "protocol": "tcp",
                "peer": peer[0],
                "bytes": len(data),
                "sha256": hashlib.sha256(data).hexdigest(),
                "real_marker": b"REAL-TCP-MARKER" in data,
                "fake_marker": b"speedtest.example.com" in data,
            },
        )

        bulk_bytes = 0
        first_line = data.split(b"\r\n", 1)[0]
        if first_line.startswith(b"GET /bulk/"):
            try:
                bulk_bytes = int(first_line.split(b" ", 2)[1].split(b"/")[-1])
            except (ValueError, IndexError):
                bulk_bytes = 0
            bulk_bytes = min(max(bulk_bytes, 0), 32 * 1024 * 1024)

        if bulk_bytes:
            header = (
                b"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\n"
                + f"Content-Length: {bulk_bytes}\r\nConnection: close\r\n\r\n".encode()
            )
            conn.sendall(header)
            block = b"F" * 65536
            remaining = bulk_bytes
            while remaining and not STOP.is_set():
                part = block[:remaining]
                conn.sendall(part)
                remaining -= len(part)
        else:
            body = b"FLOWFAKE-TEST-OK\n"
            response = (
                b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n"
                + f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode()
                + body
            )
            conn.sendall(response)


def tcp_server(bind: str, port: int, log_path: Path) -> None:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind((bind, port))
        listener.listen(16)
        listener.settimeout(0.25)
        while not STOP.is_set():
            try:
                conn, peer = listener.accept()
            except socket.timeout:
                continue
            thread = threading.Thread(
                target=tcp_worker, args=(conn, peer, log_path), daemon=True
            )
            thread.start()


def udp_server(bind: str, port: int, log_path: Path) -> None:
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.bind((bind, port))
        sock.settimeout(0.25)
        while not STOP.is_set():
            try:
                data, peer = sock.recvfrom(65535)
            except socket.timeout:
                continue
            append_log(
                log_path,
                {
                    "protocol": "udp",
                    "peer": peer[0],
                    "bytes": len(data),
                    "sha256": hashlib.sha256(data).hexdigest(),
                    "real_marker": b"REAL-UDP-MARKER" in data,
                    "fake_marker": b"speedtest.example.com" in data,
                },
            )
            sock.sendto(b"UDP-OK:" + data, peer)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--bind", default="0.0.0.0")
    parser.add_argument("--tcp-port", type=int, required=True)
    parser.add_argument("--udp-port", type=int, required=True)
    parser.add_argument("--log", type=Path, required=True)
    args = parser.parse_args()
    args.log.parent.mkdir(parents=True, exist_ok=True)
    args.log.write_text("", encoding="utf-8")

    def stop(_signum: int, _frame: object) -> None:
        STOP.set()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    threads = [
        threading.Thread(
            target=tcp_server,
            args=(args.bind, args.tcp_port, args.log),
            daemon=True,
        ),
        threading.Thread(
            target=udp_server,
            args=(args.bind, args.udp_port, args.log),
            daemon=True,
        ),
    ]
    for thread in threads:
        thread.start()
    while not STOP.wait(0.25):
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

