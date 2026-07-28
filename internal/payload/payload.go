package payload

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/chmod740/flowfake/internal/config"
)

type Rotator struct {
	items []rotatorItem
	next  atomic.Uint64
}

type rotatorItem struct {
	spec     config.PayloadSpec
	fallback []byte
	dynamic  bool
}

func New(specs []config.PayloadSpec) (*Rotator, error) {
	if len(specs) == 0 {
		return nil, fmt.Errorf("no payload configured")
	}
	items := make([]rotatorItem, 0, len(specs))
	for _, spec := range specs {
		item, err := Build(spec)
		if err != nil {
			return nil, err
		}
		if len(item) == 0 {
			return nil, fmt.Errorf("%s payload is empty", spec.Type)
		}
		if len(item) > config.MaxPayloadBytes {
			return nil, fmt.Errorf("%s payload is %d bytes; maximum is %d", spec.Type, len(item), config.MaxPayloadBytes)
		}
		kind := strings.ToLower(strings.TrimSpace(spec.Type))
		items = append(items, rotatorItem{
			spec:     spec,
			fallback: item,
			dynamic:  kind == "tls" || kind == "sip",
		})
	}
	return &Rotator{items: items}, nil
}

func (r *Rotator) Next() []byte {
	n := r.next.Add(1) - 1
	item := r.items[n%uint64(len(r.items))]
	if item.dynamic {
		if fresh, err := Build(item.spec); err == nil {
			return fresh
		}
	}
	return append([]byte(nil), item.fallback...)
}

func Build(spec config.PayloadSpec) ([]byte, error) {
	switch strings.ToLower(strings.TrimSpace(spec.Type)) {
	case "http":
		host := firstNonEmpty(spec.Hostname, spec.Value, "speedtest.net")
		if err := config.ValidateHostname(host); err != nil {
			return nil, fmt.Errorf("http hostname: %w", err)
		}
		return []byte("GET / HTTP/1.1\r\nHost: " + host +
			"\r\nUser-Agent: Mozilla/5.0\r\nAccept: */*\r\nConnection: keep-alive\r\n\r\n"), nil
	case "tls":
		host := firstNonEmpty(spec.Hostname, spec.Value, "speedtest.net")
		if err := config.ValidateHostname(host); err != nil {
			return nil, fmt.Errorf("tls hostname: %w", err)
		}
		return clientHello(host)
	case "sip":
		uri := firstNonEmpty(spec.SIPURI, spec.Value, "10086@ims.mnc000.mcc460.3gppnetwork.org")
		return sipInvite(uri), nil
	case "custom":
		return custom(spec)
	default:
		return nil, fmt.Errorf("unsupported payload type %q", spec.Type)
	}
}

func custom(spec config.PayloadSpec) ([]byte, error) {
	if spec.File != "" {
		if err := config.ValidatePayloadFile(spec.File); err != nil {
			return nil, fmt.Errorf("payload file: %w", err)
		}
		info, err := os.Lstat(spec.File)
		if err != nil {
			return nil, fmt.Errorf("stat payload file: %w", err)
		}
		if !info.Mode().IsRegular() {
			return nil, fmt.Errorf("payload file must be a regular file")
		}
		data, err := os.ReadFile(spec.File)
		if err != nil {
			return nil, fmt.Errorf("read payload file: %w", err)
		}
		return data, nil
	}
	value := spec.Value
	switch {
	case strings.HasPrefix(value, "hex:"):
		data, err := hex.DecodeString(strings.TrimSpace(strings.TrimPrefix(value, "hex:")))
		if err != nil {
			return nil, fmt.Errorf("decode hex payload: %w", err)
		}
		return data, nil
	case strings.HasPrefix(value, "base64:"):
		data, err := base64.StdEncoding.DecodeString(strings.TrimSpace(strings.TrimPrefix(value, "base64:")))
		if err != nil {
			return nil, fmt.Errorf("decode base64 payload: %w", err)
		}
		return data, nil
	default:
		return []byte(value), nil
	}
}

