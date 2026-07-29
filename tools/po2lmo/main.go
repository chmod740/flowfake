// SPDX-License-Identifier: Apache-2.0
//
// Copyright (C) 2009-2012 Jo-Philipp Wich <jow@openwrt.org>
// Copyright (C) 2026 FlowFake contributors
//
// The LMO hashing and binary-layout portions are a modified Go port of LuCI's
// po2lmo.c and lib/lmo.c. See LICENSES/Apache-2.0.txt.

// po2lmo converts the singular gettext entries used by FlowFake into a LuCI
// Machine Object catalog. It keeps the standalone release packager independent
// from an OpenWrt buildroot while producing the same on-device format.
package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
	"strconv"
	"strings"
)

type message struct {
	id    string
	value string
	fuzzy bool
}

type indexEntry struct {
	keyID  uint32
	value  uint32
	offset uint32
	length uint32
}

func parseQuoted(value string) (string, error) {
	value = strings.TrimSpace(value)
	if len(value) < 2 || value[0] != '"' {
		return "", fmt.Errorf("expected quoted PO string, got %q", value)
	}

	decoded, err := strconv.Unquote(value)
	if err != nil {
		return "", fmt.Errorf("invalid PO string %q: %w", value, err)
	}

	return decoded, nil
}

func parsePO(r io.Reader) ([]message, error) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 4096), 1024*1024)

	var messages []message
	var current message
	var field *string
	var haveEntry bool

	flush := func() error {
		if !haveEntry {
			return nil
		}
		if current.id == "" {
			for _, header := range strings.Split(current.value, "\n") {
				if strings.HasPrefix(header, "Plural-Forms: ") {
					messages = append(messages, message{
						value: strings.TrimPrefix(header, "Plural-Forms: "),
					})
					break
				}
			}
			current = message{}
			field = nil
			haveEntry = false
			return nil
		}
		if current.id != "" && current.value == "" && !current.fuzzy {
			return fmt.Errorf("msgid %q has an empty msgstr", current.id)
		}
		if current.id != "" && !current.fuzzy {
			messages = append(messages, current)
		}
		current = message{}
		field = nil
		haveEntry = false
		return nil
	}

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())

		switch {
		case line == "":
			if err := flush(); err != nil {
				return nil, err
			}
		case strings.HasPrefix(line, "#,") && strings.Contains(line, "fuzzy"):
			current.fuzzy = true
		case strings.HasPrefix(line, "#"):
			continue
		case strings.HasPrefix(line, "msgctxt "):
			return nil, errors.New("msgctxt is not supported by the FlowFake catalog")
		case strings.HasPrefix(line, "msgid_plural "), strings.HasPrefix(line, "msgstr["):
			return nil, errors.New("plural PO entries are not supported by the FlowFake catalog")
		case strings.HasPrefix(line, "msgid "):
			if haveEntry {
				if err := flush(); err != nil {
					return nil, err
				}
			}
			value, err := parseQuoted(strings.TrimPrefix(line, "msgid "))
			if err != nil {
				return nil, err
			}
			current.id = value
			field = &current.id
			haveEntry = true
		case strings.HasPrefix(line, "msgstr "):
			value, err := parseQuoted(strings.TrimPrefix(line, "msgstr "))
			if err != nil {
				return nil, err
			}
			current.value = value
			field = &current.value
			haveEntry = true
		case strings.HasPrefix(line, "\""):
			if field == nil {
				return nil, fmt.Errorf("orphan PO continuation %q", line)
			}
			value, err := parseQuoted(line)
			if err != nil {
				return nil, err
			}
			*field += value
		default:
			return nil, fmt.Errorf("unsupported PO line %q", line)
		}
	}

	if err := scanner.Err(); err != nil {
		return nil, err
	}
	if err := flush(); err != nil {
		return nil, err
	}

	return messages, nil
}

func get16(data []byte) uint32 {
	return uint32(data[0]) | uint32(data[1])<<8
}

