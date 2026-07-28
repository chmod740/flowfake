'use strict';
'require form';
'require uci';
'require view';

function installStylesheet() {
	if (document.querySelector('link[data-flowfake-styles]'))
		return;

	document.head.appendChild(E('link', {
		'rel': 'stylesheet',
		'href': L.resource('flowfake/flowfake.css') + '?v=0.2.0',
		'data-flowfake-styles': '1'
	}));
}

function validatePortSpec(sectionId, value) {
	var tokens;
	var i;
	var match;
	var first;
	var last;

	if (value == null || value.trim() === '' ||
	    /^(?:\*|all)$/i.test(value.trim()))
		return true;

	if (/[0-9]\s+[0-9]/.test(value))
		return _('端口之间必须使用逗号，不能只用空格分隔');

	tokens = value.replace(/\s+/g, '').split(',');
	for (i = 0; i < tokens.length; i++) {
		match = tokens[i].match(/^([0-9]{1,5})(?:-([0-9]{1,5}))?$/);
		if (!match)
			return _('端口只能使用数字、逗号和范围，例如 80,443,8000-8010');

		first = Number(match[1]);
		last = Number(match[2] || match[1]);
		if (first < 1 || last > 65535 || first > last)
			return _('端口必须在 1-65535 范围内，且范围起点不能大于终点');
	}

	return true;
}

function validatePayloadPath(sectionId, value) {
	if (/^\/etc\/flowfake\/payloads\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value || ''))
		return true;

	return _('文件必须位于 /etc/flowfake/payloads/，且文件名只能包含字母、数字、点、下划线和连字符');
}

return view.extend({
	load: function() {
		return uci.load('flowfake');
	},

	render: function() {
		var m;
		var s;
		var o;

		installStylesheet();

		m = new form.Map('flowfake', _('TCP 参数'),
			_('在 TCP 建连阶段注入低 TTL 的 HTTP、TLS ClientHello 或自定义前置负载。'));

		s = m.section(form.NamedSection, 'tcp', 'tcp', _('TCP 注入设置'));
		s.anonymous = true;
		s.addremove = false;
		s.tab('general', _('常用'));
		s.tab('payload', _('负载'));
		s.tab('advanced', _('高级'));

		o = s.taboption('general', form.Flag, 'enabled', _('启用 TCP 注入'));
		o.default = '1';
		o.rmempty = false;

		o = s.taboption('general', form.Flag, 'outbound', _('处理出站连接'),
			_('为 LAN/路由器发起的 TCP 连接发送前置假负载。'));
		o.default = '1';
		o.rmempty = false;

		o = s.taboption('general', form.Flag, 'inbound', _('处理入站连接'),
			_('为外部访问本机或 LAN 服务的 TCP 连接发送反向前置假负载。'));
		o.default = '0';
		o.rmempty = false;

		o = s.taboption('general', form.Value, 'ports', _('目标端口'),
			_('使用 * 表示全部端口；也可填写逗号分隔的端口和范围。'));
		o.default = '80,443';
		o.validate = validatePortSpec;
		o.rmempty = false;

		o = s.taboption('general', form.Value, 'ttl', _('假包 TTL'),
			_('必须结合真实路径验证；TTL 过大时伪装负载可能抵达目标。'));
		o.default = '3';
		o.datatype = 'range(1,255)';
		o.rmempty = false;

		o = s.taboption('advanced', form.Flag, 'dynamic_ttl', _('动态 TTL'),
			_('根据观测到的对端跳数计算 TTL，最终值仍受固定 TTL 下限约束。'));
		o.default = '0';
		o.rmempty = false;

		o = s.taboption('advanced', form.Value, 'dynamic_percent', _('动态 TTL 百分比'));
		o.default = '50';
		o.datatype = 'range(1,100)';
		o.depends('dynamic_ttl', '1');
		o.rmempty = false;

		o = s.taboption('advanced', form.Value, 'repeat', _('每次重复数'));
		o.default = '2';
		o.datatype = 'range(1,10)';
		o.rmempty = false;

		o = s.taboption('advanced', form.Value, 'queue', _('NFQUEUE 编号'),
			_('请选择未被其他 NFQUEUE 程序使用的编号。'));
		o.default = '512';
		o.datatype = 'range(1,65535)';
		o.rmempty = false;

		o = s.taboption('advanced', form.Value, 'packet_limit', _('每连接触发上限'),
			_('限制每条 TCP 连接触发注入的次数；FakeHTTP 风格通常为 1。'));
		o.default = '1';
		o.datatype = 'range(1,64)';
		o.rmempty = false;

		o = s.taboption('advanced', form.Flag, 'strip_tfo', _('移除 TCP Fast Open Cookie'),
			_('默认开启以避免 TFO 与前置负载竞争序列空间；此选项会改写真实 SYN 的 TFO Cookie，遇到兼容问题时可关闭。带 SYN 数据的连接始终跳过注入。'));
		o.default = '1';
		o.rmempty = false;

		o = s.taboption('payload', form.ListValue, 'payload_type', _('负载类型'));
		o.value('http', _('HTTP Host 请求'));
		o.value('tls', _('TLS ClientHello / SNI'));
		o.value('custom', _('自定义二进制文件'));
		o.default = 'http';
		o.rmempty = false;

		o = s.taboption('payload', form.Value, 'hostname', _('伪装主机名'),
			_('HTTP Host 或 TLS SNI，例如 www.speedtest.cn。'));
		o.default = 'www.speedtest.net';
		o.placeholder = 'www.speedtest.net';
		o.datatype = 'hostname';
		o.depends('payload_type', 'http');
		o.depends('payload_type', 'tls');
		o.rmempty = false;

		o = s.taboption('payload', form.Value, 'payload_file', _('自定义负载文件'),
			_('文件必须位于 /etc/flowfake/payloads/，最大 1200 字节；服务启动时会再次校验类型和大小。'));
		o.placeholder = '/etc/flowfake/payloads/tcp.bin';
		o.validate = validatePayloadPath;
		o.depends('payload_type', 'custom');
		o.rmempty = false;

		return m.render().then(function(mapNode) {
			return E('div', { 'class': 'flowfake-page' }, [
				E('section', { 'class': 'flowfake-hero' }, [
					E('div', { 'class': 'flowfake-hero-main' }, [
						E('div', { 'class': 'flowfake-hero-mark' }, 'TCP'),
						E('div', { 'class': 'flowfake-hero-copy' }, [
							E('h2', {}, _('TCP 前置注入')),
							E('p', {},
								_('在真实握手完成前发送低 TTL 负载，并保持真实连接只放行一次。'))
						])
					]),
					E('div', { 'class': 'flowfake-hero-tags' }, [
						E('span', { 'class': 'flowfake-chip flowfake-chip-accent' }, _('握手阶段')),
						E('span', { 'class': 'flowfake-chip' }, _('HTTP / TLS')),
						E('span', { 'class': 'flowfake-chip' }, _('自定义负载'))
					])
				]),
				E('div', { 'class': 'flowfake-notice flowfake-notice-warning' }, [
					E('span', { 'class': 'flowfake-notice-icon' }, '!'),
					E('div', {},
						_('建议先保持仅出站和窄端口范围；启用入站、动态 TTL 或调整 TFO 前请分别验证实际应用。'))
				]),
				E('div', { 'class': 'flowfake-map' }, [ mapNode ])
			]);
		});
	}
});
