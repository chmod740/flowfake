package packet

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"sync/atomic"
)

const (
	ProtocolTCP = 6
	ProtocolUDP = 17

	TCPFlagFIN = 0x01
	TCPFlagSYN = 0x02
	TCPFlagRST = 0x04
	TCPFlagPSH = 0x08
	TCPFlagACK = 0x10
)

var packetID atomic.Uint32

type IP struct {
	Version         int
	TrafficClass    uint8
	HopLimit        uint8
	Protocol        uint8
	Src             netip.Addr
	Dst             netip.Addr
	TransportOffset int
	Transport       []byte
	Raw             []byte
}

type TCP struct {
	SrcPort   uint16
	DstPort   uint16
	Seq       uint32
	Ack       uint32
	Flags     uint8
	Window    uint16
	HeaderLen int
	Payload   []byte
	IP        *IP
}

type UDP struct {
	SrcPort uint16
	DstPort uint16
	Length  uint16
	Payload []byte
	IP      *IP
}

func Parse(raw []byte) (*IP, error) {
	if len(raw) < 1 {
		return nil, errors.New("empty network packet")
	}
	switch raw[0] >> 4 {
	case 4:
		return parseIPv4(raw)
	case 6:
		return parseIPv6(raw)
	default:
		return nil, fmt.Errorf("unsupported IP version %d", raw[0]>>4)
	}
}

func parseIPv4(raw []byte) (*IP, error) {
	if len(raw) < 20 {
		return nil, errors.New("short IPv4 header")
	}
	hlen := int(raw[0]&0x0f) * 4
	if hlen < 20 || hlen > len(raw) {
		return nil, fmt.Errorf("invalid IPv4 header length %d", hlen)
	}
	total := int(binary.BigEndian.Uint16(raw[2:4]))
	if total < hlen || total > len(raw) {
		return nil, fmt.Errorf("invalid IPv4 total length %d (captured %d)", total, len(raw))
	}
	fragment := binary.BigEndian.Uint16(raw[6:8])
	if fragment&0x3fff != 0 {
		return nil, errors.New("fragmented IPv4 packet")
	}
	src, ok := netip.AddrFromSlice(raw[12:16])
	if !ok {
		return nil, errors.New("invalid IPv4 source")
	}
	dst, ok := netip.AddrFromSlice(raw[16:20])
	if !ok {
		return nil, errors.New("invalid IPv4 destination")
	}
	trimmed := raw[:total]
	return &IP{
		Version:         4,
		TrafficClass:    raw[1],
		HopLimit:        raw[8],
		Protocol:        raw[9],
		Src:             src.Unmap(),
		Dst:             dst.Unmap(),
		TransportOffset: hlen,
		Transport:       trimmed[hlen:],
		Raw:             trimmed,
	}, nil
}

func parseIPv6(raw []byte) (*IP, error) {
	if len(raw) < 40 {
		return nil, errors.New("short IPv6 header")
	}
	total := 40 + int(binary.BigEndian.Uint16(raw[4:6]))
	if total < 40 || total > len(raw) {
		return nil, fmt.Errorf("invalid IPv6 payload length %d (captured %d)", total-40, len(raw))
	}
	src, ok := netip.AddrFromSlice(raw[8:24])
	if !ok {
		return nil, errors.New("invalid IPv6 source")
	}
	dst, ok := netip.AddrFromSlice(raw[24:40])
	if !ok {
		return nil, errors.New("invalid IPv6 destination")
	}
	next := raw[6]
	offset := 40
	for isIPv6Extension(next) {
		if offset+2 > total {
			return nil, errors.New("short IPv6 extension header")
		}
		current := next
		next = raw[offset]
		var size int
		switch current {
		case 44: // fragment
			size = 8
			if offset+size > total {
				return nil, errors.New("short IPv6 fragment header")
			}
			return nil, errors.New("fragmented IPv6 packet")
		case 51: // AH
			size = (int(raw[offset+1]) + 2) * 4
		default:
			size = (int(raw[offset+1]) + 1) * 8
		}
		if size < 8 || offset+size > total {
			return nil, errors.New("invalid IPv6 extension length")
		}
		offset += size
	}
	trimmed := raw[:total]
	return &IP{
		Version:         6,
		TrafficClass:    (raw[0]&0x0f)<<4 | raw[1]>>4,
		HopLimit:        raw[7],
		Protocol:        next,
		Src:             src,
		Dst:             dst,
		TransportOffset: offset,
		Transport:       trimmed[offset:],
		Raw:             trimmed,
	}, nil
}

