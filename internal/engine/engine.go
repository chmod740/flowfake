package engine

import (
	"fmt"
	"net/netip"
	"sync"
	"time"

	"github.com/chmod740/flowfake/internal/config"
	"github.com/chmod740/flowfake/internal/packet"
	"github.com/chmod740/flowfake/internal/payload"
)

const (
	HookPreRouting  = 0
	HookPostRouting = 4
)

type Outcome struct {
	Matched  bool
	Injected [][]byte
	Modified []byte
}

type flowEntry struct {
	count   int
	expires time.Time
	ttl     uint8
}

const maxTrackedFlows = 8192

type Processor struct {
	cfg      config.Config
	tcpPorts []config.PortRange
	udpPorts []config.PortRange
	tcpData  *payload.Rotator
	udpData  *payload.Rotator

	mu    sync.Mutex
	flows map[string]flowEntry
}

func New(cfg config.Config) (*Processor, error) {
	p := &Processor{cfg: cfg, flows: make(map[string]flowEntry)}
	var err error
	if cfg.TCP.Enabled {
		p.tcpPorts, err = config.ParsePorts(cfg.TCP.Ports)
		if err != nil {
			return nil, err
		}
		p.tcpData, err = payload.New(cfg.TCP.NormalizedPayloads())
		if err != nil {
			return nil, fmt.Errorf("tcp payload: %w", err)
		}
	}
	if cfg.UDP.Enabled {
		p.udpPorts, err = config.ParsePorts(cfg.UDP.Ports)
		if err != nil {
			return nil, err
		}
		p.udpData, err = payload.New(cfg.UDP.NormalizedPayloads())
		if err != nil {
			return nil, fmt.Errorf("udp payload: %w", err)
		}
	}
	return p, nil
}

func (p *Processor) Process(protocol string, hook uint8, raw []byte) (Outcome, error) {
	ip, err := packet.Parse(raw)
	if err != nil {
		return Outcome{}, err
	}
	if !p.cfg.IPv6 && ip.Version == 6 {
		return Outcome{}, nil
	}
	switch protocol {
	case "tcp":
		return p.processTCP(hook, ip)
	case "udp":
		return p.processUDP(hook, ip)
	default:
		return Outcome{}, fmt.Errorf("unknown queue protocol %q", protocol)
	}
}

