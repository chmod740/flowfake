//go:build linux

package runtime

import (
	"fmt"
	"net/netip"

	"golang.org/x/sys/unix"
)

type rawSender struct {
	ipv4 int
	ipv6 int
}

func newRawSender(mark uint32, interfaceName string, enableIPv6 bool) (*rawSender, error) {
	s := &rawSender{ipv4: -1, ipv6: -1}
	fd4, err := unix.Socket(unix.AF_INET, unix.SOCK_RAW|unix.SOCK_CLOEXEC|unix.SOCK_NONBLOCK, unix.IPPROTO_RAW)
	if err != nil {
		return nil, fmt.Errorf("open IPv4 raw socket: %w", err)
	}
	s.ipv4 = fd4
	if err := unix.SetsockoptInt(fd4, unix.IPPROTO_IP, unix.IP_HDRINCL, 1); err != nil {
		s.Close()
		return nil, fmt.Errorf("set IPv4 IP_HDRINCL: %w", err)
	}
	if err := unix.SetsockoptInt(fd4, unix.SOL_SOCKET, unix.SO_MARK, int(mark)); err != nil {
		s.Close()
		return nil, fmt.Errorf("set IPv4 SO_MARK: %w", err)
	}
	if interfaceName != "" {
		if err := unix.SetsockoptString(fd4, unix.SOL_SOCKET, unix.SO_BINDTODEVICE, interfaceName); err != nil {
			s.Close()
			return nil, fmt.Errorf("bind IPv4 raw socket to %s: %w", interfaceName, err)
		}
	}

	if enableIPv6 {
		fd6, err := unix.Socket(unix.AF_INET6, unix.SOCK_RAW|unix.SOCK_CLOEXEC|unix.SOCK_NONBLOCK, unix.IPPROTO_RAW)
		if err != nil {
			s.Close()
			return nil, fmt.Errorf("open IPv6 raw socket: %w", err)
		}
		s.ipv6 = fd6
		if err := unix.SetsockoptInt(fd6, unix.IPPROTO_IPV6, unix.IPV6_HDRINCL, 1); err != nil {
			s.Close()
			return nil, fmt.Errorf("set IPv6 IPV6_HDRINCL: %w", err)
		}
		if err := unix.SetsockoptInt(fd6, unix.SOL_SOCKET, unix.SO_MARK, int(mark)); err != nil {
			s.Close()
			return nil, fmt.Errorf("set IPv6 SO_MARK: %w", err)
		}
		if interfaceName != "" {
			if err := unix.SetsockoptString(fd6, unix.SOL_SOCKET, unix.SO_BINDTODEVICE, interfaceName); err != nil {
				s.Close()
				return nil, fmt.Errorf("bind IPv6 raw socket to %s: %w", interfaceName, err)
			}
		}
	}
	return s, nil
}

func (s *rawSender) Send(packet []byte) error {
	if len(packet) < 1 {
		return fmt.Errorf("cannot send empty packet")
	}
	switch packet[0] >> 4 {
	case 4:
		if len(packet) < 20 || s.ipv4 < 0 {
			return fmt.Errorf("invalid or unavailable IPv4 packet")
		}
		addr, ok := netip.AddrFromSlice(packet[16:20])
		if !ok {
			return fmt.Errorf("invalid IPv4 destination")
		}
		a4 := addr.As4()
		dst := &unix.SockaddrInet4{Addr: a4}
		return unix.Sendto(s.ipv4, packet, 0, dst)
	case 6:
		if len(packet) < 40 || s.ipv6 < 0 {
			return fmt.Errorf("invalid or unavailable IPv6 packet")
		}
		addr, ok := netip.AddrFromSlice(packet[24:40])
		if !ok {
			return fmt.Errorf("invalid IPv6 destination")
		}
		a6 := addr.As16()
		dst := &unix.SockaddrInet6{Addr: a6}
		return unix.Sendto(s.ipv6, packet, 0, dst)
	default:
		return fmt.Errorf("unsupported IP version %d", packet[0]>>4)
	}
}

func (s *rawSender) Close() error {
	var first error
	if s.ipv4 >= 0 {
		if err := unix.Close(s.ipv4); err != nil {
			first = err
		}
		s.ipv4 = -1
	}
	if s.ipv6 >= 0 {
		if err := unix.Close(s.ipv6); err != nil && first == nil {
			first = err
		}
		s.ipv6 = -1
	}
	return first
}