func sipInvite(uri string) []byte {
	lower := strings.ToLower(uri)
	if !strings.HasPrefix(lower, "sip:") && !strings.HasPrefix(lower, "sips:") {
		uri = "sip:" + uri
	}
	branch := randomHex(8)
	tag := randomHex(6)
	callID := randomHex(12) + "@192.0.2.1"
	body := "v=0\r\n" +
		"o=flowfake 0 0 IN IP4 192.0.2.1\r\n" +
		"s=FlowFake\r\n" +
		"c=IN IP4 192.0.2.1\r\n" +
		"t=0 0\r\n" +
		"m=audio 40000 RTP/AVP 0\r\n" +
		"a=rtpmap:0 PCMU/8000\r\n"
	head := "INVITE " + uri + " SIP/2.0\r\n" +
		"Via: SIP/2.0/UDP 192.0.2.1:5060;branch=z9hG4bK" + branch + "\r\n" +
		"Max-Forwards: 70\r\n" +
		"From: <sip:flowfake@192.0.2.1>;tag=" + tag + "\r\n" +
		"To: <" + uri + ">\r\n" +
		"Call-ID: " + callID + "\r\n" +
		"CSeq: 1 INVITE\r\n" +
		"Contact: <sip:flowfake@192.0.2.1:5060>\r\n" +
		"Content-Type: application/sdp\r\n" +
		"Content-Length: " + strconv.Itoa(len(body)) + "\r\n\r\n"
	return []byte(head + body)
}

func clientHello(host string) ([]byte, error) {
	var randomBytes [32]byte
	if _, err := rand.Read(randomBytes[:]); err != nil {
		return nil, fmt.Errorf("tls random: %w", err)
	}

	sniName := []byte(host)
	sniList := appendU16(nil, uint16(1+2+len(sniName)))
	sniList = append(sniList, 0)
	sniList = appendU16(sniList, uint16(len(sniName)))
	sniList = append(sniList, sniName...)
	sni := extension(0x0000, sniList)

	versions := extension(0x002b, []byte{4, 0x03, 0x04, 0x03, 0x03})
	groups := extension(0x000a, []byte{0, 4, 0, 0x1d, 0, 0x17})
	pointFormats := extension(0x000b, []byte{1, 0})
	sigAlgs := extension(0x000d, []byte{0, 6, 0x04, 0x03, 0x08, 0x04, 0x04, 0x01})
	extensions := bytes.Join([][]byte{sni, versions, groups, pointFormats, sigAlgs}, nil)

	body := []byte{0x03, 0x03}
	body = append(body, randomBytes[:]...)
	body = append(body, 0) // session id
	ciphers := []byte{0x13, 0x01, 0x13, 0x02, 0xc0, 0x2f, 0x00, 0x9e}
	body = appendU16(body, uint16(len(ciphers)))
	body = append(body, ciphers...)
	body = append(body, 1, 0) // one null compression method
	body = appendU16(body, uint16(len(extensions)))
	body = append(body, extensions...)

	handshake := []byte{0x01, byte(len(body) >> 16), byte(len(body) >> 8), byte(len(body))}
	handshake = append(handshake, body...)
	record := []byte{0x16, 0x03, 0x01}
	record = appendU16(record, uint16(len(handshake)))
	return append(record, handshake...), nil
}

func extension(kind uint16, value []byte) []byte {
	out := appendU16(nil, kind)
	out = appendU16(out, uint16(len(value)))
	return append(out, value...)
}

func appendU16(dst []byte, value uint16) []byte {
	var b [2]byte
	binary.BigEndian.PutUint16(b[:], value)
	return append(dst, b[:]...)
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return strings.TrimSpace(value)
		}
	}
	return ""
}

func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return fmt.Sprintf("%x", time.Now().UnixNano())
	}
	return hex.EncodeToString(b)
}
