#!/usr/bin/env bash
set -Eeuo pipefail

readonly RESULT_DIR="${FLOWFAKE_RESULT_DIR:-/results}"
readonly CLIENT_NS="ff-client"
readonly ROUTER_NS="ff-router"
readonly ISP_NS="ff-isp"
readonly SERVER_NS="ff-server"
readonly CLIENT_IP="198.18.0.2"
readonly SERVER_IP="198.19.1.2"
readonly TCP_PORT="18080"
readonly UDP_PORT="19000"
readonly MARK_DECIMAL="1073741824"
readonly MARK_HEX="0x40000000"
readonly DECOY_TAG_V4="0x4646"
readonly BULK_BYTES="${FLOWFAKE_BULK_BYTES:-1048576}"

QOS_ENABLED=0
DAEMON_PID=""
SERVER_PID=""
OBSERVER_CAPTURE_PID=""
SERVER_CAPTURE_PID=""
CLASSIFIER_PID=""

mkdir -p "$RESULT_DIR"

log() {
  printf '[flowfake-test] %s\n' "$*"
}

stop_pid() {
  local pid="${1:-}"
  local signal="${2:-TERM}"
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    kill "-$signal" "$pid" 2>/dev/null || true
    for _ in $(seq 1 30); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.1
    done
    kill -KILL "$pid" 2>/dev/null || true
  fi
  if [[ -n "$pid" ]]; then
    wait "$pid" 2>/dev/null || true
  fi
}

stop_mode_processes() {
  # Non-interactive shells start asynchronous children with SIGINT ignored.
  # tcpdump handles SIGTERM and flushes the pcap before exiting.
  stop_pid "$OBSERVER_CAPTURE_PID" TERM
  stop_pid "$SERVER_CAPTURE_PID" TERM
  stop_pid "$CLASSIFIER_PID" TERM
  stop_pid "$DAEMON_PID" TERM
  stop_pid "$SERVER_PID" TERM
  OBSERVER_CAPTURE_PID=""
  SERVER_CAPTURE_PID=""
  CLASSIFIER_PID=""
  DAEMON_PID=""
  SERVER_PID=""
}