func isIPv6Extension(next uint8) bool {
	switch next {
	case 0, 43, 44, 51, 60:
		return true
	default:
		return false
	}
}

func ParseTCP(ip *IP) (*TCP, error) {
	if ip.Protocol != ProtocolTCP {
		return nil, fmt.Errorf("IP protocol is %d, not TCP", ip.Protocol)
	}
	if len(ip.Transport) < 20 {
		return nil, errors.New("short TCP header")
	}
	hlen := int(ip.Transport[12]>>4) * 4
	if hlen < 20 || hlen > len(ip.Transport) {
		return nil, fmt.Errorf("invalid TCP header length %d", hlen)
	}
	return &TCP{
		SrcPort:   binary.BigEndian.Uint16(ip.Transport[0:2]),
		DstPort:   binary.BigEndian.Uint16(ip.Transport[2:4]),
		Seq:       binary.BigEndian.Uint32(ip.Transport[4:8]),
		Ack:       binary.BigEndian.Uint32(ip.Transport[8:12]),
		Flags:     ip.Transport[13],
		Window:    binary.BigEndian.Uint16(ip.Transport[14:16]),
		HeaderLen: hlen,
		Payload:   ip.Transport[hlen:],
		IP:        ip,
	}, nil
}

func ParseUDP(ip *IP) (*UDP, error) {
	if ip.Protocol != ProtocolUDP {
		return nil, fmt.Errorf("IP protocol is %d, not UDP", ip.Protocol)
	}
	if len(ip.Transport) < 8 {
		return nil, errors.New("short UDP header")
	}
	length := int(binary.BigEndian.Uint16(ip.Transport[4:6]))
	if length < 8 || length > len(ip.Transport) {
		return nil, fmt.Errorf("invalid UDP length %d (transport %d)", length, len(ip.Transport))
	}
	return &UDP{
		SrcPort: binary.BigEndian.Uint16(ip.Transport[0:2]),
		DstPort: binary.BigEndian.Uint16(ip.Transport[2:4]),
		Length:  uint16(length),
		Payload: ip.Transport[8:length],
		IP:      ip,
	}, nil
}

func BuildTCP(src, dst netip.Addr, srcPort, dstPort uint16, seq, ack uint32, ttl, trafficClass uint8, data []byte) ([]byte, error) {
	return BuildTaggedTCP(src, dst, srcPort, dstPort, seq, ack, ttl, trafficClass, 0, 0, data)
}

// BuildTaggedTCP builds an injected TCP decoy. IPv4ID and IPv6FlowLabel make
// ICMP errors quoting this packet distinguishable from errors for the real
// connection that shares its five-tuple.
func BuildTaggedTCP(src, dst netip.Addr, srcPort, dstPort uint16, seq, ack uint32, ttl, trafficClass uint8, ipv4ID uint16, ipv6FlowLabel uint32, data []byte) ([]byte, error) {
	transport := make([]byte, 20+len(data))
	binary.BigEndian.PutUint16(transport[0:2], srcPort)
	binary.BigEndian.PutUint16(transport[2:4], dstPort)
	binary.BigEndian.PutUint32(transport[4:8], seq)
	binary.BigEndian.PutUint32(transport[8:12], ack)
	transport[12] = 5 << 4
	transport[13] = TCPFlagPSH | TCPFlagACK
	binary.BigEndian.PutUint16(transport[14:16], 128)
	copy(transport[20:], data)
	return buildIP(src, dst, ProtocolTCP, ttl, trafficClass, ipv4ID, ipv6FlowLabel, transport)
}

func BuildUDP(src, dst netip.Addr, srcPort, dstPort uint16, ttl, trafficClass uint8, data []byte) ([]byte, error) {
	return BuildTaggedUDP(src, dst, srcPort, dstPort, ttl, trafficClass, 0, 0, data)
}

