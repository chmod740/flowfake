# FlowFake

**简体中文** | [English](README.md)

[![Release](https://img.shields.io/github/v/release/chmod740/flowfake?display_name=tag)](https://github.com/chmod740/flowfake/releases)
[![License](https://img.shields.io/badge/license-GPL--3.0--or--later-blue.svg)](LICENSE)
[![Go](https://img.shields.io/badge/Go-1.24%2B-00ADD8?logo=go&logoColor=white)](go.mod)
[![OpenWrt](https://img.shields.io/badge/OpenWrt-24.10-00B5E2?logo=openwrt&logoColor=white)](https://openwrt.org/)

面向 OpenWrt 的统一低 TTL TCP/UDP 前置报文注入器。

FlowFake 参考
[FakeHTTP](https://github.com/MikeWang000000/FakeHTTP) 和
[FakeSIP](https://github.com/MikeWang000000/FakeSIP) 的报文策略，用一个
守护进程、两条独立 NFQUEUE，同时提供 UCI、procd、nftables、LuCI、
状态诊断和受控 A/B 测试。

> [!IMPORTANT]
> FlowFake 是网络研究与诊断工具，不保证提高带宽，也不能证明运营商存在或
> 不存在特定分类策略。只应在自己管理或已获授权的网络中使用。项目安装后
> 默认关闭。

## v0.3.0 更新

- LuCI 改用英文作为源码基准语言，并加入完整的简体中文翻译目录。
- GitHub Release 的合并 IPK 内置中英文界面，显示语言自动跟随 LuCI。
- 新增 PO/POT 完整性门禁，并在安装包测试中验证生成的 LMO 符合
  OpenWrt 24.10 格式。

## v0.2.0 更新

- 重新设计 LuCI 控制中心：核心服务、TCP、UDP、系统集成状态集中展示。
- TCP/UDP 参数按“常用、负载、高级”分组，窄屏自动调整为单列页面。
- 服务按钮根据实时状态禁用并显示忙碌状态，避免重复发送启动或停止命令。
- A/B 页面先展示测试参数，增加启动确认、结构化结果和原始 JSON 详情。
- 使用主题语义色和局部作用域样式，兼容 LuCI Bootstrap 与 Argon 深色主题。
- 新增 PassWall 旁路说明和 LuCI CSS 打包门禁。

## 功能

| 协议 | 触发点 | 可用伪装负载 |
|---|---|---|
| TCP | 真实握手完成前 | HTTP Host、TLS ClientHello/SNI、自定义二进制 |
| UDP | 真实数据报放行前 | SIP INVITE、自定义二进制 |

- 从 NAT 后报文复制真实 WAN 五元组，避免泄漏 LAN 地址。
- 重新生成 IPv4/IPv6、TCP/UDP 长度和校验和。
- TCP、UDP 默认使用独立 queue 512/513，互不阻塞。
- 支持固定 TTL 和基于回包跳数估计的动态 TTL。
- 每次启动生成随机 IPv4 ID / IPv6 flow-label，仅过滤精确引用该标记的
  ICMP 错误，不做全局 ICMP drop。
- 使用独立 `table inet flowfake`，不会 flush fw4、PassWall 或 Wifidog。
- NFQUEUE listener 不可用时，`queue ... bypass` 保持流量 fail-open。
- 提供 LuCI 状态、TCP、UDP、诊断/A/B 四个页面。

## 数据路径

```mermaid
flowchart LR
    C["LAN 客户端"] --> R["OpenWrt / nftables"]
    R --> QT["NFQUEUE 512 / TCP"]
    R --> QU["NFQUEUE 513 / UDP"]
    QT --> D["flowfaked"]
    QU --> D
    D --> F["低 TTL 伪装报文"]
    D --> A["NF_ACCEPT 真实报文"]
    F --> O["上游观察点"]
    O -. "TTL 到期" .-> X["目标前过期"]
    A --> S["真实目标"]
```

低 TTL 只能降低伪装报文抵达目标的概率，并不是协议保证。TTL 过大、目标
过近或路由变化时，伪装负载仍可能到达目标。

## 兼容性

- 已验证：OpenWrt 24.10、Linux kernel 6.6、x86_64。
- Release 当前提供 x86_64 IPK。
- 打包脚本还支持常见 ARM、AArch64、MIPS、RISC-V OpenWrt 架构，但应在
  对应设备上重新完成报文和连通性验收。
- 守护进程为纯 Go 静态二进制，不依赖 `libnetfilter_queue` 用户态库。
- 内核需要 `kmod-nfnetlink-queue` 与 `kmod-nft-queue`。

### PassWall

FlowFake 默认使用内部 mark `0x40000000` 识别自己构造的报文，并在最早的
OUTPUT hook 将其设为 `notrack` 后转换为旁路 mark `0xff`。这与 PassWall
nftables 模式常用的精确 `meta mark 0xff return` 规则兼容；PassWall 使用
其他旁路值时，应同步调整 `flowfake.main.bypass_mark`。

两者共存不等于所有代理流量都会触发 FlowFake。直连流量按原始端口匹配；
经 PassWall 代理后，FlowFake 在 WAN 侧看到的是代理节点的外层连接，只有
外层协议和端口也落入 FlowFake 范围时才会注入。PassWall 主动阻断的 QUIC
或已经转换为其他端口的代理连接不会进入相应 FlowFake 规则。

## 从 Release 安装

```sh
VERSION=0.3.0
BASE="https://github.com/chmod740/flowfake/releases/download/v${VERSION}"

wget "${BASE}/flowfake_${VERSION}_x86_64.ipk"
wget "${BASE}/flowfake_${VERSION}_x86_64.ipk.sha256"
sha256sum -c "flowfake_${VERSION}_x86_64.ipk.sha256"

opkg update
opkg install kmod-nfnetlink-queue kmod-nft-queue
opkg install "./flowfake_${VERSION}_x86_64.ipk"
```

从 v0.1.0 或 v0.2.0 升级时，先备份 `/etc/config/flowfake`，再安装
v0.3.0 IPK。该文件是 conffile，正常升级会保留现有配置。升级过程会停止
旧服务，新包不会自动恢复正在运行的注入；请在维护窗口核对
`main.enabled` 后显式执行 `/etc/init.d/flowfake restart`，并检查状态、
队列和防火墙规则。

安装后访问 LuCI：

```text
服务 → FlowFake
```

GitHub Release 提供的 FlowFake 合并 IPK 已内置英文和简体中文界面，无需
另装 FlowFake 语言包；页面语言跟随 LuCI 当前语言。简体中文系统仍需安装
OpenWrt 的 `luci-i18n-base-zh-cn` 基础语言包。使用 OpenWrt buildroot
原生构建时，`luci.mk` 会按标准方式另行生成
`luci-i18n-flowfake-zh-cn` 软件包。

软件包会注册开机服务，但总开关保持关闭。先检查 WAN 接口、端口、TTL 和
队列，再显式启用：

```sh
uci set flowfake.main.enabled='1'
uci commit flowfake
/etc/init.d/flowfake restart
/usr/libexec/flowfake-status
```

状态中至少应满足：

```text
running=true
firewall=true
tcp_queue_bound=true     # TCP 启用时
udp_queue_bound=true     # UDP 启用时
tcp.errors=0
udp.errors=0
```

## 建议的起始配置

默认总开关和 UDP 都安全关闭；下表列出随包安装的初始配置：

| 参数 | TCP | UDP |
|---|---|---|
| enabled | 配置启用，总开关关闭 | 关闭 |
| direction | outbound | outbound |
| ports | `80,443` | `443,3478,5004,5060,19302-19309` |
| ttl | 3 | 3 |
| repeat | 2 | 2 |
| packet_limit | 1 | 5 |
| queue | 512 | 513 |

实际部署建议从更窄的目标端口开始：

- 不要把 DNS、DHCP、NTP 等基础设施 UDP 端口加入处理范围。
- UDP 入站注入被配置层明确拒绝。
- 动态 UDP 模式在收到首个反向数据报前不会猜测 TTL，也不会注入。
- TCP Fast Open Cookie 默认做等长移除；带 SYN data 的连接会跳过注入。
- IPv6 默认关闭，只有完成 ICMPv6、PMTU 和真实应用回归后再启用。

TTL 应按实际路径测量。至少验证普通 ICMP、PMTU、TCP、QUIC/connected UDP、
本机代理和目标端日志；发现重连、异步错误或目标收到伪装负载时，应降低
TTL、缩小端口范围或关闭对应协议。

## 构建

要求 Go 1.24+：

```sh
go test -race ./...
go vet ./...

VERSION=0.3.0 \
OPENWRT_ARCH=x86_64 \
./scripts/package-openwrt.sh
```

输出位于 `dist/openwrt/`：

```text
flowfake_0.3.0_x86_64.ipk
flowfake_0.3.0_x86_64.ipk.sha256
```

其他架构示例：

```sh
VERSION=0.3.0 OPENWRT_ARCH=aarch64_generic ./scripts/package-openwrt.sh
```

## 测试

### 单元与 OpenWrt 包门禁

```sh
go test -race ./...
go vet ./...
./scripts/test-openwrt-package.sh
```

### Docker/netns 报文测试

```sh
./scripts/test-netns.sh
./scripts/test-ab.sh
```

测试在独立 network namespace 中建立：

```text
client → router/FlowFake → ISP observer → server
```

主要断言包括：

- OFF 不出现伪装报文，ON 按配置注入。
- 伪装 TCP/UDP 位于真实应用数据之前。
- NAT 后伪装包与真实包使用相同 WAN 五元组。
- UDP Length、checksum 正确，真实数据报只交付一次。
- 低 TTL 报文对 observer 可见，但不抵达测试 server。
- 精确标记的 ICMP 错误被隔离，普通 ICMP 保留。

`test-ab.sh` 使用明确标注的本地确定性分类器模拟优先级变化。它只证明
FlowFake 能驱动这种分类器，不是任何真实运营商的提速证据。

Docker 内核缺少 NFQUEUE 能力时，测试返回退出码 `77` 和
`FLOWFAKE_SKIP`，不会把跳过伪装为通过。

### 自有端点 A/B

仓库还提供：

- `scripts/test-download-ab.sh`：TCP/HTTPS Range 平衡配对测试。
- `scripts/test-udp-ttl.sh`：HTTP/3 的 OFF、TTL 3/5/7 平衡区组测试。
- `scripts/h3-download.py`：严格 HTTP/3 Range 客户端，不回退 HTTP/2。

这些脚本会操作指定 OpenWrt 测试机，只能在授权环境中运行。URL 可能包含
凭据，不应提交真实 URL、令牌或服务端配置。

## 运维与回滚

停止服务只删除 FlowFake 自己的 nft table：

```sh
/etc/init.d/flowfake stop
nft list table inet flowfake
```

最后一条命令应报告表不存在。完整部署和回滚脚本：

```sh
FLOWFAKE_HOST=root@192.168.1.1 \
./scripts/deploy-openwrt.sh --package dist/openwrt/flowfake_0.3.0_x86_64.ipk

FLOWFAKE_HOST=root@192.168.1.1 \
./scripts/rollback-openwrt.sh
```

`deploy-openwrt.sh` 使用备份和定时 fail-safe；`rollback-openwrt.sh` 默认
关闭注入且不卸载共享的内核 NFQUEUE 模块。

## 文档

- [实现与报文边界](docs/IMPLEMENTATION.md)
- [验证方法与结果](docs/VALIDATION.md)
- [部署、健康检查与回滚](docs/DEPLOYMENT.md)
- [隔离测试说明](tests/README.md)

## 与 FakeHTTP / FakeSIP 的关系

FlowFake 没有复制上游 C 文件，而是依据公开行为和源码分析独立实现。项目
统一了 TCP/UDP 进程、OpenWrt 生命周期、NAT 后五元组、精确 ICMP guard、
状态观测和 fail-open 处理。详细差异见
[实现说明](docs/IMPLEMENTATION.md)。

## 许可证

FlowFake 使用 [GPL-3.0-or-later](LICENSE)。[NOTICE](NOTICE) 保留
FakeHTTP、FakeSIP 及相关贡献者的归属；随二进制分发的 Go 模块许可证见
[THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES)。构建主机使用的 LMO 转换
helper 采用 [Apache-2.0](LICENSES/Apache-2.0.txt)。
