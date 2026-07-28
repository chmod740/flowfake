package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestParsePorts(t *testing.T) {
	got, err := ParsePorts("80,443,1000-1002")
	if err != nil {
		t.Fatal(err)
	}
	for _, port := range []uint16{80, 443, 1000, 1001, 1002} {
		if !MatchPort(got, port) {
			t.Fatalf("expected port %d to match", port)
		}
	}
	if MatchPort(got, 53) {
		t.Fatal("port 53 unexpectedly matched")
	}
	for _, invalid := range []string{"0", "65536", "100-10", "1,,2", "abc"} {
		if _, err := ParsePorts(invalid); err == nil {
			t.Errorf("ParsePorts(%q) unexpectedly succeeded", invalid)
		}
	}
}

func TestLoadRejectsUnknownAndUnsafeUDPInbound(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.json")
	if err := os.WriteFile(path, []byte(`{
		"tcp": {"enabled": false},
		"udp": {
			"enabled": true, "inbound": true, "outbound": true,
			"ttl": 3, "repeat": 2, "queue": 513,
			"payload_type": "sip"
		}
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(path); err == nil {
		t.Fatal("unsafe udp.inbound config unexpectedly accepted")
	}

	if err := os.WriteFile(path, []byte(`{"unknown": true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(path); err == nil {
		t.Fatal("unknown JSON field unexpectedly accepted")
	}
}

func TestValidateRejectsProxyMark(t *testing.T) {
	cfg := Defaults()
	cfg.Mark = 1
	if err := cfg.Validate(); err == nil {
		t.Fatal("proxy mark conflict unexpectedly accepted")
	}
	cfg.Mark = 0x101
	if err := cfg.Validate(); err == nil {
		t.Fatal("low-byte proxy mark conflict unexpectedly accepted")
	}
	cfg = Defaults()
	cfg.BypassMark = 1
	if err := cfg.Validate(); err == nil {
		t.Fatal("proxy capture bypass_mark unexpectedly accepted")
	}
}

func TestValidateDecoyTags(t *testing.T) {
	cfg := Defaults()
	cfg.DecoyTagV4 = 0
	cfg.DecoyTagV6 = 0
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	if cfg.DecoyTagV4 != DefaultDecoyTagV4 || cfg.DecoyTagV6 != DefaultDecoyTagV6 {
		t.Fatalf("zero tags did not receive safe defaults: %#x %#x", cfg.DecoyTagV4, cfg.DecoyTagV6)
	}

	cfg = Defaults()
	cfg.DecoyTagV6 = 0x100000
	if err := cfg.Validate(); err == nil {
		t.Fatal("oversized IPv6 flow-label tag unexpectedly accepted")
	}
}

func TestValidateRejectsTraversalAndSIPHeaderInjection(t *testing.T) {
	cfg := Defaults()
	cfg.StatusFile = "/var/run/flowfake/../../etc/shadow"
	if err := cfg.Validate(); err == nil {
		t.Fatal("status_file traversal unexpectedly accepted")
	}

	cfg = Defaults()
	cfg.TCP.PayloadType = "custom"
	cfg.TCP.PayloadFile = "/tmp/payload"
	if err := cfg.Validate(); err == nil {
		t.Fatal("payload outside the fixed directory unexpectedly accepted")
	}

	cfg = Defaults()
	cfg.TCP.Enabled = false
	cfg.UDP.Enabled = true
	cfg.UDP.SIPURI = "sip:user@example.com\r\nX-Injected: yes"
	if err := cfg.Validate(); err == nil {
		t.Fatal("SIP header injection unexpectedly accepted")
	}
}