// BuildTaggedUDP is the UDP counterpart to BuildTaggedTCP.
func BuildTaggedUDP(src, dst netip.Addr, srcPort, dstPort uint16, ttl, trafficClass uint8, ipv4ID uint16, ipv6FlowLabel uint32, data []byte) ([]byte, error) {
	if len(data)+8 > 65535 {
		return nil, errors.New("UDP payload is too large")
	}
	transport := make([]byte, 8+len(data))
	binary.BigEndian.PutUint16(transport[0:2], srcPort)
	binary.BigEndian.PutUint16(transport[2:4], dstPort)
	binary.BigEndian.PutUint16(transport[4:6], uint16(len(transport)))
	copy(transport[8:], data)
	return buildIP(src, dst, ProtocolUDP, ttl, trafficClass, ipv4ID, ipv6FlowLabel, transport)
}

func buildIP(src, dst netip.Addr, protocol, ttl, trafficClass uint8, ipv4ID uint16, ipv6FlowLabel uint32, transport []byte) ([]byte, error) {
	if !src.IsValid() || !dst.IsValid() || src.Is4() != dst.Is4() {
		return nil, errors.New("source and destination address families differ")
	}
	if ttl == 0 {
		return nil, errors.New("TTL/hop limit must not be zero")
	}
	var packet []byte
	if src.Is4() {
		if len(transport)+20 > 65535 {
			return nil, errors.New("IPv4 packet is too large")
		}
		packet = make([]byte, 20+len(transport))
		packet[0] = 0x45
		packet[1] = trafficClass
		binary.BigEndian.PutUint16(packet[2:4], uint16(len(packet)))
		id := ipv4ID
		if id == 0 {
			id = uint16(packetID.Add(1))
		}
		binary.BigEndian.PutUint16(packet[4:6], id)
		binary.BigEndian.PutUint16(packet[6:8], 0x4000)
		packet[8] = ttl
		packet[9] = protocol
		src4 := src.As4()
		dst4 := dst.As4()
		copy(packet[12:16], src4[:])
		copy(packet[16:20], dst4[:])
		copy(packet[20:], transport)
		binary.BigEndian.PutUint16(packet[10:12], checksum(packet[:20]))
	} else {
		if len(transport) > 65535 {
			return nil, errors.New("IPv6 payload is too large")
		}
		packet = make([]byte, 40+len(transport))
		if ipv6FlowLabel > 0xfffff {
			return nil, errors.New("IPv6 flow-label tag exceeds 20 bits")
		}
		packet[0] = 0x60 | trafficClass>>4
		packet[1] = trafficClass<<4 | byte(ipv6FlowLabel>>16)
		packet[2] = byte(ipv6FlowLabel >> 8)
		packet[3] = byte(ipv6FlowLabel)
		binary.BigEndian.PutUint16(packet[4:6], uint16(len(transport)))
		packet[6] = protocol
		packet[7] = ttl
		src6 := src.As16()
		dst6 := dst.As16()
		copy(packet[8:24], src6[:])
		copy(packet[24:40], dst6[:])
		copy(packet[40:], transport)
	}
	offset := 20
	if src.Is6() {
		offset = 40
	}
	sum := transportChecksum(src, dst, protocol, packet[offset:])
	if protocol == ProtocolTCP {
		binary.BigEndian.PutUint16(packet[offset+16:offset+18], sum)
	} else {
		if sum == 0 {
			sum = 0xffff
		}
		binary.BigEndian.PutUint16(packet[offset+6:offset+8], sum)
	}
	return packet, nil
}

// StripTFOCookie replaces a TCP Fast Open cookie option with NOP bytes and
// recomputes the transport checksum. The option layout and packet length stay
// unchanged so the NFQUEUE modified verdict is safe.
func StripTFOCookie(raw []byte) ([]byte, bool, error) {
	ip, err := Parse(raw)
	if err != nil {
		return nil, false, err
	}
	tcp, err := ParseTCP(ip)
	if err != nil {
		return nil, false, err
	}
	if tcp.Flags&TCPFlagSYN == 0 || tcp.HeaderLen == 20 {
		return raw, false, nil
	}
	out := append([]byte(nil), ip.Raw...)
	options := out[ip.TransportOffset+20 : ip.TransportOffset+tcp.HeaderLen]
	changed := false
	for i := 0; i < len(options); {
		switch options[i] {
		case 0:
			i = len(options)
		case 1:
			i++
		default:
			if i+1 >= len(options) {
				return nil, false, errors.New("truncated TCP option")
			}
			size := int(options[i+1])
			if size < 2 || i+size > len(options) {
				return nil, false, errors.New("invalid TCP option length")
			}
			if options[i] == 34 && size > 2 {
				for j := i; j < i+size; j++ {
					options[j] = 1
				}
				changed = true
			}
			i += size
		}
	}
	if !changed {
		return raw, false, nil
	}
	if err := RecalculateChecksums(out); err != nil {
		return nil, false, err
	}
	return out, true, nil
}

