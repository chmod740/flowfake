#!/usr/bin/env python3
"""Deterministic ISP-priority emulator for A/B testing.

This is intentionally labelled as an emulator. It watches the ISP-side link for
the configured fake speed-test hostname and raises only the test link's TBF
rate. It is not evidence of any real carrier policy.
"""

from __future__ import annotations

import argparse
import json
import signal
import socket
import subprocess
import time
from pathlib import Path


RUNNING = True


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--listen-interface", required=True)
    parser.add_argument("--shape-interface", required=True)
    parser.add_argument("--marker", default="speedtest.example.com")
    parser.add_argument("--promoted-rate", default="40mbit")
    parser.add_argument("--event-file", type=Path, required=True)
    args = parser.parse_args()

    def stop(_signum: int, _frame: object) -> None:
        global RUNNING
        RUNNING = False

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    marker = args.marker.encode()
    args.event_file.write_text(
        json.dumps({"triggered": False}, sort_keys=True) + "\n", encoding="utf-8"
    )

    with socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(3)) as sock:
        sock.bind((args.listen_interface, 0))
        sock.settimeout(0.25)
        while RUNNING:
            try:
                frame = sock.recv(65535)
            except socket.timeout:
                continue
            if marker not in frame:
                continue
            command = [
                "tc",
                "qdisc",
                "replace",
                "dev",
                args.shape_interface,
                "root",
                "tbf",
                "rate",
                args.promoted_rate,
                "burst",
                "256kb",
                "latency",
                "100ms",
            ]
            completed = subprocess.run(command, capture_output=True, text=True)
            result = {
                "triggered": completed.returncode == 0,
                "time_ns": time.time_ns(),
                "marker": args.marker,
                "promoted_rate": args.promoted_rate,
                "command_returncode": completed.returncode,
                "command_stderr": completed.stderr.strip(),
            }
            args.event_file.write_text(
                json.dumps(result, indent=2, sort_keys=True) + "\n",
                encoding="utf-8",
            )
            return completed.returncode
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

