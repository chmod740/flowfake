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
			return _('端口只能使用数字、逗号和范围，例如 443,5000-5010');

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

function validateSipUri(sectionId, value) {
	var uri = (value || '').trim();
	var match;

	if (/[\r\n\x00 \t<>"\\]/.test(uri) || uri.length > 253)
		return _('SIP URI 含有不安全字符或过长');

	uri = uri.replace(/^sips?:/i, '');
	match = uri.match(/^[^@]+@([^:;]+)(?::([0-9]{1,5}))?(?:;.*)?$/);
	if (!match)
		return _('请输入 user@example.com 或 sip:user@example.com');
	if (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535))
		return _('SIP URI 中的端口必须在 1-65535 范围内');

	return true;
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

		m = new form.Map('flowfake', _('UDP 参数'),
			_('在真实 UDP 数据报之前发送同五元组、低 TTL 的 SIP 或自定义负载。'));

		s = m.section(form.NamedSection, 'udp', 'udp', _('UDP 注入设置'));
		s.anonymous = true;
		s.addremove = false;
		s.tab('general', _('常用'));
		s.tab('payload', _('负载'));
		s.tab('advanced', _('高级'));

		o = s.taboption('general', form.Flag, 'enabled', _('启用 UDP 注入'));
		o.default = '0';
		o.rmempty = false;

		o = s.taboption('general', form.Flag, 'outbound', _('处理出站流量'),
			_('UDP 只支持 LAN 到 WAN 的出站方向。'));
		o.default = '1';
		o.rmempty = false;

		o = s.taboption('general', form.Value, 'ports', _('目标端口'),
			_('建议仅配置实际应用端口，避免影响 DNS；使用 * 表示全部 UDP 端口。'));
		o.default = '443,3478,5004,5060,19302-19309';
		o.validate = validatePortSpec;
		o.rmempty = false;

		o = s.taboption('general', form.Value, 'ttl', _('假包 TTL'),
			_('必须结合真实路径验证；TTL 过大时 SIP 或自定义负载可能抵达目标。'));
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
		o.default = '513';
		o.datatype = 'range(1,65535)';
		o.rmempty = false;

		o = s.taboption('advanced', form.Value, 'packet_limit', _('每流处理包数'),
			_('FakeSIP 风格默认处理每条 conntrack UDP 流的前 5 个真实数据报。'));
		o.default = '5';
		o.datatype = 'range(1,64)';
		o.rmempty = false;

		o = s.taboption('payload', form.ListValue, 'payload_type', _('负载类型'));
		o.value('sip', _('自动生成 SIP INVITE'));
		o.value('custom', _('自定义二进制文件'));
		o.default = 'sip';
		o.rmempty = false;

		o = s.taboption('payload', form.Value, 'sip_uri', _('SIP URI'),
			_('用于生成 INVITE 请求，可带或不带 sip:/sips: 前缀。'));
		o.default = 'sip:speedtest@example.net';
		o.validate = validateSipUri;
		o.depends('payload_type', 'sip');
		o.rmempty = false;

		o = s.taboption('payload', form.Value, 'payload_file', _('自定义负载文件'),
			_('文件必须位于 /etc/flowfake/payloads/，最大 1200 字节；服务启动时会再次校验 UDP 长度和文件大小。'));
		o.placeholder = '/etc/flowfake/payloads/udp.bin';
		o.validate = validatePayloadPath;
		o.depends('payload_type', 'custom');
		o.rmempty = false;

		return m.render().then(function(mapNode) {
			return E('div', { 'class': 'flowfake-page' }, [
				E('section', { 'class': 'flowfake-hero' }, [
					E('div', { 'class': 'flowfake-hero-main' }, [
						E('div', { 'class': 'flowfake-hero-mark' }, 'UDP'),
						E('div', { 'class': 'flowfake-hero-copy' }, [
							E('h2', {}, _('UDP 前置注入')),
							E('p', {},
								_('在真实数据报放行前发送同五元组低 TTL 负载，真实数据只交付一次。'))
						])
					]),
					E('div', { 'class': 'flowfake-hero-tags' }, [
						E('span', { 'class': 'flowfake-chip flowfake-chip-accent' }, _('仅出站')),
						E('span', { 'class': 'flowfake-chip' }, _('SIP INVITE')),
						E('span', { 'class': 'flowfake-chip' }, _('自定义负载'))
					])
				]),
				E('div', { 'class': 'flowfake-notice flowfake-notice-warning' }, [
					E('span', { 'class': 'flowfake-notice-icon' }, '!'),
					E('div', {},
						_('UDP 建议从单一应用端口和每流首包开始；不要覆盖 DNS、DHCP、NTP 等基础设施端口。'))
				]),
				E('div', { 'class': 'flowfake-map' }, [ mapNode ])
			]);
		});
	}
});
