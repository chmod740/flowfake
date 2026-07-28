# 实现说明

## 1. 工程结构

```text
cmd/flowfaked/                 守护进程入口、信号和状态循环
internal/config/               JSON/UCI 后端配置、端口与安全校验
internal/payload/              HTTP、TLS ClientHello、SIP、自定义负载
internal/packet/               IPv4/IPv6/TCP/UDP 解析、构造、校验和、TFO
internal/engine/               TCP/UDP 状态机、限次、动态 TTL
internal/runtime/              NFQUEUE 与带 SO_MARK 的 raw socket
internal/status/               原子状态快照
openwrt/files/                 UCI、procd、nft、状态、日志、A/B helper
openwrt/luci-app-flowfake/     LuCI JavaScript 页面、菜单和最小 ACL
tests/                         独立 netns 拓扑、抓包分析和受控分类器
scripts/                       构建、打包、测试、部署入口
```

守护进程是纯 Go、`CGO_ENABLED=0` 的静态 Linux 可执行文件。用户态不依赖
`libnetfilter_queue`，但内核仍必须安装 `kmod-nfnetlink-queue` 与
`kmod-nft-queue`。

## 2. TCP 时序

### LAN 发起的出站连接

1. 出站 SYN 在 POSTROUTING 中经过队列。若 TCP Fast Open 携带真实 cookie，
   守护进程把该 option 等长替换为 NOP 并重新计算校验和；长度为 2 的
   cookie request 保留。
2. 对端 SYN-ACK 在 WAN PREROUTING 被 NFQUEUE 暂存。
3. 守护进程构造 client → server 的 `PSH|ACK`：
   - 源/目标地址和端口取 SYN-ACK 的反向五元组；
   - `seq = synack.ack`；
   - `ack = synack.seq + 1`；
   - window 128；
   - TTL/hop-limit 为固定或动态值；
   - IPv4 Identification 或 IPv6 flow-label 使用本次服务启动的随机假包
     标记。
4. raw socket 先发送配置的重复数；socket 自带高位 `SO_MARK`，不会再次进入
   FlowFake 队列。
5. 只有假包发送尝试完成后，NFQUEUE 才对真实 SYN-ACK 返回 `NF_ACCEPT`。

若 SYN 已携带 early data，守护进程不改写该 SYN，并给连接记一个短期
skip 标记；对应 SYN-ACK 不触发假负载，以免两个 payload 竞争同一序列空间。

因此在线路观察点上，假应用数据位于真实握手完成和真实应用数据之前；其
序列号又与真实连接一致。由于 TTL 很短，预期它在到达服务器前过期。

### WAN 发起的入站连接

可选的 TCP inbound 模式记录入站 SYN 的跳数，并在服务器的出站 SYN-ACK
被放行前构造 server → client 的假负载。它与出站模式共享校验、限次和
fail-open 逻辑。

## 3. UDP 时序

仅安全实现 LAN → WAN：

1. 真实 UDP 在 WAN POSTROUTING、SNAT 之后进入队列。
2. 守护进程复制已经转换好的 on-wire 源地址、目标地址、源端口和目标端口。
3. UDP Length 固定为 `8 + payload length`；IPv4/IPv6 伪首部与 UDP
   checksum 都重新计算；IP 层写入与 TCP 相同的本次启动随机假包标记。
4. 假数据报从绑定 WAN 的 raw socket 发出，在最早 OUTPUT hook 设为
   `notrack`，并把内部高位 mark 转成下游旁路 mark；它不再依赖第二次 SNAT。
5. 守护进程对排队的真实数据报只返回一次 `NF_ACCEPT`，不 raw-send 原包。

UDP inbound 被配置层拒绝。低 TTL 从路由器发往 LAN 时只需一跳，假 SIP
可能真的抵达客户端，这与“上游可见、终端不可见”的安全目标相冲突。

## 4. 动态 TTL

从收到的对端包估计初始 TTL：

```text
observed <= 64   => hops = 64  - observed
observed <= 128  => hops = 128 - observed
otherwise        => hops = 255 - observed
```

发送值为：

```text
max(fixed_ttl, hops * dynamic_percent / 100)
```

若估计跳数小于固定 TTL，则按本地/近端连接跳过注入；两者相等时允许发送，
报文会在最后一个估计转发跳点到期。UDP 动态模式在
尚未收到反向数据报、无法学习路径时直接放行真实包，不猜 TTL，也不消耗
实际注入次数。算法假设路径大致对称，因此动态模式不是精确拓扑测量。

## 5. 与 FakeHTTP / FakeSIP 的关系

