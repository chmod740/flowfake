package engine

import (
	"encoding/binary"
	"net/netip"
	"strings"
	"testing"

	"github.com/chmod740/flowfake/internal/config"
	"github.com/chmod740/flowfake/internal/packet"
)

func TestOutboundTCPSYNACKInjectsBeforeVerdictPayload(t *testing.T) {
	cfg := config.Defaults()
	cfg.TCP.Hostname = "speed.example"
	cfg.TCP.Ports = "443"
	cfg.TCP.Repeat = 2
	processor, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	client := netip.MustParseAddr("192.0.2.10")
	server := netip.MustParseAddr("198.51.100.20")
	synack, err := packet.BuildTCP(server, client, 443, 34567, 5000, 1001, 52, 0x20, nil)
	if err != nil {
		t.Fatal(err)
	}
	synack[33] = packet.TCPFlagSYN | packet.TCPFlagACK
	if err := packet.RecalculateChecksums(synack); err != nil {
		t.Fatal(err)
	}
	out, err := processor.Process("tcp", HookPreRouting, synack)
	if err != nil {
		t.Fatal(err)
	}
	if !out.Matched || len(out.Injected) != 2 || out.Modified != nil {
		t.Fatalf("unexpected outcome: %+v", out)
	}
	for _, raw := range out.Injected {
		if err := packet.ValidChecksums(raw); err != nil {
			t.Fatal(err)
		}
		ip, _ := packet.Parse(raw)
		tcp, _ := packet.ParseTCP(ip)
		if ip.Src != client || ip.Dst != server || tcp.SrcPort != 34567 || tcp.DstPort != 443 {
			t.Fatalf("fake tuple not reversed: %s:%d -> %s:%d", ip.Src, tcp.SrcPort, ip.Dst, tcp.DstPort)
		}
		if tcp.Seq != 1001 || tcp.Ack != 5001 {
			t.Fatalf("fake seq/ack=%d/%d", tcp.Seq, tcp.Ack)
		}
		if ip.HopLimit != 3 || !strings.Contains(string(tcp.Payload), "Host: speed.example") {
			t.Fatalf("unexpected TTL/payload: %d %q", ip.HopLimit, tcp.Payload)
		}
	}
	again, err := processor.Process("tcp", HookPreRouting, synack)
	if err != nil {
		t.Fatal(err)
	}
	if len(again.Injected) != 0 {
		t.Fatal("retransmitted SYN-ACK exceeded packet_limit")
	}
}

func TestUDPInjectsValidDatagramsAndDoesNotModifyOriginal(t *testing.T) {
	cfg := config.Defaults()
	cfg.TCP.Enabled = false
	cfg.UDP.Enabled = true
	cfg.UDP.Ports = "5000"
	cfg.UDP.PacketLimit = 2
	cfg.UDP.Repeat = 2
	cfg.UDP.SIPURI = "10086@example.invalid"
	processor, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	client := netip.MustParseAddr("192.0.2.10")
	server := netip.MustParseAddr("198.51.100.20")
	original, err := packet.BuildUDP(client, server, 40000, 5000, 64, 0, []byte("REAL"))
	if err != nil {
		t.Fatal(err)
	}
	for n := 0; n < 3; n++ {
		out, err := processor.Process("udp", HookPostRouting, original)
		if err != nil {
			t.Fatal(err)
		}
		want := 2
		if n == 2 {
			want = 0
		}
		if len(out.Injected) != want {
			t.Fatalf("event %d: injected=%d want %d", n, len(out.Injected), want)
		}
		if out.Modified != nil {
			t.Fatal("UDP original must be accepted unchanged exactly once")
		}
		for _, raw := range out.Injected {
			if err := packet.ValidChecksums(raw); err != nil {
				t.Fatal(err)
			}
			ip, _ := packet.Parse(raw)
			udp, _ := packet.ParseUDP(ip)
			if int(udp.Length) != len(ip.Transport) {
				t.Fatalf("invalid UDP Length %d/%d", udp.Length, len(ip.Transport))
			}
			if !strings.HasPrefix(string(udp.Payload), "INVITE sip:10086@example.invalid SIP/2.0") {
				t.Fatalf("unexpected fake payload: %q", udp.Payload)
			}
		}
	}
	parsed, _ := packet.Parse(original)
	if got := binary.BigEndian.Uint16(parsed.Transport[4:6]); int(got) != len(parsed.Transport) {
		t.Fatal("test original length changed")
	}
}