cleanup() {
  set +e
  stop_mode_processes
  for namespace in "$CLIENT_NS" "$ROUTER_NS" "$ISP_NS" "$SERVER_NS"; do
    for pid in $(ip netns pids "$namespace" 2>/dev/null); do
      kill -KILL "$pid" 2>/dev/null || true
    done
    ip netns delete "$namespace" 2>/dev/null || true
  done
  chmod -R a+rwX "$RESULT_DIR" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

write_skip() {
  local reason="$1"
  python3 - "$RESULT_DIR/report.json" "$RESULT_DIR/report.md" "$reason" <<'PY'
import json
import sys
from pathlib import Path

json_path = Path(sys.argv[1])
markdown_path = Path(sys.argv[2])
reason = sys.argv[3]
report = {
    "schema_version": 1,
    "status": "skip",
    "reason": reason,
    "environment": "isolated Linux Docker container with network namespaces",
}
json_path.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n")
markdown_path.write_text(
    "# FlowFake isolated OFF/ON report\n\n"
    "**SKIPPED**\n\n"
    f"{reason}\n"
)
PY
  printf 'FLOWFAKE_SKIP: %s\n' "$reason" >&2
  exit 77
}

write_failure() {
  local reason="$1"
  python3 - "$RESULT_DIR/report.json" "$RESULT_DIR/report.md" "$reason" <<'PY'
import json
import sys
from pathlib import Path

json_path = Path(sys.argv[1])
markdown_path = Path(sys.argv[2])
reason = sys.argv[3]
report = {
    "schema_version": 1,
    "status": "fail",
    "reason": reason,
    "environment": "isolated Linux Docker container with network namespaces",
}
json_path.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n")
markdown_path.write_text(
    "# FlowFake isolated OFF/ON report\n\n"
    "**FAILED**\n\n"
    f"{reason}\n"
)
PY
  printf 'FLOWFAKE_FAIL: %s\n' "$reason" >&2
  exit 1
}

if [[ "$(id -u)" -ne 0 ]]; then
  write_skip "the netns runner requires a privileged root container"
fi

for command in ip nft tcpdump python3 ethtool tc flowfaked; do
  command -v "$command" >/dev/null 2>&1 || write_failure "missing test dependency: $command"
done

if ! ip netns add ff-capability-probe 2>"$RESULT_DIR/netns-probe.log"; then
  write_skip "Docker did not grant the network-namespace capability; see netns-probe.log"
fi
ip netns delete ff-capability-probe

setup_topology() {
  log "creating client -> router -> ISP observer -> server namespaces"
  for namespace in "$CLIENT_NS" "$ROUTER_NS" "$ISP_NS" "$SERVER_NS"; do
    ip netns add "$namespace"
    ip -n "$namespace" link set lo up
  done

  ip link add vcr type veth peer name vrc
  ip link set vcr netns "$CLIENT_NS"
  ip link set vrc netns "$ROUTER_NS"

  ip link add vri type veth peer name vir
  ip link set vri netns "$ROUTER_NS"
  ip link set vir netns "$ISP_NS"

  ip link add vis type veth peer name vsi
  ip link set vis netns "$ISP_NS"
  ip link set vsi netns "$SERVER_NS"

  ip -n "$CLIENT_NS" address add "$CLIENT_IP/24" dev vcr
  ip -n "$ROUTER_NS" address add 198.18.0.1/24 dev vrc
  ip -n "$ROUTER_NS" address add 198.19.0.1/24 dev vri
  ip -n "$ISP_NS" address add 198.19.0.2/24 dev vir
  ip -n "$ISP_NS" address add 198.19.1.1/24 dev vis
  ip -n "$SERVER_NS" address add "$SERVER_IP/24" dev vsi

  ip -n "$CLIENT_NS" link set vcr up
  ip -n "$ROUTER_NS" link set vrc up
  ip -n "$ROUTER_NS" link set vri up
  ip -n "$ISP_NS" link set vir up
  ip -n "$ISP_NS" link set vis up
  ip -n "$SERVER_NS" link set vsi up

  ip -n "$CLIENT_NS" route add default via 198.18.0.1
  ip -n "$ROUTER_NS" route add default via 198.19.0.2
  ip -n "$ISP_NS" route add 198.18.0.0/24 via 198.19.0.1
  ip -n "$SERVER_NS" route add default via 198.19.1.1

  ip netns exec "$ROUTER_NS" sysctl -q -w net.ipv4.ip_forward=1
  ip netns exec "$ISP_NS" sysctl -q -w net.ipv4.ip_forward=1
  for namespace in "$CLIENT_NS" "$ROUTER_NS" "$ISP_NS" "$SERVER_NS"; do
    ip netns exec "$namespace" sysctl -q -w net.ipv4.conf.all.rp_filter=0
    ip netns exec "$namespace" sysctl -q -w net.ipv4.conf.default.rp_filter=0
  done

  for pair in \
    "$CLIENT_NS:vcr" \
    "$ROUTER_NS:vrc" \
    "$ROUTER_NS:vri" \
    "$ISP_NS:vir" \
    "$ISP_NS:vis" \
    "$SERVER_NS:vsi"; do
    namespace="${pair%%:*}"
    interface="${pair##*:}"
    ip netns exec "$namespace" ethtool -K "$interface" \
      rx off tx off tso off gso off gro off lro off >/dev/null 2>&1 || true
  done

}

check_nfqueue_kernel() {
  local probe_file="/tmp/flowfake-nfqueue-probe.nft"
  printf '%s\n' \
    'table inet flowfake_probe {' \
    '  chain output {' \
    '    type filter hook output priority mangle; policy accept;' \
    '    ip protocol udp queue num 62000 bypass' \
    '  }' \
    '}' >"$probe_file"
  if ! ip netns exec "$ROUTER_NS" nft -c -f "$probe_file" \
      >"$RESULT_DIR/nfqueue-probe.log" 2>&1; then
    write_skip "Docker Linux kernel does not accept nftables NFQUEUE rules; see nfqueue-probe.log"
  fi
  ip netns exec "$ROUTER_NS" nft -f "$probe_file" \
    >>"$RESULT_DIR/nfqueue-probe.log" 2>&1 \
    || write_skip "Docker Linux kernel could not install an NFQUEUE rule"
  ip netns exec "$ROUTER_NS" nft delete table inet flowfake_probe
}

write_config() {
  python3 - "/tmp/flowfake-test.json" "$MARK_DECIMAL" "$TCP_PORT" "$UDP_PORT" <<'PY'
import json
import sys
from pathlib import Path

path = Path(sys.argv[1])
mark = int(sys.argv[2])
tcp_port = int(sys.argv[3])
udp_port = int(sys.argv[4])
config = {
    "interface": "vri",
    "mark": mark,
    "bypass_mark": 255,
    "decoy_tag_v4": 17990,
    "decoy_tag_v6": 287814,
    "status_file": "/tmp/flowfake/status.json",
    "log_level": "debug",
    "ipv6": False,
    "tcp": {
        "enabled": True,
        "inbound": False,
        "outbound": True,
        "ports": str(tcp_port),
        "ttl": 1,
        "dynamic_ttl": False,
        "repeat": 2,
        "queue": 512,
        "packet_limit": 1,
        "strip_tfo": True,
        "payloads": [
            {"type": "http", "hostname": "speedtest.example.com"}
        ],
    },
    "udp": {
        "enabled": True,
        "inbound": False,
        "outbound": True,
        "ports": str(udp_port),
        "ttl": 1,
        "dynamic_ttl": False,
        "repeat": 2,
        "queue": 513,
        "packet_limit": 5,
        "payloads": [
            {"type": "sip", "sip_uri": "probe@speedtest.example.com"}
        ],
    },
}
path.write_text(json.dumps(config, indent=2, sort_keys=True) + "\n")
PY
}

write_nft_rules() {
  local rules="/tmp/flowfake-test.nft"
  cat >"$rules" <<EOF
table inet flowfake_test {
  chain icmp_guard {
    type filter hook prerouting priority -301; policy accept;
    iifname "vri" meta nfproto ipv4 ip protocol icmp icmp type { destination-unreachable, time-exceeded, parameter-problem } @th,64,4 0x4 @th,96,16 $DECOY_TAG_V4 counter drop comment "flowfake tagged IPv4 ICMP error guard"
  }
  chain prerouting {
    type filter hook prerouting priority mangle; policy accept;
    iifname "vri" ip saddr $SERVER_IP ip daddr $CLIENT_IP tcp sport $TCP_PORT tcp flags & (syn | ack) == (syn | ack) meta mark != $MARK_HEX queue num 512 bypass
  }
  chain postrouting {
    type filter hook postrouting priority mangle; policy accept;
    oifname "vri" ip saddr $CLIENT_IP ip daddr $SERVER_IP udp dport $UDP_PORT meta mark != $MARK_HEX queue num 513 bypass
  }
}
EOF
  if ! ip netns exec "$ROUTER_NS" nft -c -f "$rules" \
      >"$RESULT_DIR/nft-check.log" 2>&1; then
    write_failure "generated test nftables rules failed validation; see nft-check.log"
  fi
  ip netns exec "$ROUTER_NS" nft -f "$rules"
}

configure_qos() {
  if [[ "${FLOWFAKE_QOS_EMULATION:-0}" != "1" ]]; then
    QOS_ENABLED=0
    log "deterministic QoS emulator disabled (packet-level A/B remains enabled)"
    return
  fi
  if ip netns exec "$ISP_NS" tc qdisc replace dev vir root tbf \
      rate 2mbit burst 64kb latency 100ms 2>"$RESULT_DIR/qos-probe.log"; then
    QOS_ENABLED=1
    log "optional deterministic QoS emulator is available"
  else
    QOS_ENABLED=0
    log "tc/TBF unavailable; packet assertions will run and QoS emulation will be reported as disabled"
  fi
}

reset_qos() {
  if [[ "$QOS_ENABLED" -eq 1 ]]; then
    ip netns exec "$ISP_NS" tc qdisc replace dev vir root tbf \
      rate 2mbit burst 64kb latency 100ms
  fi
}

wait_for_server() {
  for _ in $(seq 1 50); do
    if ip netns exec "$SERVER_NS" ss -lnt | grep -q ":$TCP_PORT "; then
      return 0
    fi
    sleep 0.1
  done
  return 1
}

wait_for_capture() {
  local log_file="$1"
  local pid="$2"
  for _ in $(seq 1 50); do
    kill -0 "$pid" 2>/dev/null || return 1
    grep -q 'listening on' "$log_file" 2>/dev/null && return 0
    sleep 0.1
  done
  return 1
}

start_daemon() {
  ip netns exec "$ROUTER_NS" flowfaked --config /tmp/flowfake-test.json \
    >"$RESULT_DIR/daemon-on.log" 2>&1 &
  DAEMON_PID=$!
  for _ in $(seq 1 30); do
    if ! kill -0 "$DAEMON_PID" 2>/dev/null; then
      if grep -Eqi \
          'operation not (supported|permitted)|permission denied|protocol not (available|supported)|nfqueue.*not supported' \
          "$RESULT_DIR/daemon-on.log"; then
        write_skip "NFQUEUE userspace binding is unavailable in Docker Desktop; see daemon-on.log"
      fi
      write_failure "flowfaked exited during startup; see daemon-on.log"
    fi
    if [[ -s /tmp/flowfake/status.json ]]; then
      sleep 0.25
      if kill -0 "$DAEMON_PID" 2>/dev/null; then
        return 0
      fi
    fi
    sleep 0.1
  done
  kill -0 "$DAEMON_PID" 2>/dev/null \
    || write_failure "flowfaked did not remain running"
  log "daemon is running (status file was not required for the black-box gate)"
}

run_mode() {
  local mode="$1"
  local bulk_bytes=0
  log "running $mode scenario"
  stop_mode_processes
  ip netns exec "$ROUTER_NS" nft delete table inet flowfake_test 2>/dev/null || true
  reset_qos

  ip netns exec "$SERVER_NS" \
    python3 /opt/flowfake-tests/helpers/echo_server.py \
      --tcp-port "$TCP_PORT" \
      --udp-port "$UDP_PORT" \
      --log "$RESULT_DIR/server-$mode.jsonl" \
      >"$RESULT_DIR/server-$mode.log" 2>&1 &
  SERVER_PID=$!
  wait_for_server || write_failure "test server failed to listen in $mode mode"

  ip netns exec "$ISP_NS" \
    tcpdump --immediate-mode -i vir -nn -s 0 -U -w "$RESULT_DIR/observer-$mode.pcap" \
      "host $CLIENT_IP and host $SERVER_IP and (tcp or udp)" \
      >"$RESULT_DIR/tcpdump-observer-$mode.log" 2>&1 &
  OBSERVER_CAPTURE_PID=$!
  ip netns exec "$SERVER_NS" \
    tcpdump --immediate-mode -i vsi -nn -s 0 -U -w "$RESULT_DIR/server-$mode.pcap" \
      "host $CLIENT_IP and host $SERVER_IP and (tcp or udp)" \
      >"$RESULT_DIR/tcpdump-server-$mode.log" 2>&1 &
  SERVER_CAPTURE_PID=$!
  wait_for_capture "$RESULT_DIR/tcpdump-observer-$mode.log" "$OBSERVER_CAPTURE_PID" \
    || write_failure "observer tcpdump failed to start in $mode mode"
  wait_for_capture "$RESULT_DIR/tcpdump-server-$mode.log" "$SERVER_CAPTURE_PID" \
    || write_failure "server tcpdump failed to start in $mode mode"

  if [[ "$QOS_ENABLED" -eq 1 ]]; then
    ip netns exec "$ISP_NS" \
      python3 /opt/flowfake-tests/helpers/qos_classifier.py \
        --listen-interface vir \
        --shape-interface vir \
        --event-file "$RESULT_DIR/classifier-$mode.json" \
        >"$RESULT_DIR/classifier-$mode.log" 2>&1 &
    CLASSIFIER_PID=$!
    bulk_bytes="$BULK_BYTES"
  else
    printf '{"triggered":false,"disabled":true}\n' \
      >"$RESULT_DIR/classifier-$mode.json"
  fi

  if [[ "$mode" == "on" ]]; then
    start_daemon
    write_nft_rules
    set +e
    ip netns exec "$CLIENT_NS" ping -c 1 -W 1 -t 1 "$SERVER_IP" \
      >"$RESULT_DIR/ordinary-icmp-on.log" 2>&1
    set -e
    grep -qi 'time to live exceeded' "$RESULT_DIR/ordinary-icmp-on.log" ||
      write_failure "ordinary untagged ICMP Time Exceeded did not pass the selective guard"
  fi

  set +e
  ip netns exec "$CLIENT_NS" \
    python3 /opt/flowfake-tests/helpers/client_probe.py \
      --host "$SERVER_IP" \
      --tcp-port "$TCP_PORT" \
      --udp-port "$UDP_PORT" \
      --bulk-bytes "$bulk_bytes" \
      --output "$RESULT_DIR/client-$mode.json" \
      >"$RESULT_DIR/client-$mode.log" 2>&1
  local client_status=$?
  set -e
  sleep 0.5
  if [[ "$mode" == "on" ]]; then
    ip netns exec "$ROUTER_NS" nft list chain inet flowfake_test icmp_guard \
      >"$RESULT_DIR/icmp-guard-on.txt"
    guard_count="$(
      awk '/flowfake tagged IPv4 ICMP error guard/ {
        for (i = 1; i <= NF; i++) {
          if ($i == "packets") { print $(i + 1); exit }
        }
      }' "$RESULT_DIR/icmp-guard-on.txt"
    )"
    case "$guard_count" in ''|*[!0-9]*) guard_count=0 ;; esac
    [[ "$guard_count" -ge 2 ]] ||
      write_failure "tagged ICMP guard did not intercept TCP/UDP decoy errors"
    printf '{"ordinary_time_exceeded_returned":true,"tagged_errors_dropped":%s}\n' \
      "$guard_count" >"$RESULT_DIR/icmp-guard-on.json"
  else
    printf '{"ordinary_time_exceeded_returned":true,"tagged_errors_dropped":0}\n' \
      >"$RESULT_DIR/icmp-guard-off.json"
  fi
  stop_mode_processes
  ip netns exec "$ROUTER_NS" nft delete table inet flowfake_test 2>/dev/null || true
  if [[ "$client_status" -ne 0 ]]; then
    write_failure "client probe failed in $mode mode; see client-$mode.log"
  fi
}

