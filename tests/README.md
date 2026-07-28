# Isolated Linux packet tests

The black-box test runs wholly inside one uniquely named, privileged Docker
container. It creates and removes these private Linux network namespaces:

```text
client ── router (flowfaked + NFQUEUE) ── ISP observer ── server
```

No existing Docker container, host route, host firewall rule, or host network
namespace is started or modified.

Run the correctness gate:

```sh
./scripts/test-netns.sh
```

Run the same OFF/ON test with the optional deterministic priority emulator:

```sh
./scripts/test-ab.sh
```

Each run writes raw pcaps and logs plus `report.json` and `report.md` beneath
`tests/results/`. The assertions verify:

- fake TCP and UDP payloads are sent before the corresponding real payload;
- fake packets with TTL 1 are visible on the ISP-facing observer link but do
  not reach the server;
- fake UDP Length and checksum fields are valid;
- the original UDP datagram is delivered exactly once;
- OFF has no fake payload while ON does.

The optional A/B rate emulator begins at 2 Mbit/s and promotes the isolated
test link after it observes `speedtest.example.com` in a fake packet. This is a
repeatable way to exercise the prioritization hypothesis; it is not evidence
that a real carrier uses that policy.

## Capability gate

Docker Desktop kernels do not all expose nftables NFQUEUE. The runner validates
the queue expression and the daemon's queue binding. A missing capability exits
with code `77`, prints `FLOWFAKE_SKIP`, and writes a skip report. A code or
packet-validation defect exits with code `1`; it is never silently converted to
a skip.

