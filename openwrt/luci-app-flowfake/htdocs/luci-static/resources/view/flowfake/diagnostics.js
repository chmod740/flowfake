'use strict';
'require dom';
'require form';
'require fs';
'require poll';
'require uci';
'require ui';
'require view';

var AB_HELPER = '/usr/libexec/flowfake-ab';
var MAX_OUTPUT = 131072;
var AB_ACTIONS = [ 'start', 'status', 'stop' ];

function installStylesheet() {
	if (document.querySelector('link[data-flowfake-styles]'))
		return;

	document.head.appendChild(E('link', {
		'rel': 'stylesheet',
		'href': L.resource('flowfake/flowfake.css'),
		'data-flowfake-styles': '1'
	}));
}

function clippedText(value) {
	var text = String(value == null ? '' : value);

	if (text.length > MAX_OUTPUT)
		return _('（输出过长，仅显示最后 128 KiB）') + '\n' + text.slice(-MAX_OUTPUT);

	return text;
}

function formatResult(result) {
	var raw;
	var parsed;

	if (!result)
		return _('A/B helper 未返回结果');

	raw = clippedText(result.stdout || result.stderr || '').trim();
	if (!raw)
		raw = result.code === 0 ? _('暂无测试结果') : _('A/B helper 执行失败');

	try {
		parsed = JSON.parse(raw);
		return clippedText(JSON.stringify(parsed, null, 2));
	} catch (e) {
		return raw;
	}
}

return view.extend({
	fetchResult: function() {
		return L.resolveDefault(fs.exec(AB_HELPER, [ 'status' ]), {
			code: 127,
			stdout: '',
			stderr: _('无法执行 A/B helper')
		}).then(formatResult);
	},

	load: function() {
		return Promise.all([
			L.resolveDefault(uci.load('flowfake'), null),
			this.fetchResult()
		]);
	},

	refreshResult: function() {
		return this.fetchResult().then(function(result) {
			var node = document.getElementById('flowfake-ab-result');
			if (node)
				dom.content(node, result);
		});
	},

	handleABAction: function(action) {
		if (AB_ACTIONS.indexOf(action) === -1)
			return Promise.reject(new Error(_('不允许的 A/B 操作')));
		if (action === 'status')
			return this.refreshResult();

		return fs.exec(AB_HELPER, [ action ]).then(L.bind(function(result) {
			if (!result || result.code !== 0)
				throw new Error(formatResult(result));

			ui.addNotification(null,
				E('p', {}, action === 'start'
					? _('A/B 测试已启动')
					: _('A/B 测试已停止')), 'info');
			return this.refreshResult();
		}, this)).catch(function(error) {
			ui.addNotification(_('A/B 操作失败'),
				E('p', {}, String(error.message || error)), 'error');
		});
	},

	render: function(data) {
		var m;
		var s;
		var o;

		installStylesheet();

		m = new form.Map('flowfake', _('诊断与 A/B 测试'),
			_('使用相同目标和参数依次测量关闭与开启 FlowFake 的结果；测试 helper 仅读取下列 UCI 配置，不执行页面输入的 shell 命令。'));

		s = m.section(form.NamedSection, 'ab', 'ab', _('测试参数'));
		s.anonymous = true;
		s.addremove = false;

		o = s.option(form.ListValue, 'protocol', _('测试协议'));
		o.value('tcp', 'TCP');
		o.value('udp', 'UDP');
		o.value('both', _('TCP 与 UDP'));
		o.default = 'both';
		o.rmempty = false;

		o = s.option(form.Value, 'target_host', _('目标主机'),
			_('填写受控测试服务器的主机名或 IP 地址。'));
		o.placeholder = '198.51.100.10';
		o.datatype = 'host';
		o.rmempty = false;

		o = s.option(form.Value, 'tcp_port', _('TCP 测试端口'));
		o.default = '5201';
		o.datatype = 'port';
		o.depends('protocol', 'tcp');
		o.depends('protocol', 'both');
		o.rmempty = false;

		o = s.option(form.Value, 'udp_port', _('UDP 测试端口'));
		o.default = '5201';
		o.datatype = 'port';
		o.depends('protocol', 'udp');
		o.depends('protocol', 'both');
		o.rmempty = false;

		o = s.option(form.Value, 'duration', _('每阶段时长（秒）'));
		o.default = '10';
		o.datatype = 'range(5,60)';
		o.rmempty = false;

		o = s.option(form.Value, 'parallel', _('并发流数'));
		o.default = '1';
		o.datatype = 'range(1,8)';
		o.rmempty = false;

		poll.add(L.bind(this.refreshResult, this), 3);

		return m.render().then(L.bind(function(mapNode) {
			return E('div', {}, [
				E('div', { 'class': 'flowfake-warning' }, [
					E('strong', {}, _('测试前请先保存并应用参数。')),
					' ',
					_('A/B helper 可能短暂停止和启动 FlowFake；生产环境运行时请确认不会影响关键连接。')
				]),
				E('div', { 'class': 'flowfake-actions' }, [
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-positive',
						'click': ui.createHandlerFn(this, 'handleABAction', 'start')
					}, _('开始 A/B 测试')),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-negative',
						'click': ui.createHandlerFn(this, 'handleABAction', 'stop')
					}, _('停止测试')),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-action',
						'click': ui.createHandlerFn(this, 'handleABAction', 'status')
					}, _('刷新结果'))
				]),
				E('h3', {}, _('A/B 状态与结果')),
				E('pre', {
					'id': 'flowfake-ab-result',
					'class': 'flowfake-output'
				}, data[1]),
				mapNode
			]);
		}, this));
	}
});