// sfhHash is Paul Hsieh's SuperFastHash as used by LuCI's official po2lmo.
func sfhHash(data []byte) uint32 {
	hash := uint32(len(data))
	remaining := len(data) & 3
	blocks := len(data) >> 2
	offset := 0

	for ; blocks > 0; blocks-- {
		hash += get16(data[offset:])
		tmp := (get16(data[offset+2:]) << 11) ^ hash
		hash = (hash << 16) ^ tmp
		offset += 4
		hash += hash >> 11
	}

	switch remaining {
	case 3:
		hash += get16(data[offset:])
		hash ^= hash << 16
		hash ^= uint32(int32(int8(data[offset+2])) << 18)
		hash += hash >> 11
	case 2:
		hash += get16(data[offset:])
		hash ^= hash << 11
		hash += hash >> 17
	case 1:
		hash += uint32(int32(int8(data[offset])))
		hash ^= hash << 10
		hash += hash >> 1
	}

	hash ^= hash << 3
	hash += hash >> 5
	hash ^= hash << 4
	hash += hash >> 17
	hash ^= hash << 25
	hash += hash >> 6

	return hash
}

func compile(messages []message) ([]byte, error) {
	var values bytes.Buffer
	entries := make([]indexEntry, 0, len(messages))
	seen := make(map[string]struct{}, len(messages))

	for _, item := range messages {
		if _, exists := seen[item.id]; exists {
			return nil, fmt.Errorf("duplicate msgid %q", item.id)
		}
		seen[item.id] = struct{}{}

		if item.id != "" && item.id == item.value {
			continue
		}

		offset := values.Len()
		if _, err := values.WriteString(item.value); err != nil {
			return nil, err
		}
		for values.Len()%4 != 0 {
			if err := values.WriteByte(0); err != nil {
				return nil, err
			}
		}

		entries = append(entries, indexEntry{
			keyID:  sfhHash([]byte(item.id)),
			value:  1,
			offset: uint32(offset),
			length: uint32(len([]byte(item.value))),
		})
		if item.id == "" {
			entries[len(entries)-1].value = 0
		}
	}

	if len(entries) == 0 {
		return nil, errors.New("catalog contains no translated entries")
	}

	sort.Slice(entries, func(i, j int) bool {
		return entries[i].keyID < entries[j].keyID
	})
	for i := 1; i < len(entries); i++ {
		if entries[i-1].keyID == entries[i].keyID {
			return nil, fmt.Errorf("LMO key hash collision: 0x%08x", entries[i].keyID)
		}
	}

	var output bytes.Buffer
	if _, err := output.Write(values.Bytes()); err != nil {
		return nil, err
	}
	for _, entry := range entries {
		for _, value := range []uint32{
			entry.keyID, entry.value, entry.offset, entry.length,
		} {
			if err := binary.Write(&output, binary.BigEndian, value); err != nil {
				return nil, err
			}
		}
	}
	if err := binary.Write(&output, binary.BigEndian, uint32(values.Len())); err != nil {
		return nil, err
	}

	return output.Bytes(), nil
}

func run(inputPath, outputPath string) error {
	input, err := os.Open(inputPath)
	if err != nil {
		return err
	}
	defer input.Close()

	messages, err := parsePO(input)
	if err != nil {
		return err
	}
	catalog, err := compile(messages)
	if err != nil {
		return err
	}

	temporary := outputPath + ".tmp"
	if err := os.WriteFile(temporary, catalog, 0o644); err != nil {
		return err
	}
	if err := os.Rename(temporary, outputPath); err != nil {
		_ = os.Remove(temporary)
		return err
	}

	return nil
}

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintf(os.Stderr, "usage: %s input.po output.lmo\n", os.Args[0])
		os.Exit(2)
	}
	if err := run(os.Args[1], os.Args[2]); err != nil {
		fmt.Fprintf(os.Stderr, "po2lmo: %v\n", err)
		os.Exit(1)
	}
}