| 项目 | FakeHTTP / FakeSIP | FlowFake |
|---|---|---|
| 进程 | TCP、UDP 两个独立程序 | 一个守护进程、两条独立队列 |
| 防火墙 | 程序管理 nft/iptables | OpenWrt helper 原子管理自己的 nft 表 |
| TCP 触发 | SYN/SYN-ACK 与 packet socket/NFQUEUE | 明确按 PRE/POST hook 和方向处理 |
| UDP Length | FakeSIP v0.9.1 构造存在长度问题 | 始终是 `8 + payload`，有单元/pcap 断言 |
| 真实 UDP | 原实现存在 raw-send 后继续接受的重复风险 | 永不 raw-send 原包，只 `NF_ACCEPT` 一次 |
| 方向 | FakeSIP 方向命名/分支容易混淆 | 配置以 LAN/WAN 为准；UDP 只允许出站 |
| 队列故障 | 依实现而定 | nft `bypass` + NFQUEUE fail-open flag |
| OpenWrt | 命令行为主 | UCI、procd、LuCI、hotplug、诊断和 A/B |
| 共存 | 自有规则 | 独立表、高 mark，不 flush 其他应用 |

本工程没有复制上游 C 文件，是依据公开行为和源码分析做的独立实现；由于
功能来源与兼容目标，整个工程仍选择 GPL-3.0-or-later 并保留归属。

## 6. nftables 边界

`flowfake-firewall` 生成并先以 `nft -c` 校验完整事务，再应用
`table inet flowfake`。主要约束：

- 只挂 WAN 对应接口；
- TCP、UDP 使用不同 queue；
- raw socket 绑定 WAN；内部高位 mark 负责识别自己的包；
- 最早 OUTPUT chain 对内部 mark 做 `notrack`，再转成 `bypass_mark`
  （默认 `0xff`，用于绕过 Passwall 的精确 OUTPUT 旁路规则）；
- 服务启动的配置生成阶段分别产生非零随机 16-bit `decoy_tag_v4` 和
  20-bit `decoy_tag_v6`；守护进程把它们写入 IPv4 ID / IPv6 flow-label；
- WAN PREROUTING priority `-301` 的 `decoy_icmp_guard` 只检查会向本机
  返回的 ICMP 错误：先核对引用内层 IP version，再核对引用 IPv4 ID
  （`@th,96,16`）或 IPv6 flow-label（`@th,76,20`），精确相等才 drop；
- IPv4 只覆盖 destination-unreachable、time-exceeded、parameter-problem；
  IPv6 还覆盖 packet-too-big。其余 ICMP/ICMPv6、标记不匹配的错误以及
  非 WAN 入站报文全部正常通过；
- pre/post 对 `ct state untracked` 立即返回，假包不会再次进入 queue；
- queue 使用 `bypass`；
- 排除 multicast、loopback、link-local、私网及保留目标；
- stop/remove 只执行 `delete table inet flowfake`；
- firewall/iface hotplug 只在服务 active 时恢复本表。

现有 fw4、Passwall、Wifidog 的表不会被 flush、delete 或重建。

## 7. 状态与失败处理

- 每秒把计数、最近活动和错误原子写到
  `/var/run/flowfake/status.json`。
- 两个 queue 独立注册，UDP 突发不会占用 TCP queue。
- 解析、构造或 raw-send 失败时记录错误并接受原始包。
- daemon 退出后，内核 queue bypass 继续放行。
- procd 负责 respawn；hotplug 负责防火墙重载后的幂等恢复。

`bypass` 和 NFQUEUE fail-open 主要保护没有 listener 或 queue 满时到来的
新包。若 userspace 给已排队包返回 verdict 失败，daemon 会主动退出并关闭
netlink socket，让内核释放队列后由 procd 重启；这仍可能让极少数连接出现
短暂延迟。

## 8. TTL、ICMP guard 与剩余风险

“假包会在服务器前过期”取决于真实跳数、路径对称性和 TTL 配置，不是协议
保证。过期路由器通常会返回 ICMP Time Exceeded；部分错误若到达协议栈，
可能破坏处于窗口内的 TCP 连接，或被 connected UDP / 本机代理 socket
接收。因此 FlowFake 不采用 FakeSIP 式的全局 ICMP drop，而采用“本次启动
随机标记 + 引用内层头精确匹配”的 guard，只隔离由 FlowFake 假包引起的
错误。Docker 与 UTM 都另外确认普通 TTL Exceeded 仍能返回。

该 guard 是降低副作用的工程边界，不是认证机制：

- 16-bit IPv4 ID 和 20-bit IPv6 flow-label 都不是加密标签，非 FlowFake
  报文存在低概率碰撞；WAN、错误类型、内层 version 和标签多重条件可缩小
  影响，但不能把概率变为零；
- 路径设备若改写 ID/flow-label，或返回的引用头过短、异常，guard 可能
  无法匹配；FlowFake 本身拒绝处理分片报文；
- 被精确匹配的 IPv6 Packet Too Big 也会丢弃，因此范围必须只覆盖假包标签，
  不可扩展成泛化 PMTU 过滤；
- 固定 TTL 配置过大时，假负载仍可能到达目标；动态 TTL 又依赖近似对称路径。

生产门禁必须包含真实应用连接、普通 ICMP、PMTU、QUIC/connected UDP 和
本机代理回归。发现重连、异步错误或目标收到假负载时，应缩小端口/目标范围、
降低 TTL、切换动态 TTL，或关闭对应协议。