func RecalculateChecksums(raw []byte) error {
	ip, err := Parse(raw)
	if err != nil {
		return err
	}
	switch ip.Protocol {
	case ProtocolTCP:
		if len(ip.Transport) < 20 {
			return errors.New("short TCP segment")
		}
		ip.Transport[16], ip.Transport[17] = 0, 0
		binary.BigEndian.PutUint16(ip.Transport[16:18], transportChecksum(ip.Src, ip.Dst, ProtocolTCP, ip.Transport))
	case ProtocolUDP:
		if len(ip.Transport) < 8 {
			return errors.New("short UDP datagram")
		}
		ip.Transport[6], ip.Transport[7] = 0, 0
		sum := transportChecksum(ip.Src, ip.Dst, ProtocolUDP, ip.Transport)
		if sum == 0 {
			sum = 0xffff
		}
		binary.BigEndian.PutUint16(ip.Transport[6:8], sum)
	default:
		return fmt.Errorf("unsupported transport protocol %d", ip.Protocol)
	}
	if ip.Version == 4 {
		hlen := ip.TransportOffset
		ip.Raw[10], ip.Raw[11] = 0, 0
		binary.BigEndian.PutUint16(ip.Raw[10:12], checksum(ip.Raw[:hlen]))
	}
	return nil
}

func ValidChecksums(raw []byte) error {
	ip, err := Parse(raw)
	if err != nil {
		return err
	}
	if ip.Version == 4 && checksum(ip.Raw[:ip.TransportOffset]) != 0 {
		return errors.New("invalid IPv4 header checksum")
	}
	switch ip.Protocol {
	case ProtocolTCP:
		if transportChecksum(ip.Src, ip.Dst, ProtocolTCP, ip.Transport) != 0 {
			return errors.New("invalid TCP checksum")
		}
	case ProtocolUDP:
		got := binary.BigEndian.Uint16(ip.Transport[6:8])
		if ip.Version == 6 && got == 0 {
			return errors.New("missing IPv6 UDP checksum")
		}
		if got != 0 && transportChecksum(ip.Src, ip.Dst, ProtocolUDP, ip.Transport) != 0 {
			return errors.New("invalid UDP checksum")
		}
	default:
		return fmt.Errorf("unsupported transport protocol %d", ip.Protocol)
	}
	return nil
}

func transportChecksum(src, dst netip.Addr, protocol uint8, transport []byte) uint16 {
	sum := uint32(0)
	if src.Is4() {
		a := src.As4()
		b := dst.As4()
		sum = addBytes(sum, a[:])
		sum = addBytes(sum, b[:])
		sum += uint32(protocol)
		sum += uint32(len(transport))
	} else {
		a := src.As16()
		b := dst.As16()
		sum = addBytes(sum, a[:])
		sum = addBytes(sum, b[:])
		sum += uint32(len(transport))
		sum += uint32(protocol)
	}
	sum = addBytes(sum, transport)
	return fold(sum)
}

func checksum(data []byte) uint16 {
	return fold(addBytes(0, data))
}

func addBytes(sum uint32, data []byte) uint32 {
	for len(data) >= 2 {
		sum += uint32(binary.BigEndian.Uint16(data[:2]))
		data = data[2:]
	}
	if len(data) == 1 {
		sum += uint32(data[0]) << 8
	}
	return sum
}

func fold(sum uint32) uint16 {
	for sum>>16 != 0 {
		sum = (sum & 0xffff) + (sum >> 16)
	}
	return ^uint16(sum)
}
