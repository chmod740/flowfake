package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	DefaultMark       = uint32(0x40000000)
	DefaultDecoyTagV4 = uint16(0x4646)
	DefaultDecoyTagV6 = uint32(0x46446)
	DefaultStatusFile = "/var/run/flowfake/status.json"
	MaxPayloadBytes   = 1200
)

type PayloadSpec struct {
	Type     string `json:"type"`
	Value    string `json:"value,omitempty"`
	File     string `json:"file,omitempty"`
	Hostname string `json:"hostname,omitempty"`
	SIPURI   string `json:"sip_uri,omitempty"`
}

type Protocol struct {
	Enabled        bool          `json:"enabled"`
	Inbound        bool          `json:"inbound"`
	Outbound       bool          `json:"outbound"`
	Ports          string        `json:"ports,omitempty"`
	TTL            int           `json:"ttl"`
	DynamicTTL     bool          `json:"dynamic_ttl,omitempty"`
	DynamicPercent int           `json:"dynamic_percent,omitempty"`
	Repeat         int           `json:"repeat"`
	Queue          int           `json:"queue"`
	PacketLimit    int           `json:"packet_limit,omitempty"`
	StripTFO       bool          `json:"strip_tfo,omitempty"`
	PayloadType    string        `json:"payload_type,omitempty"`
	Hostname       string        `json:"hostname,omitempty"`
	SIPURI         string        `json:"sip_uri,omitempty"`
	PayloadFile    string        `json:"payload_file,omitempty"`
	Payload        *PayloadSpec  `json:"payload,omitempty"`
	Payloads       []PayloadSpec `json:"payloads,omitempty"`
}

type Config struct {
	Interface  string   `json:"interface,omitempty"`
	Mark       uint32   `json:"mark"`
	BypassMark uint32   `json:"bypass_mark"`
	DecoyTagV4 uint16   `json:"decoy_tag_v4"`
	DecoyTagV6 uint32   `json:"decoy_tag_v6"`
	StatusFile string   `json:"status_file"`
	LogLevel   string   `json:"log_level"`
	IPv6       bool     `json:"ipv6"`
	TCP        Protocol `json:"tcp"`
	UDP        Protocol `json:"udp"`
}

func Defaults() Config {
	return Config{
		Mark:       DefaultMark,
		BypassMark: 0xff,
		DecoyTagV4: DefaultDecoyTagV4,
		DecoyTagV6: DefaultDecoyTagV6,
		StatusFile: DefaultStatusFile,
		LogLevel:   "info",
		IPv6:       false,
		TCP: Protocol{
			Enabled:        true,
			Outbound:       true,
			TTL:            3,
			DynamicPercent: 50,
			Repeat:         2,
			Queue:          512,
			PacketLimit:    1,
			StripTFO:       true,
			PayloadType:    "http",
			Hostname:       "speedtest.net",
		},
		UDP: Protocol{
			Enabled:        false,
			Outbound:       true,
			TTL:            3,
			DynamicPercent: 50,
			Repeat:         2,
			Queue:          513,
			PacketLimit:    5,
			PayloadType:    "sip",
			SIPURI:         "10086@ims.mnc000.mcc460.3gppnetwork.org",
		},
	}
}