setup_topology
check_nfqueue_kernel
write_config
configure_qos

{
  printf 'uname: '
  uname -a
  printf 'nft: '
  nft --version
  printf 'ip: '
  ip -Version
  printf 'flowfaked: '
  flowfaked --version 2>&1 || true
} >"$RESULT_DIR/environment.txt"

run_mode off
run_mode on

analyzer_args=(
  --observer-off "$RESULT_DIR/observer-off.pcap"
  --server-off "$RESULT_DIR/server-off.pcap"
  --server-log-off "$RESULT_DIR/server-off.jsonl"
  --client-off "$RESULT_DIR/client-off.json"
  --classifier-off "$RESULT_DIR/classifier-off.json"
  --icmp-guard-off "$RESULT_DIR/icmp-guard-off.json"
  --observer-on "$RESULT_DIR/observer-on.pcap"
  --server-on "$RESULT_DIR/server-on.pcap"
  --server-log-on "$RESULT_DIR/server-on.jsonl"
  --client-on "$RESULT_DIR/client-on.json"
  --classifier-on "$RESULT_DIR/classifier-on.json"
  --icmp-guard-on "$RESULT_DIR/icmp-guard-on.json"
  --output-json "$RESULT_DIR/report.json"
  --output-markdown "$RESULT_DIR/report.md"
)
if [[ "$QOS_ENABLED" -eq 1 ]]; then
  analyzer_args+=(--qos-enabled)
fi

python3 /opt/flowfake-tests/helpers/analyze_pcap.py "${analyzer_args[@]}"
log "PASS: JSON report: $RESULT_DIR/report.json"
log "PASS: Markdown report: $RESULT_DIR/report.md"
