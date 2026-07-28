# OpenWrt 部署与回滚

本文只给出可复用、可审计的部署流程，不包含真实设备地址、访问凭据或现场
备份路径。示例地址和域名必须替换为自己管理的测试环境。

## 1. 兼容性与预检

当前 Release 的验收范围是 OpenWrt 24.10.x、x86_64、fw4/nftables 和 IPv4。
安装前确认架构、磁盘空间与 NFQUEUE：

```sh
cat /etc/openwrt_release
uname -m
uname -r
opkg print-architecture
nft --version
df -h /overlay /tmp
cat /proc/net/netfilter/nfnetlink_queue 2>/dev/null || true
nft -a list ruleset | sed -n '/queue.*\(512\|513\)/p'
```

queue 512 和 513 默认分别属于 FlowFake TCP、UDP。已有监听器或 nft 规则
占用时，先调整 FlowFake queue 编号；不要终止未知进程。

## 2. 下载和校验

```sh
VERSION=0.1.0
BASE="https://github.com/chmod740/flowfake/releases/download/v${VERSION}"

wget "${BASE}/flowfake_${VERSION}_x86_64.ipk"
wget "${BASE}/flowfake_${VERSION}_x86_64.ipk.sha256"
sha256sum -c "flowfake_${VERSION}_x86_64.ipk.sha256"
```

校验失败时停止安装，并重新从 GitHub Release 下载。

## 3. 备份

```sh
stamp="$(date +%Y%m%d-%H%M%S)"
backup="/root/flowfake-backup-$stamp"
mkdir -p "$backup"
uci export flowfake >"$backup/flowfake.uci" 2>/dev/null || true
nft list ruleset >"$backup/nft.before"
opkg list-installed >"$backup/packages.before"
```

规则备份用于比较差异，不应用来整体覆盖 fw4、Passwall 或其他服务的表。
FlowFake 停止和卸载时只应删除自己的 `table inet flowfake`。

## 4. 关闭态安装

```sh
opkg update
opkg install kmod-nfnetlink-queue kmod-nft-queue
opkg install "./flowfake_${VERSION}_x86_64.ipk"

/usr/libexec/flowfake-config show >/tmp/flowfake-check.json
/usr/sbin/flowfaked -config /tmp/flowfake-check.json -check
/usr/libexec/flowfake-status
```

软件包会注册开机服务，但总开关默认关闭。关闭态不应有 `flowfaked` 进程或
`inet flowfake` 表。此时 firewall helper 会按设计直接退出，因此真正的
nft 事务校验在下一节首次启用时完成。

## 5. 最小启用范围

先只启用 IPv4、TCP 出站 `80,443`，保持 UDP、入站和 IPv6 关闭：

```sh
uci set flowfake.main.ipv6='0'
uci set flowfake.tcp.enabled='1'
uci set flowfake.tcp.inbound='0'
uci set flowfake.tcp.outbound='1'
uci set flowfake.tcp.ports='80,443'
uci set flowfake.udp.enabled='0'
uci set flowfake.main.enabled='1'
uci commit flowfake
/etc/init.d/flowfake restart
sleep 2

/usr/libexec/flowfake-status
nft list table inet flowfake
```

如果确实需要 UDP，应从单一、可回滚的应用端口开始。不要把 DNS、DHCP、
NTP 等基础设施端口加入范围。UDP 入站模式会被配置校验拒绝。

## 6. 启用后的硬门禁

至少验证：

- TCP 启用时 queue 512 由当前 daemon 绑定；UDP 启用时 queue 513 也绑定；
- 状态中的 `tcp.errors`、`udp.errors` 为 0，运行配置与 UCI 一致；
- 管理 SSH、DNS、普通 ICMP、HTTP/HTTPS 与目标应用正常；
- `fw4 reload` 后 FlowFake 表和 queue 能恢复；
- 现有 fw4、代理、认证网关等表没有被删除；
- WAN 抓包中的假包位于真实数据前，五元组与 NAT 后真实包一致；
- 假包 TTL、长度、校验和正确，目标应用没有收到伪装负载；
- 普通 ICMP 与 PMTU 正常，guard 只过滤引用本次随机标记的错误。

低 TTL 不保证伪装报文一定在目标前过期。目标过近、路径改变或 TTL 过大时，
它仍可能到达目标；发现异步错误、重传或应用回归时，应立即缩小端口范围、
降低 TTL 或关闭对应协议。

## 7. 自动部署

仓库脚本会校验 IPK、备份配置、上传软件包，并使用定时 fail-safe：

```sh
./scripts/deploy-openwrt.sh \
  --host root@192.168.1.1 \
  --package dist/openwrt/flowfake_0.1.0_x86_64.ipk
```

先不要传 `--enable`；完成关闭态检查后，再在维护窗口显式启用。使用
`--enable` 时，脚本会自行建立第二条独立 SSH 会话，完成连通性、queue 和
注入计数门禁后提交 watchdog；任一门禁失败则保留 fail-safe 回滚路径。

## 8. A/B 与 TTL 对照

只在自有或获授权端点上测试，并使用相同目标、文件、并发和测量时长。至少
使用平衡或交替顺序：

```text
OFF → ON → ON → OFF
```

保存每个窗口的 HTTP 状态、字节数、远端地址、注入计数和错误数。单次
OFF/ON 差异不能排除服务器负载、路由、无线和时间趋势。内置本地 QoS
分类器只验证工具链，不是运营商分类或提速证据。

## 9. 立即停用与回滚

```sh
/etc/init.d/flowfake stop
uci set flowfake.main.enabled='0'
uci commit flowfake
nft delete table inet flowfake 2>/dev/null || true
```

恢复备份 UCI 时使用本次部署实际生成的目录：

```sh
uci import flowfake <"/root/flowfake-backup-<timestamp>/flowfake.uci"
uci commit flowfake
/etc/init.d/flowfake restart
```

完全卸载：

```sh
/etc/init.d/flowfake stop
opkg remove flowfake
rm -f /tmp/luci-indexcache
/etc/init.d/rpcd reload
```

内核 NFQUEUE 模块可能被其他应用共享，回滚脚本不会自动卸载它们。