func Load(path string) (Config, error) {
	cfg := Defaults()
	data, err := os.ReadFile(path)
	if err != nil {
		return Config{}, fmt.Errorf("read config: %w", err)
	}
	dec := json.NewDecoder(strings.NewReader(string(data)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return Config{}, fmt.Errorf("decode config: %w", err)
	}
	if err := cfg.Validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

func (c *Config) Validate() error {
	if c.Mark == 0 {
		c.Mark = DefaultMark
	}
	if c.BypassMark == 0 {
		c.BypassMark = 0xff
	}
	if c.DecoyTagV4 == 0 {
		c.DecoyTagV4 = DefaultDecoyTagV4
	}
	if c.DecoyTagV6 == 0 {
		c.DecoyTagV6 = DefaultDecoyTagV6
	}
	if c.DecoyTagV6 > 0xfffff {
		return errors.New("decoy_tag_v6 must be 1..1048575")
	}
	if c.StatusFile == "" {
		c.StatusFile = DefaultStatusFile
	}
	if err := ValidateStatusFile(c.StatusFile); err != nil {
		return err
	}
	switch c.LogLevel {
	case "", "debug", "info", "warn", "error":
		if c.LogLevel == "" {
			c.LogLevel = "info"
		}
	default:
		return fmt.Errorf("log_level must be debug, info, warn or error")
	}
	if c.Mark == 1 || c.Mark&0xff == 1 {
		return fmt.Errorf("mark %#x conflicts with common transparent-proxy marks", c.Mark)
	}
	if c.BypassMark == c.Mark {
		return errors.New("bypass_mark must differ from the internal socket mark")
	}
	if c.BypassMark == 1 {
		return errors.New("bypass_mark 0x1 is commonly a transparent-proxy capture mark, not a bypass mark")
	}
	if c.TCP.Enabled {
		if err := validateProtocol("tcp", &c.TCP, 512, 1); err != nil {
			return err
		}
	}
	if c.UDP.Enabled {
		if c.UDP.Inbound {
			return errors.New("udp.inbound is not supported: low-TTL injected datagrams could reach LAN applications")
		}
		if err := validateProtocol("udp", &c.UDP, 513, 5); err != nil {
			return err
		}
	}
	if c.TCP.Enabled && c.UDP.Enabled && c.TCP.Queue == c.UDP.Queue {
		return errors.New("tcp.queue and udp.queue must differ")
	}
	if !c.TCP.Enabled && !c.UDP.Enabled {
		return errors.New("at least one of tcp or udp must be enabled")
	}
	return nil
}

func validateProtocol(name string, p *Protocol, defaultQueue, defaultLimit int) error {
	if !p.Inbound && !p.Outbound {
		return fmt.Errorf("%s: inbound or outbound must be enabled", name)
	}
	if p.TTL == 0 {
		p.TTL = 3
	}
	if p.TTL < 1 || p.TTL > 255 {
		return fmt.Errorf("%s.ttl must be 1..255", name)
	}
	if p.DynamicPercent == 0 {
		p.DynamicPercent = 50
	}
	if p.DynamicPercent < 1 || p.DynamicPercent > 100 {
		return fmt.Errorf("%s.dynamic_percent must be 1..100", name)
	}
	if p.Repeat == 0 {
		p.Repeat = 2
	}
	if p.Repeat < 1 || p.Repeat > 10 {
		return fmt.Errorf("%s.repeat must be 1..10", name)
	}
	if p.Queue == 0 {
		p.Queue = defaultQueue
	}
	if p.Queue < 1 || p.Queue > 65535 {
		return fmt.Errorf("%s.queue must be 1..65535", name)
	}
	if p.PacketLimit == 0 {
		p.PacketLimit = defaultLimit
	}
	if p.PacketLimit < 1 || p.PacketLimit > 64 {
		return fmt.Errorf("%s.packet_limit must be 1..64", name)
	}
	if _, err := ParsePorts(p.Ports); err != nil {
		return fmt.Errorf("%s.ports: %w", name, err)
	}
	specs := p.NormalizedPayloads()
	if len(specs) == 0 {
		return fmt.Errorf("%s: at least one payload is required", name)
	}
	for _, spec := range specs {
		switch spec.Type {
		case "http", "tls", "sip", "custom":
		default:
			return fmt.Errorf("%s: unsupported payload type %q", name, spec.Type)
		}
		if spec.Type == "custom" && spec.Value == "" && spec.File == "" {
			return fmt.Errorf("%s: custom payload needs value or file", name)
		}
		if spec.File != "" {
			if err := ValidatePayloadFile(spec.File); err != nil {
				return fmt.Errorf("%s payload file: %w", name, err)
			}
		}
		if spec.Type == "sip" {
			if err := ValidateSIPURI(firstNonEmpty(spec.SIPURI, spec.Value)); err != nil {
				return fmt.Errorf("%s SIP URI: %w", name, err)
			}
		}
	}
	return nil
}

func (p Protocol) NormalizedPayloads() []PayloadSpec {
	if len(p.Payloads) != 0 {
		return p.Payloads
	}
	if p.Payload != nil {
		return []PayloadSpec{*p.Payload}
	}
	typ := p.PayloadType
	if typ == "" {
		typ = "custom"
	}
	return []PayloadSpec{{
		Type:     typ,
		File:     p.PayloadFile,
		Hostname: p.Hostname,
		SIPURI:   p.SIPURI,
	}}
}

type PortRange struct {
	First uint16
	Last  uint16
}

func ParsePorts(value string) ([]PortRange, error) {
	value = strings.TrimSpace(value)
	if value == "" || value == "*" || strings.EqualFold(value, "all") {
		return nil, nil
	}
	var out []PortRange
	for _, field := range strings.Split(value, ",") {
		field = strings.TrimSpace(field)
		if field == "" {
			return nil, errors.New("empty port item")
		}
		parts := strings.Split(field, "-")
		if len(parts) > 2 {
			return nil, fmt.Errorf("invalid range %q", field)
		}
		first, err := parsePort(parts[0])
		if err != nil {
			return nil, err
		}
		last := first
		if len(parts) == 2 {
			last, err = parsePort(parts[1])
			if err != nil {
				return nil, err
			}
			if last < first {
				return nil, fmt.Errorf("range %q is descending", field)
			}
		}
		out = append(out, PortRange{First: first, Last: last})
	}
	return out, nil
}

func parsePort(s string) (uint16, error) {
	n, err := strconv.Atoi(strings.TrimSpace(s))
	if err != nil || n < 1 || n > 65535 {
		return 0, fmt.Errorf("invalid port %q", s)
	}
	return uint16(n), nil
}

func MatchPort(ranges []PortRange, port uint16) bool {
	if len(ranges) == 0 {
		return true
	}
	for _, r := range ranges {
		if port >= r.First && port <= r.Last {
			return true
		}
	}
	return false
}

func ValidateHostname(value string) error {
	value = strings.TrimSuffix(strings.TrimSpace(value), ".")
	if value == "" || len(value) > 253 {
		return errors.New("hostname is empty or too long")
	}
	if net.ParseIP(value) != nil {
		return nil
	}
	for _, label := range strings.Split(value, ".") {
		if label == "" || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return fmt.Errorf("invalid hostname %q", value)
		}
		for _, r := range label {
			if !(r >= 'a' && r <= 'z') && !(r >= 'A' && r <= 'Z') &&
				!(r >= '0' && r <= '9') && r != '-' {
				return fmt.Errorf("invalid hostname %q", value)
			}
		}
	}
	return nil
}

func ValidateStatusFile(value string) error {
	clean := filepath.Clean(value)
	if clean != value {
		return errors.New("status_file must be a clean absolute path without traversal")
	}
	dir := filepath.Dir(clean)
	if dir != "/var/run/flowfake" && dir != "/tmp/flowfake" {
		return errors.New("status_file must be directly below /var/run/flowfake or /tmp/flowfake")
	}
	base := filepath.Base(clean)
	if base == "." || base == "" || len(base) > 64 || !safeFilename(base) {
		return errors.New("status_file has an unsafe filename")
	}
	return nil
}

func ValidatePayloadFile(value string) error {
	clean := filepath.Clean(value)
	if clean != value || filepath.Dir(clean) != "/etc/flowfake/payloads" {
		return errors.New("must be a clean path directly below /etc/flowfake/payloads")
	}
	base := filepath.Base(clean)
	if base == "." || base == "" || len(base) > 64 || !safeFilename(base) {
		return errors.New("has an unsafe filename")
	}
	return nil
}

func ValidateSIPURI(value string) error {
	value = strings.TrimSpace(value)
	if value == "" {
		return nil // the payload builder supplies its documented default
	}
	if len(value) > 253 || strings.ContainsAny(value, "\r\n\x00") {
		return errors.New("is empty, too long, or contains a control character")
	}
	lower := strings.ToLower(value)
	if strings.HasPrefix(lower, "sip:") {
		value = value[4:]
	} else if strings.HasPrefix(lower, "sips:") {
		value = value[5:]
	}
	at := strings.LastIndexByte(value, '@')
	if at <= 0 || at == len(value)-1 {
		return errors.New("must contain user@host")
	}
	if strings.ContainsAny(value, " \t<>\"") {
		return errors.New("contains an unsafe character")
	}
	return nil
}

func safeFilename(value string) bool {
	for i, r := range value {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') ||
			(r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-' {
			continue
		}
		if i == 0 {
			return false
		}
		return false
	}
	return value != "." && value != ".."
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return strings.TrimSpace(value)
		}
	}
	return ""
}