func (p *Processor) processTCP(hook uint8, ip *packet.IP) (Outcome, error) {
	if !p.cfg.TCP.Enabled {
		return Outcome{}, nil
	}
	tcp, err := packet.ParseTCP(ip)
	if err != nil {
		return Outcome{}, err
	}
	isSYN := tcp.Flags&packet.TCPFlagSYN != 0
	isACK := tcp.Flags&packet.TCPFlagACK != 0

	// LAN/client -> WAN SYN: optionally remove an actual TFO cookie. A
	// cookie-request option (kind 34, length 2) is intentionally retained.
	if hook == HookPostRouting && isSYN && !isACK && p.cfg.TCP.Outbound {
		if !config.MatchPort(p.tcpPorts, tcp.DstPort) {
			return Outcome{}, nil
		}
		if len(tcp.Payload) != 0 {
			// SYN data is already application data (normally TCP Fast Open).
			// Do not rewrite it or inject a competing sequence-space payload.
			p.rememberFlow(flowKey("tcp-out-skip", ip.Src, tcp.SrcPort, ip.Dst, tcp.DstPort), 2*time.Minute)
			return Outcome{}, nil
		}
		if p.cfg.TCP.StripTFO {
			modified, changed, err := packet.StripTFOCookie(ip.Raw)
			if err != nil {
				return Outcome{}, err
			}
			if changed {
				return Outcome{Matched: true, Modified: modified}, nil
			}
		}
		return Outcome{}, nil
	}

	// WAN -> LAN/client SYN-ACK for an outbound connection. Emit the fake
	// client request while the real SYN-ACK is still held by NFQUEUE.
	if hook == HookPreRouting && isSYN && isACK && p.cfg.TCP.Outbound {
		if !config.MatchPort(p.tcpPorts, tcp.SrcPort) {
			return Outcome{}, nil
		}
		key := flowKey("tcp-out", ip.Dst, tcp.DstPort, ip.Src, tcp.SrcPort)
		if p.hasFlow(flowKey("tcp-out-skip", ip.Dst, tcp.DstPort, ip.Src, tcp.SrcPort)) {
			return Outcome{}, nil
		}
		if !p.allow(key, p.cfg.TCP.PacketLimit, 2*time.Minute, ip.HopLimit) {
			return Outcome{}, nil
		}
		ttl, ok := p.sendTTL(p.cfg.TCP, ip.HopLimit)
		if !ok {
			return Outcome{}, nil
		}
		data := p.tcpData.Next()
		injected := make([][]byte, 0, p.cfg.TCP.Repeat)
		for range p.cfg.TCP.Repeat {
			fake, err := packet.BuildTaggedTCP(
				ip.Dst, ip.Src, tcp.DstPort, tcp.SrcPort,
				tcp.Ack, tcp.Seq+1, ttl, ip.TrafficClass,
				p.cfg.DecoyTagV4, p.cfg.DecoyTagV6, data,
			)
			if err != nil {
				return Outcome{}, err
			}
			injected = append(injected, fake)
		}
		return Outcome{Matched: true, Injected: injected}, nil
	}

	// Remember the remote path on an inbound SYN. The subsequent SYN-ACK
	// crosses POSTROUTING in the reverse direction.
	if hook == HookPreRouting && isSYN && !isACK && p.cfg.TCP.Inbound {
		if !config.MatchPort(p.tcpPorts, tcp.DstPort) {
			return Outcome{}, nil
		}
		key := flowKey("tcp-in-ttl", ip.Dst, tcp.DstPort, ip.Src, tcp.SrcPort)
		p.rememberTTL(key, ip.HopLimit)
		if len(tcp.Payload) != 0 {
			p.rememberFlow(flowKey("tcp-in-skip", ip.Dst, tcp.DstPort, ip.Src, tcp.SrcPort), 2*time.Minute)
			return Outcome{}, nil
		}
		if p.cfg.TCP.StripTFO {
			modified, changed, err := packet.StripTFOCookie(ip.Raw)
			if err != nil {
				return Outcome{}, err
			}
			if changed {
				return Outcome{Matched: true, Modified: modified}, nil
			}
		}
		return Outcome{}, nil
	}

	// LAN/server -> WAN SYN-ACK for an inbound connection.
	if hook == HookPostRouting && isSYN && isACK && p.cfg.TCP.Inbound {
		if !config.MatchPort(p.tcpPorts, tcp.SrcPort) {
			return Outcome{}, nil
		}
		key := flowKey("tcp-in", ip.Src, tcp.SrcPort, ip.Dst, tcp.DstPort)
		if p.hasFlow(flowKey("tcp-in-skip", ip.Src, tcp.SrcPort, ip.Dst, tcp.DstPort)) {
			return Outcome{}, nil
		}
		if !p.allow(key, p.cfg.TCP.PacketLimit, 2*time.Minute, 0) {
			return Outcome{}, nil
		}
		observed := p.lookupTTL(flowKey("tcp-in-ttl", ip.Src, tcp.SrcPort, ip.Dst, tcp.DstPort))
		ttl, ok := p.sendTTL(p.cfg.TCP, observed)
		if !ok {
			return Outcome{}, nil
		}
		data := p.tcpData.Next()
		injected := make([][]byte, 0, p.cfg.TCP.Repeat)
		for range p.cfg.TCP.Repeat {
			fake, err := packet.BuildTaggedTCP(
				ip.Src, ip.Dst, tcp.SrcPort, tcp.DstPort,
				tcp.Seq+1, tcp.Ack, ttl, ip.TrafficClass,
				p.cfg.DecoyTagV4, p.cfg.DecoyTagV6, data,
			)
			if err != nil {
				return Outcome{}, err
			}
			injected = append(injected, fake)
		}
		return Outcome{Matched: true, Injected: injected}, nil
	}
	return Outcome{}, nil
}

func (p *Processor) processUDP(hook uint8, ip *packet.IP) (Outcome, error) {
	if !p.cfg.UDP.Enabled || !p.cfg.UDP.Outbound {
		return Outcome{}, nil
	}
	udp, err := packet.ParseUDP(ip)
	if err != nil {
		return Outcome{}, err
	}
	// A reply can teach the approximate remote path for subsequent datagrams.
	// The inbound packet itself is never modified and never causes injection.
	if hook == HookPreRouting && p.cfg.UDP.DynamicTTL {
		if !config.MatchPort(p.udpPorts, udp.SrcPort) {
			return Outcome{}, nil
		}
		key := flowKey("udp-out-ttl", ip.Dst, udp.DstPort, ip.Src, udp.SrcPort)
		p.rememberTTL(key, ip.HopLimit)
		return Outcome{}, nil
	}
	if hook != HookPostRouting {
		return Outcome{}, nil
	}
	if !config.MatchPort(p.udpPorts, udp.DstPort) {
		return Outcome{}, nil
	}
	key := flowKey("udp-out", ip.Src, udp.SrcPort, ip.Dst, udp.DstPort)
	observed := p.lookupTTL(flowKey("udp-out-ttl", ip.Src, udp.SrcPort, ip.Dst, udp.DstPort))
	ttl, ok := p.sendTTL(p.cfg.UDP, observed)
	if !ok {
		return Outcome{}, nil
	}
	// An unlearned dynamic packet is not an injection attempt and must not
	// consume packet_limit.
	if !p.allow(key, p.cfg.UDP.PacketLimit, 5*time.Minute, 0) {
		return Outcome{}, nil
	}
	data := p.udpData.Next()
	injected := make([][]byte, 0, p.cfg.UDP.Repeat)
	for range p.cfg.UDP.Repeat {
		fake, err := packet.BuildTaggedUDP(
			ip.Src, ip.Dst, udp.SrcPort, udp.DstPort,
			ttl, ip.TrafficClass, p.cfg.DecoyTagV4, p.cfg.DecoyTagV6, data,
		)
		if err != nil {
			return Outcome{}, err
		}
		injected = append(injected, fake)
	}
	return Outcome{Matched: true, Injected: injected}, nil
}

