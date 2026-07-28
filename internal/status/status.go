package status

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"
)

type ProtocolSnapshot struct {
	Queued       uint64    `json:"queued"`
	Matched      uint64    `json:"matched"`
	Injected     uint64    `json:"injected"`
	Modified     uint64    `json:"modified"`
	Accepted     uint64    `json:"accepted"`
	Errors       uint64    `json:"errors"`
	LastActivity time.Time `json:"last_activity,omitempty"`
	LastError    string    `json:"last_error,omitempty"`
}

type Snapshot struct {
	Running   bool                        `json:"running"`
	PID       int                         `json:"pid"`
	Version   string                      `json:"version"`
	StartedAt time.Time                   `json:"started_at"`
	UpdatedAt time.Time                   `json:"updated_at"`
	Interface string                      `json:"interface,omitempty"`
	Mark      string                      `json:"mark"`
	Protocols map[string]ProtocolSnapshot `json:"protocols"`
}

type protocolCounters struct {
	queued   atomic.Uint64
	matched  atomic.Uint64
	injected atomic.Uint64
	modified atomic.Uint64
	accepted atomic.Uint64
	errors   atomic.Uint64
	mu       sync.Mutex
	last     time.Time
	lastErr  string
}

type Tracker struct {
	started   time.Time
	version   string
	iface     string
	mark      uint32
	protocols map[string]*protocolCounters
}

func New(version, iface string, mark uint32) *Tracker {
	return &Tracker{
		started: time.Now().UTC(),
		version: version,
		iface:   iface,
		mark:    mark,
		protocols: map[string]*protocolCounters{
			"tcp": {},
			"udp": {},
		},
	}
}

func (t *Tracker) Queued(protocol string) {
	if p := t.protocols[protocol]; p != nil {
		p.queued.Add(1)
		p.touch("")
	}
}

func (t *Tracker) Matched(protocol string) {
	if p := t.protocols[protocol]; p != nil {
		p.matched.Add(1)
		p.touch("")
	}
}

func (t *Tracker) Injected(protocol string, count int) {
	if p := t.protocols[protocol]; p != nil {
		p.injected.Add(uint64(count))
		p.touch("")
	}
}

func (t *Tracker) Modified(protocol string) {
	if p := t.protocols[protocol]; p != nil {
		p.modified.Add(1)
		p.touch("")
	}
}

func (t *Tracker) Accepted(protocol string) {
	if p := t.protocols[protocol]; p != nil {
		p.accepted.Add(1)
	}
}

func (t *Tracker) Error(protocol string, err error) {
	if err == nil {
		return
	}
	if p := t.protocols[protocol]; p != nil {
		p.errors.Add(1)
		p.touch(err.Error())
	}
}

func (p *protocolCounters) touch(err string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.last = time.Now().UTC()
	if err != "" {
		p.lastErr = err
	}
}

func (t *Tracker) Snapshot(running bool) Snapshot {
	protocols := make(map[string]ProtocolSnapshot, len(t.protocols))
	for name, p := range t.protocols {
		p.mu.Lock()
		last, lastErr := p.last, p.lastErr
		p.mu.Unlock()
		protocols[name] = ProtocolSnapshot{
			Queued:       p.queued.Load(),
			Matched:      p.matched.Load(),
			Injected:     p.injected.Load(),
			Modified:     p.modified.Load(),
			Accepted:     p.accepted.Load(),
			Errors:       p.errors.Load(),
			LastActivity: last,
			LastError:    lastErr,
		}
	}
	return Snapshot{
		Running:   running,
		PID:       os.Getpid(),
		Version:   t.version,
		StartedAt: t.started,
		UpdatedAt: time.Now().UTC(),
		Interface: t.iface,
		Mark:      fmt.Sprintf("0x%08x", t.mark),
		Protocols: protocols,
	}
}

func (t *Tracker) Write(path string, running bool) error {
	data, err := json.MarshalIndent(t.Snapshot(running), "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".status-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if err := tmp.Chmod(0o644); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(name, path)
}
