# 验证报告

本文汇总 v0.2.0 发布前的可复用数据面验证，以及 v0.3.0 的双语安装包增量
验证。公开仓库不保存真实生产地址、访问令牌、运营商跳点、PID、现场备份
路径或包含用户流量的 pcap。原始运行产物默认写入被 Git 忽略的
`tests/results/`，需要在本地自行生成。

## v0.3.0 双语增量验证

本次没有修改 daemon、UCI schema 或 nftables 数据路径，沿用下文的 v0.2.0
报文级结果；新增门禁集中在 LuCI 国际化和 Release 合并 IPK：

| 门禁 | 结果 |
|---|---|
| 4 个 LuCI 页面和菜单使用英文 msgid，源码无残留中文 | PASS |
| POT 与 `zh_Hans` PO 完整覆盖 231 个唯一源字符串 | PASS |
| 占位符、首尾空格、空翻译和陈旧 msgid 检查 | PASS |
| LMO 最小样本与 OpenWrt LuCI 官方 golden vector 一致 | PASS |
| 当前完整 PO 与官方 `po2lmo` 输出逐字节一致 | PASS |
| x86_64 合并 IPK 包含 `flowfake.zh-cn.lmo` 和语言注册脚本 | PASS |
| 继承交叉编译环境时仍可生成 AArch64 包和主机端 LMO | PASS |
| OpenWrt 24.10.x UTM 中从旧版升级，语言脚本被消费、LuCI 缓存清理 | PASS |
| 同一 IPK 在 `zh_cn` 与 `en` 下显示对应菜单和 FlowFake 页面 | PASS |

UTM 验证使用默认关闭配置，不启动报文注入；中英文切换同时检查了菜单、
控制中心、状态卡片、基础配置和按钮文本。标准 OpenWrt buildroot 仍由
`luci.mk` 生成独立的 `luci-i18n-flowfake-zh-cn`，GitHub Release 的自建
合并 IPK 则把同一 LMO 直接装入主包。

## 1. 验收范围

| 项目 | 状态 |
|---|---|
| OpenWrt 24.10.x / x86_64 / kernel 6.6 | 已验收 |
| fw4 / nftables / IPv4 | 已验收 |
| TCP 出站 80/443 | 已验收 |
| UDP 出站 443 | 已做受控 HTTP/3 路径验收 |
| IPv6 | 默认关闭，未完成同等级生产验收 |
| 其他 CPU 架构 | 可交叉构建，未完成设备验收 |
| UDP 入站 | 配置层禁止 |

## 2. 自动化门禁

发布前执行：

```sh
go test -race ./...
go vet ./...

build_dir="$(mktemp -d)"
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
  go build -trimpath -o "$build_dir/flowfaked-amd64" ./cmd/flowfaked
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 \
  go build -trimpath -o "$build_dir/flowfaked-arm64" ./cmd/flowfaked

./scripts/test-openwrt-package.sh
./scripts/test-netns.sh
./scripts/test-ab.sh
```

预期结果：

```text
Go race/unit tests                         PASS
Go vet                                    PASS
linux/amd64 and linux/arm64 static build  PASS
OpenWrt package structure and scripts     PASS
Docker/netns packet assertions            PASS (12/12)
Docker/netns QoS-emulated A/B              PASS (14/14)
```

Docker 主机缺少 NFQUEUE 能力时，netns 测试以退出码 77 和
`FLOWFAKE_SKIP` 明确跳过，不把环境限制写成通过。

## 3. 报文级拓扑

测试使用四个隔离 network namespace：

```text
client → router (FlowFake + NFQUEUE) → observer → server
```

测试 TTL 为 1，observer 是路由器后的第一个三层跳点。它应看到伪装包，
server 不应抓到或交付伪装负载。

核心断言：

- OFF 时 observer 不含假 TCP/UDP，ON 时按配置注入；
- 假 TCP/UDP 位于真实应用负载前；
- NAT 后假包与真实包使用相同 WAN 五元组，不泄漏 LAN 源地址；
- IPv4 TCP/UDP 长度和校验和正确；
- 真实 UDP 恰好交付一次，真实 TCP 正常完成；
- 指定随机标记的 ICMP 错误被 guard 丢弃；
- 普通和标记不匹配的 ICMP 仍正常返回；
- daemon 不可用时 `queue ... bypass` 保持真实流量 fail-open。

在带真实 MASQUERADE 的隔离拓扑中，也验证了假包使用 SNAT 后源地址和
端口，而不是 LAN 侧元组。IPv6 构造和校验和由 Go 单元测试覆盖，不把它
记为这组 IPv4 netns 断言。

