package payload

import (
	"bytes"
	"strconv"
	"strings"
	"testing"

	"github.com/chmod740/flowfake/internal/config"
)

func TestHTTPAndTLSContainHostname(t *testing.T) {
	for _, kind := range []string{"http", "tls"} {
		data, err := Build(config.PayloadSpec{Type: kind, Hostname: "speed.example"})
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Contains(data, []byte("speed.example")) {
			t.Fatalf("%s payload does not contain SNI/Host", kind)
		}
	}
}

func TestSIPContentLength(t *testing.T) {
	data, err := Build(config.PayloadSpec{Type: "sip", SIPURI: "10086@example.invalid"})
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.SplitN(string(data), "\r\n\r\n", 2)
	if len(parts) != 2 {
		t.Fatal("SIP message has no header/body separator")
	}
	var declared int
	for _, line := range strings.Split(parts[0], "\r\n") {
		if strings.HasPrefix(line, "Content-Length: ") {
			declared, err = strconv.Atoi(strings.TrimPrefix(line, "Content-Length: "))
			if err != nil {
				t.Fatal(err)
			}
		}
	}
	if declared != len(parts[1]) {
		t.Fatalf("SIP Content-Length=%d, body=%d", declared, len(parts[1]))
	}
	if !strings.HasPrefix(string(data), "INVITE sip:10086@example.invalid SIP/2.0\r\n") {
		t.Fatal("unexpected SIP request line")
	}
}

func TestSIPSURIRetainsSchemeAndDynamicFieldsRotate(t *testing.T) {
	data, err := Build(config.PayloadSpec{Type: "sip", SIPURI: "sips:10086@example.invalid"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(data), "INVITE sips:10086@example.invalid SIP/2.0\r\n") {
		t.Fatalf("SIPS scheme was corrupted: %q", data[:min(len(data), 64)])
	}

	r, err := New([]config.PayloadSpec{{Type: "sip", SIPURI: "10086@example.invalid"}})
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(r.Next(), r.Next()) {
		t.Fatal("per-flow SIP identifiers were reused")
	}
}

func TestRotatorCopiesAndRotates(t *testing.T) {
	r, err := New([]config.PayloadSpec{
		{Type: "custom", Value: "one"},
		{Type: "custom", Value: "two"},
	})
	if err != nil {
		t.Fatal(err)
	}
	first := r.Next()
	second := r.Next()
	third := r.Next()
	if string(first) != "one" || string(second) != "two" || string(third) != "one" {
		t.Fatalf("unexpected rotation: %q %q %q", first, second, third)
	}
	first[0] = 'X'
	if string(r.Next()) != "two" {
		t.Fatal("caller mutation changed stored payload")
	}
}
