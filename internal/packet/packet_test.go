package packet

import (
	"encoding/binary"
	"net/netip"
	"testing"
)

func TestBuildAndParseTCPIPv4AndIPv6(t *testing.T) {
	cases := []struct {
		src netip.Addr
		dst netip.Addr
	}{
		{netip.MustParseAddr("192.0.2.10"), netip.MustParseAddr("198.51.100.20")},
		{netip.MustParseAddr("2001:db8::10"), netip.MustParseAddr("2001:db8::20")},
	}
	for _, tc := range cases {
		raw, err := BuildTCP(tc.src, tc.dst, 34567, 443, 100, 200, 3, 0x28, []byte("hello"))
		if err != nil {
			t.Fatal(err)
		}
		if err := ValidChecksums(raw); err != nil {
			t.Fatalf("%s checksum: %v", tc.src, err)
		}
		ip, err := Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		tcp, err := ParseTCP(ip)
		if err != nil {
			t.Fatal(err)
		}
		if tcp.SrcPort != 34567 || tcp.DstPort != 443 || tcp.Seq != 100 || tcp.Ack != 200 {
			t.Fatalf("unexpected TCP tuple/header: %+v", tcp)
		}
		if tcp.Flags != TCPFlagPSH|TCPFlagACK || string(tcp.Payload) != "hello" {
			t.Fatalf("unexpected TCP flags/payload: %#x %q", tcp.Flags, tcp.Payload)
		}
		if ip.HopLimit != 3 || ip.TrafficClass != 0x28 {
			t.Fatalf("unexpected IP metadata: ttl=%d tc=%#x", ip.HopLimit, ip.TrafficClass)
		}
	}
}

func TestBuildUDPHasCorrectLengthAndChecksum(t *testing.T) {
	for _, pair := range [][2]string{
		{"192.0.2.10", "198.51.100.20"},
		{"2001:db8::10", "2001:db8::20"},
	} {
		raw, err := BuildUDP(netip.MustParseAddr(pair[0]), netip.MustParseAddr(pair[1]), 40000, 5060, 2, 0, []byte("SIP"))
		if err != nil {
			t.Fatal(err)
		}
		if err := ValidChecksums(raw); err != nil {
			t.Fatalf("%s checksum: %v", pair[0], err)
		}
		ip, _ := Parse(raw)
		udp, err := ParseUDP(ip)
		if err != nil {
			t.Fatal(err)
		}
		if udp.Length != 11 || int(udp.Length) != len(ip.Transport) {
			t.Fatalf("UDP length=%d transport=%d", udp.Length, len(ip.Transport))
		}
		if string(udp.Payload) != "SIP" {
			t.Fatalf("payload=%q", udp.Payload)
		}
	}
}

func TestTaggedPacketsCarryICMPCorrelationTags(t *testing.T) {
	v4, err := BuildTaggedUDP(
		netip.MustParseAddr("192.0.2.1"), netip.MustParseAddr("198.51.100.2"),
		40000, 5060, 2, 0, 0x4646, 0x46446, []byte("SIP"),
	)
	if err != nil {
		t.Fatal(err)
	}
	if got := binary.BigEndian.Uint16(v4[4:6]); got != 0x4646 {
		t.Fatalf("IPv4 decoy ID=%#x, want 0x4646", got)
	}

	v6, err := BuildTaggedTCP(
		netip.MustParseAddr("2001:db8::1"), netip.MustParseAddr("2001:db8::2"),
		40000, 443, 1, 2, 2, 0, 0x4646, 0x46446, []byte("GET /"),
	)
	if err != nil {
		t.Fatal(err)
	}
	gotFlowLabel := uint32(v6[1]&0x0f)<<16 | uint32(v6[2])<<8 | uint32(v6[3])
	if gotFlowLabel != 0x46446 {
		t.Fatalf("IPv6 decoy flow label=%#x, want 0x46446", gotFlowLabel)
	}
}

func TestStripTFOCookie(t *testing.T) {
	src := netip.MustParseAddr("192.0.2.10")
	dst := netip.MustParseAddr("198.51.100.20")
	transport := make([]byte, 32)
	binary.BigEndian.PutUint16(transport[0:2], 34567)
	binary.BigEndian.PutUint16(transport[2:4], 443)
	transport[12] = 8 << 4
	transport[13] = TCPFlagSYN
	// MSS followed by a 6-byte Fast Open cookie and padding.
	copy(transport[20:], []byte{2, 4, 0x05, 0xb4, 34, 6, 1, 2, 3, 4, 1, 1})
	raw, err := buildIP(src, dst, ProtocolTCP, 64, 0, 0, 0, transport)
	if err != nil {
		t.Fatal(err)
	}
	out, changed, err := StripTFOCookie(raw)
	if err != nil {
		t.Fatal(err)
	}
	if !changed {
		t.Fatal("TFO cookie was not stripped")
	}
	for i, value := range out[44:50] {
		if value != 1 {
			t.Fatalf("stripped option byte %d=%d, want NOP", i, value)
		}
	}
	if err := ValidChecksums(out); err != nil {
		t.Fatal(err)
	}
}

func TestStripTFORequestIsRetained(t *testing.T) {
	src := netip.MustParseAddr("192.0.2.10")
	dst := netip.MustParseAddr("198.51.100.20")
	transport := make([]byte, 24)
	transport[12] = 6 << 4
	transport[13] = TCPFlagSYN
	copy(transport[20:], []byte{34, 2, 1, 1})
	raw, err := buildIP(src, dst, ProtocolTCP, 64, 0, 0, 0, transport)
	if err != nil {
		t.Fatal(err)
	}
	_, changed, err := StripTFOCookie(raw)
	if err != nil {
		t.Fatal(err)
	}
	if changed {
		t.Fatal("TFO cookie request should not be stripped")
	}
}