## 4. 可控分类器

`scripts/test-ab.sh` 可启动一个明确标注为模拟器的本地分类器：

- 默认链路限速 2 Mbit/s；
- observer 看到保留测试域名 `speedtest.example.com` 后切换为 40 Mbit/s；
- OFF 不触发，ON 触发；
- 完整门禁为 14/14。

这是确定性功能测试，只证明 FlowFake 能在假设存在该规则时驱动分类器。
它不证明任何真实运营商使用同一识别方法，也不是提速效果声明。

## 5. OpenWrt 虚拟机门禁

在干净的 OpenWrt 24.10.x x86_64 虚拟机上完成：

| 门禁 | 结果 |
|---|---|
| IPK、依赖、UCI、procd、状态 helper 与许可证安装 | PASS |
| LuCI 四页直链、Argon 桌面/390px、无横向滚动与 JS 错误 | PASS |
| NAT 后假包与真实包 WAN 五元组一致 | PASS |
| fake-before-real、TTL、长度与校验和 | PASS |
| 精确 ICMP guard 与普通 ICMP 共存 | PASS |
| daemon kill 时 fail-open，随后由 procd 拉起 | PASS |
| queue 冲突时拒绝启动且不伤害占用者 | PASS |
| `fw4 reload` 后恢复表、queue 和连通性 | PASS |
| 无人干预重启后服务与 queue 恢复 | PASS |

该门禁主要覆盖 TCP-only/IPv4 的安全起点。UDP 报文正确性同时由 netns
测试覆盖；IPv6 不在 v0.2.0 的已验收范围内。

v0.2.0 的数据面与 UCI schema 未改变；发布前重新执行了 OpenWrt 包门禁、
12 项 netns 报文断言和 14 项模拟分类 A/B 断言。新版 LuCI 另外在
2560px、390px 和 320px 视口检查了四页直链、主题样式、按钮状态与横向
溢出。

## 6. 自有端点 A/B

受控 HTTPS Range 测试采用固定文件、精确字节范围、平衡顺序和全新连接。
每个 OFF 窗口要求注入增量为 0；每个 ON 窗口要求注入增量为正；两种状态
都必须得到相同 HTTP 状态和精确字节数。

一次 8 对样本的路径测试中，ON/OFF 配对几何均值约为 `+0.38%`，95%
bootstrap ratio 区间约为 `[0.955, 1.048]`。区间跨越 1，且正负波动同时
存在，因此没有稳定提速证据。它只能描述一个端点、一个线路和一个时间窗，
不能证明运营商一定存在或不存在分类策略。

## 7. UDP / HTTP/3 TTL 对照

在自有 HTTP/3 端点完成了 OFF、TTL 3、TTL 5、TTL 7 的平衡区组测试：

- 每个 TTL 的发送计数与预期伪装包数量一致；
- SIP 负载、UDP Length 与 checksum 通过报文门禁；
- HTTP/3 ALPN、Range 状态和精确字节数通过；
- TTL 改变了可观察的到期深度；
- 三个 TTL 的吞吐结果接近，没有单调趋势或稳定收益。

ICMP Time Exceeded 数量不能直接等同于看到假包的节点数量，中间设备可能
抑制或限速 ICMP。低 TTL 也不保证目标收不到假包。

## 8. 双协议配置门禁

以下窄范围候选完成了 TCP/UDP 同进程、独立 queue 的连通性验收：

```text
TCP: outbound, ports 80/443, TTL 5, dynamic off,
     repeat 2, packet_limit 1, queue 512, HTTP, strip TFO
UDP: outbound, port 443, TTL 5, dynamic off,
     repeat 2, packet_limit 1, queue 513, SIP
IPv6: off
inbound: off
```

门禁确认 HTTP/1.1 和 HTTP/3 Range 均成功、TCP/UDP 注入计数增长、
`errors=0`，基础 DNS/ICMP/HTTP 与既有 nft 表共存正常。该结果证明功能链路
可用，不代表 TTL 5 或任何伪装值是运营商分类的最优参数。

## 9. 结果解释边界

- 本地 QoS 模拟器不是运营商证据；
- 单线路、单端点和短时间窗不足以做普遍结论；
- 没有稳定提速结果时，不应扩大 UDP 端口或增加每流注入次数；
- TTL 必须按实际路径复测，路由变化后原值可能失效；
- 发布资产不包含真实 URL、令牌、现场配置、原始 pcap 或流量数据。
