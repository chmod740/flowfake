#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later

"""Validate that FlowFake's LuCI English source and Chinese catalog agree."""

from __future__ import annotations

import ast
import json
import pathlib
import re
import sys
from dataclasses import dataclass


ROOT = pathlib.Path(__file__).resolve().parents[1]
LUCI_ROOT = ROOT / "openwrt/luci-app-flowfake"
VIEW_ROOT = LUCI_ROOT / "htdocs/luci-static/resources/view/flowfake"
POT_PATH = LUCI_ROOT / "po/templates/flowfake.pot"
PO_PATH = LUCI_ROOT / "po/zh_Hans/flowfake.po"
HAN = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
PLACEHOLDER = re.compile(r"%(?:\d+\$)?[ds]")
JS_MESSAGE = re.compile(r"_\(\s*('(?:\\.|[^'\\])*')\s*\)", re.DOTALL)


@dataclass
class POEntry:
    msgid: str = ""
    msgstr: str = ""
    has_msgid: bool = False


def parse_quoted(value: str, path: pathlib.Path, line: int) -> str:
    try:
        parsed = ast.literal_eval(value)
    except (SyntaxError, ValueError) as error:
        raise ValueError(f"{path}:{line}: invalid quoted PO string") from error
    if not isinstance(parsed, str):
        raise ValueError(f"{path}:{line}: PO value is not a string")
    return parsed


def parse_po(path: pathlib.Path) -> dict[str, str]:
    entries: dict[str, str] = {}
    current = POEntry()
    field: str | None = None

    def flush(line: int) -> None:
        nonlocal current, field
        if not current.has_msgid:
            return
        if current.msgid:
            if current.msgid in entries:
                raise ValueError(f"{path}:{line}: duplicate msgid {current.msgid!r}")
            entries[current.msgid] = current.msgstr
        current = POEntry()
        field = None

    for line_number, raw in enumerate(path.read_text().splitlines(), 1):
        line = raw.strip()
        if not line:
            flush(line_number)
        elif line.startswith("#"):
            continue
        elif line.startswith("msgid "):
            flush(line_number)
            current.msgid = parse_quoted(line[6:].strip(), path, line_number)
            current.has_msgid = True
            field = "msgid"
        elif line.startswith("msgstr "):
            current.msgstr = parse_quoted(line[7:].strip(), path, line_number)
            field = "msgstr"
        elif line.startswith('"'):
            if field is None:
                raise ValueError(f"{path}:{line_number}: orphan PO continuation")
            value = parse_quoted(line, path, line_number)
            setattr(current, field, getattr(current, field) + value)
        else:
            raise ValueError(f"{path}:{line_number}: unsupported PO syntax")

    flush(line_number + 1 if "line_number" in locals() else 1)
    return entries


def source_messages() -> set[str]:
    messages: set[str] = set()

    for path in sorted(VIEW_ROOT.glob("*.js")):
        source = path.read_text()
        for literal in JS_MESSAGE.findall(source):
            value = ast.literal_eval(literal)
            if HAN.search(value):
                raise ValueError(f"{path}: Chinese text remains in English msgid {value!r}")
            messages.add(value)

    json_paths = [
        LUCI_ROOT / "root/usr/share/luci/menu.d/luci-app-flowfake.json",
        LUCI_ROOT / "root/usr/share/rpcd/acl.d/luci-app-flowfake.json",
    ]

    def walk(path: pathlib.Path, value: object) -> None:
        if isinstance(value, dict):
            for key, child in value.items():
                if key in {"title", "description"} and isinstance(child, str):
                    if HAN.search(child):
                        raise ValueError(
                            f"{path}: Chinese text remains in English {key} {child!r}"
                        )
                    messages.add(child)
                walk(path, child)
        elif isinstance(value, list):
            for child in value:
                walk(path, child)

    for path in json_paths:
        walk(path, json.loads(path.read_text()))

    return messages


def set_difference(label: str, left: set[str], right: set[str]) -> list[str]:
    missing = sorted(left - right)
    if missing:
        return [f"{label}: {value!r}" for value in missing]
    return []


def main() -> int:
    try:
        source = source_messages()
        template = parse_po(POT_PATH)
        chinese = parse_po(PO_PATH)
    except (OSError, ValueError, json.JSONDecodeError) as error:
        print(f"LuCI i18n validation failed: {error}", file=sys.stderr)
        return 1

    errors: list[str] = []
    errors += set_difference("missing from POT", source, set(template))
    errors += set_difference("stale POT msgid", set(template), source)
    errors += set_difference("missing Chinese translation", source, set(chinese))
    errors += set_difference("stale Chinese msgid", set(chinese), source)

    for msgid in sorted(source):
        msgstr = chinese.get(msgid, "")
        if not msgstr:
            errors.append(f"empty Chinese translation: {msgid!r}")
            continue
        if msgid != msgid.strip() or msgstr != msgstr.strip():
            errors.append(f"leading or trailing whitespace: {msgid!r}")
        if PLACEHOLDER.findall(msgid) != PLACEHOLDER.findall(msgstr):
            errors.append(
                f"placeholder mismatch: {msgid!r} -> {msgstr!r}"
            )

    if errors:
        print("LuCI i18n validation failed:", file=sys.stderr)
        for error in errors:
            print(f"  - {error}", file=sys.stderr)
        return 1

    print(f"PASS: LuCI i18n catalog covers {len(source)} source strings")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