func (p *Processor) sendTTL(cfg config.Protocol, observed uint8) (uint8, bool) {
	base := uint8(cfg.TTL)
	if observed == 0 {
		if cfg.DynamicTTL {
			// Dynamic mode promises a topology-derived value. Until a reply
			// teaches the path, pass the real packet without guessing.
			return 0, false
		}
		return base, true
	}
	hops := estimateHops(observed)
	if hops < int(base) {
		// This is a local/very-near endpoint. Injecting cannot expire before it.
		return 0, false
	}
	if !cfg.DynamicTTL {
		return base, true
	}
	dynamic := hops * cfg.DynamicPercent / 100
	if dynamic < int(base) {
		dynamic = int(base)
	}
	if dynamic > 255 {
		dynamic = 255
	}
	return uint8(dynamic), true
}

func estimateHops(observed uint8) int {
	switch {
	case observed <= 64:
		return 64 - int(observed)
	case observed <= 128:
		return 128 - int(observed)
	default:
		return 255 - int(observed)
	}
}

func (p *Processor) allow(key string, limit int, lifetime time.Duration, ttl uint8) bool {
	now := time.Now()
	p.mu.Lock()
	defer p.mu.Unlock()
	entry, exists := p.flows[key]
	if exists && !entry.expires.IsZero() && now.After(entry.expires) {
		delete(p.flows, key)
		entry = flowEntry{}
		exists = false
	}
	if !exists && len(p.flows) >= maxTrackedFlows {
		p.pruneExpiredLocked(now)
		if len(p.flows) >= maxTrackedFlows {
			// Capacity pressure must fail open. Evicting a live entry would let
			// that flow bypass packet_limit when its next packet arrives.
			return false
		}
	}
	if entry.count >= limit {
		return false
	}
	entry.count++
	entry.expires = now.Add(lifetime)
	if ttl != 0 {
		entry.ttl = ttl
	}
	p.flows[key] = entry
	return true
}

func (p *Processor) rememberTTL(key string, ttl uint8) {
	p.remember(key, flowEntry{ttl: ttl, expires: time.Now().Add(2 * time.Minute)})
}

func (p *Processor) rememberFlow(key string, lifetime time.Duration) {
	p.remember(key, flowEntry{expires: time.Now().Add(lifetime)})
}

func (p *Processor) remember(key string, entry flowEntry) {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := time.Now()
	if _, exists := p.flows[key]; !exists && len(p.flows) >= maxTrackedFlows {
		p.pruneExpiredLocked(now)
		if len(p.flows) >= maxTrackedFlows {
			return
		}
	}
	p.flows[key] = entry
}

func (p *Processor) lookupTTL(key string) uint8 {
	p.mu.Lock()
	defer p.mu.Unlock()
	entry := p.flows[key]
	if time.Now().After(entry.expires) {
		delete(p.flows, key)
		return 0
	}
	return entry.ttl
}

func (p *Processor) hasFlow(key string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	entry, ok := p.flows[key]
	if !ok {
		return false
	}
	if time.Now().After(entry.expires) {
		delete(p.flows, key)
		return false
	}
	return true
}

func (p *Processor) pruneExpiredLocked(now time.Time) {
	for flow, item := range p.flows {
		if now.After(item.expires) {
			delete(p.flows, flow)
		}
	}
}

func flowKey(prefix string, src netip.Addr, srcPort uint16, dst netip.Addr, dstPort uint16) string {
	return fmt.Sprintf("%s|%s|%d|%s|%d", prefix, src, srcPort, dst, dstPort)
}