func TestDynamicTTL(t *testing.T) {
	cfg := config.Defaults()
	cfg.TCP.DynamicTTL = true
	cfg.TCP.DynamicPercent = 50
	processor, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if ttl, ok := processor.sendTTL(cfg.TCP, 44); !ok || ttl != 10 {
		t.Fatalf("observed 44 => ttl=%d ok=%v, want 10", ttl, ok)
	}
	if _, ok := processor.sendTTL(cfg.TCP, 62); ok {
		t.Fatal("two-hop endpoint should be treated as local")
	}
	cfg.TCP.DynamicTTL = false
	if _, ok := processor.sendTTL(cfg.TCP, 62); ok {
		t.Fatal("static TTL must also skip an endpoint closer than the fake TTL")
	}
	cfg.TCP.TTL = 1
	if ttl, ok := processor.sendTTL(cfg.TCP, 63); !ok || ttl != 1 {
		t.Fatalf("one-hop path with TTL 1 must expire at the forwarding hop: ttl=%d ok=%v", ttl, ok)
	}
}

func TestTCPSYNDataSkipsCompetingInjection(t *testing.T) {
	cfg := config.Defaults()
	cfg.TCP.Ports = "443"
	processor, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	client := netip.MustParseAddr("203.0.113.10")
	server := netip.MustParseAddr("198.51.100.20")
	syn, err := packet.BuildTCP(client, server, 40000, 443, 1000, 0, 64, 0, []byte("early-data"))
	if err != nil {
		t.Fatal(err)
	}
	syn[33] = packet.TCPFlagSYN
	if err := packet.RecalculateChecksums(syn); err != nil {
		t.Fatal(err)
	}
	if out, err := processor.Process("tcp", HookPostRouting, syn); err != nil || out.Matched {
		t.Fatalf("SYN-data outcome=%+v error=%v", out, err)
	}

	synack, err := packet.BuildTCP(server, client, 443, 40000, 5000, 1001, 52, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	synack[33] = packet.TCPFlagSYN | packet.TCPFlagACK
	if err := packet.RecalculateChecksums(synack); err != nil {
		t.Fatal(err)
	}
	out, err := processor.Process("tcp", HookPreRouting, synack)
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Injected) != 0 {
		t.Fatal("connection with SYN data must not receive a fake payload")
	}
}

func TestUDPDynamicTTLLearnsFromReply(t *testing.T) {
	cfg := config.Defaults()
	cfg.TCP.Enabled = false
	cfg.UDP.Enabled = true
	cfg.UDP.DynamicTTL = true
	cfg.UDP.DynamicPercent = 50
	cfg.UDP.Ports = "5000"
	cfg.UDP.PacketLimit = 1
	processor, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	client := netip.MustParseAddr("203.0.113.10")
	server := netip.MustParseAddr("198.51.100.20")
	unlearned, err := packet.BuildUDP(client, server, 40000, 5000, 64, 0, []byte("first"))
	if err != nil {
		t.Fatal(err)
	}
	beforeReply, err := processor.Process("udp", HookPostRouting, unlearned)
	if err != nil {
		t.Fatal(err)
	}
	if len(beforeReply.Injected) != 0 {
		t.Fatal("dynamic UDP must not guess a TTL before learning a reply path")
	}
	reply, err := packet.BuildUDP(server, client, 5000, 40000, 44, 0, []byte("reply"))
	if err != nil {
		t.Fatal(err)
	}
	if out, err := processor.Process("udp", HookPreRouting, reply); err != nil || out.Matched {
		t.Fatalf("learn reply outcome=%+v error=%v", out, err)
	}
	outbound, err := packet.BuildUDP(client, server, 40000, 5000, 64, 0, []byte("real"))
	if err != nil {
		t.Fatal(err)
	}
	out, err := processor.Process("udp", HookPostRouting, outbound)
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Injected) == 0 {
		t.Fatal("dynamic UDP produced no fake")
	}
	ip, err := packet.Parse(out.Injected[0])
	if err != nil {
		t.Fatal(err)
	}
	if ip.HopLimit != 10 {
		t.Fatalf("learned dynamic TTL=%d, want 10", ip.HopLimit)
	}
	afterLimit, err := processor.Process("udp", HookPostRouting, outbound)
	if err != nil {
		t.Fatal(err)
	}
	if len(afterLimit.Injected) != 0 {
		t.Fatal("unlearned request must not let learned traffic exceed packet_limit")
	}
}
