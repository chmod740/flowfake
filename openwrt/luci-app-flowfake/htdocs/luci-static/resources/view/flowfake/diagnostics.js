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
		'href': L.resource('flowfake/flowfake.css') + '?v=0.2.0',
		'data-flowfake-styles': '1'
	}));
}

function clippedText(value) {
	var text = String(value == null ? '' : value);

	if (text.length > MAX_OUTPUT)
		return _('（输出过长，仅显示最后 128 KiB）') + '\n' + text.slice(-MAX_OUTPUT);

	return text;
}

function parseResult(result) {
	var raw;
	var parsed;
	var fallback;

	if (!result)
		return {
			data: {
				running: false,
				error: _('A/B helper 未返回结果')
			},
			raw: _('A/B helper 未返回结果')
		};

	raw = clippedText(result.stdout || result.stderr || '').trim();
	fallback = result.code === 0 ? _('暂无测试结果') : _('A/B helper 执行失败');
	if (!raw)
		raw = fallback;

	try {
		parsed = JSON.parse(raw);
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
			return {
				data: parsed,
				raw: clippedText(JSON.stringify(parsed, null, 2))
			};
	} catch (e) {
		return {
			data: {
				running: false,
				error: raw
			},
			raw: raw
		};
	}

	return {
		data: {
			running: false,
			error: _('A/B helper 必须返回 JSON 对象')
		},
		raw: raw
	};
}

function displayValue(value, suffix) {
	if (value == null || value === '')
		return '—';

	return String(value) + (suffix || '');
}

function phaseMeta(data) {
	if (data && data.error)
		return { label: _('异常'), tone: 'stopped' };
	if (data && data.running) {
		switch (String(data.phase || '').toLowerCase()) {
		case 'off':
			return { label: _('基线测试中'), tone: 'warning' };
		case 'on':
			return { label: _('启用测试中'), tone: 'running' };
		default:
			return { label: _('准备中'), tone: 'warning' };
		}
	}
	if (data && data.summary)
		return { label: _('测试完成'), tone: 'running' };

	return { label: _('空闲'), tone: 'muted' };
}

function statusBadge(meta) {
	return E('span', {
		'class': 'flowfake-badge flowfake-badge-' + meta.tone
	}, meta.label);
}

function summaryCard(protocol, values) {
	var off = values[protocol + '_off_mbps'];
	var on = values[protocol + '_on_mbps'];
	var delta = values[protocol + '_delta_percent'];
	var number = Number(delta);
	var tone = isFinite(number) && number > 0
		? ' flowfake-card-success'
		: isFinite(number) && number < 0
			? ' flowfake-card-warning'
			: '';

	return E('article', { 'class': 'flowfake-card' + tone }, [
		E('div', { 'class': 'flowfake-card-head' }, [
			E('div', { 'class': 'flowfake-card-title' }, [
				E('div', { 'class': 'flowfake-card-eyebrow' }, _('吞吐对比')),
				E('h3', {}, protocol.toUpperCase()),
				E('div', { 'class': 'flowfake-card-subtitle' }, _('单位：Mbit/s'))
			])
		]),
		E('div', { 'class': 'flowfake-metrics' }, [
			E('div', { 'class': 'flowfake-metric' }, [
				E('span', { 'class': 'flowfake-metric-label' }, _('关闭时')),
				E('span', { 'class': 'flowfake-metric-value' }, displayValue(off))
			]),
			E('div', { 'class': 'flowfake-metric' }, [
				E('span', { 'class': 'flowfake-metric-label' }, _('开启时')),
				E('span', { 'class': 'flowfake-metric-value' }, displayValue(on))
			])
		]),
		E('div', { 'class': 'flowfake-card-foot' }, [
			_('变化：'),
			E('strong', {}, displayValue(delta, '%'))
		])
	]);
}

function runTable(runs) {
	if (!Array.isArray(runs) || !runs.length)
		return null;

	return E('div', { 'class': 'flowfake-table-wrap' }, [
		E('table', { 'class': 'table flowfake-table' }, [
			E('thead', {}, E('tr', {}, [
				E('th', {}, _('阶段')),
				E('th', {}, _('协议')),
				E('th', {}, _('结果')),
				E('th', {}, _('吞吐')),
				E('th', {}, _('丢包')),
				E('th', {}, _('错误'))
			])),
			E('tbody', {}, runs.map(function(run) {
				return E('tr', {}, [
					E('td', {}, run.state === 'on' ? _('开启') : _('关闭')),
					E('td', {}, String(run.protocol || '—').toUpperCase()),
					E('td', {}, run.ok ? _('成功') : _('失败')),
					E('td', {}, displayValue(run.mbps, ' Mbit/s')),
					E('td', {}, displayValue(run.loss_percent, '%')),
					E('td', {}, displayValue(run.error))
				]);
			}))
		])
	]);
}

function renderResult(result) {
	var data = result && result.data ? result.data : {};
	var meta = phaseMeta(data);
	var summary = data.summary && typeof data.summary === 'object'
		? data.summary
		: null;
	var table = runTable(data.runs);
	var summaryCards = [];
	var children = [
		E('div', { 'class': 'flowfake-panel-header' }, [
			E('div', {}, [
				E('div', { 'class': 'flowfake-panel-kicker' }, _('实时状态与测量数据')),
				E('h3', {}, _('A/B 测试结果'))
			]),
			statusBadge(meta)
		])
	];

	if (data.error)
		children.push(E('div', { 'class': 'flowfake-error' }, String(data.error)));

	if (data.running)
		children.push(E('div', { 'class': 'flowfake-result-meta' }, [
			E('span', {}, [
				E('strong', {}, _('当前阶段：')),
				meta.label
			]),
			E('span', {}, [
				E('strong', {}, _('进程 PID：')),
				displayValue(data.pid)
			])
		]));

	if (summary && data.protocol !== 'udp')
		summaryCards.push(summaryCard('tcp', summary));
	if (summary && data.protocol !== 'tcp')
		summaryCards.push(summaryCard('udp', summary));

	if (summary)
		children.push(E('div', { 'class': 'flowfake-result-content' }, [
			E('div', { 'class': 'flowfake-dashboard flowfake-dashboard-compact' },
				summaryCards),
			E('div', { 'class': 'flowfake-result-meta' }, [
				E('span', {}, [
					E('strong', {}, _('目标：')),
					displayValue(data.target)
				]),
				E('span', {}, [
					E('strong', {}, _('测试顺序：')),
					displayValue(data.sequence)
				])
			])
		]));

	if (table)
		children.push(table);

	if (data.log)
		children.push(E('pre', { 'class': 'flowfake-output' }, clippedText(data.log)));

	children.push(E('details', { 'class': 'flowfake-details' }, [
		E('summary', {}, _('查看原始 JSON')),
		E('pre', { 'class': 'flowfake-output' }, result.raw)
	]));

	return children;
}

return view.extend({
	fetchResult: function() {
		return L.resolveDefault(fs.exec(AB_HELPER, [ 'status' ]), {
			code: 127,
			stdout: '',
			stderr: _('无法执行 A/B helper')
		}).then(parseResult);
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
			var details = node ? node.querySelector('details') : null;
			var detailsOpen = details ? details.open : false;

			if (node) {
				dom.content(node, renderResult(result));
				details = node.querySelector('details');
				if (details)
					details.open = detailsOpen;
			}

			this.updateActionStates(result.data);
		}.bind(this));
	},

	updateActionStates: function(data) {
		var running = !!(data && data.running);
		var start = document.getElementById('flowfake-ab-start');
		var stop = document.getElementById('flowfake-ab-stop');

		if (start && !start.classList.contains('spinning'))
			start.disabled = running;
		if (stop && !stop.classList.contains('spinning'))
			stop.disabled = !running;
	},

	runABAction: function(action) {
		var button = document.getElementById('flowfake-ab-' + action);

		if (button) {
			button.disabled = true;
			button.classList.add('spinning');
		}

		return fs.exec(AB_HELPER, [ action ]).then(L.bind(function(result) {
			if (!result || result.code !== 0)
				throw new Error(parseResult(result).raw);

			ui.addNotification(null,
				E('p', {}, action === 'start'
					? _('A/B 测试已启动')
					: _('A/B 测试已停止')), 'info');
			return result;
		}, this)).catch(function(error) {
			ui.addNotification(_('A/B 操作失败'),
				E('p', {}, String(error.message || error)), 'error');
		}).then(function() {
			if (button) {
				button.classList.remove('spinning');
				button.disabled = false;
			}
		}).then(L.bind(this.refreshResult, this));
	},

	handleABAction: function(action) {
		if (AB_ACTIONS.indexOf(action) === -1)
			return Promise.reject(new Error(_('不允许的 A/B 操作')));
		if (action === 'status')
			return this.refreshResult();

		if (action === 'start') {
			ui.showModal(_('确认开始 A/B 测试'), [
				E('p', {}, _('测试会在关闭与开启 FlowFake 的状态间切换，并持续占用测试带宽。请确认参数已保存应用，且当前没有关键连接。')),
				E('div', { 'class': 'right' }, [
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button',
						'click': ui.hideModal
					}, _('取消')),
					' ',
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-positive',
						'click': L.bind(function() {
							ui.hideModal();
							return this.runABAction(action);
						}, this)
					}, _('确认开始'))
				])
			]);
			return;
		}

		return this.runABAction(action);
	},

	render: function(data) {
		var m;
		var s;
		var o;

		installStylesheet();

		m = new form.Map('flowfake', _('A/B 参数'),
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
			var initialData = data[1] && data[1].data ? data[1].data : {};

			return E('div', { 'class': 'flowfake-page' }, [
				E('section', { 'class': 'flowfake-hero' }, [
					E('div', { 'class': 'flowfake-hero-main' }, [
						E('div', { 'class': 'flowfake-hero-mark' }, 'A/B'),
						E('div', { 'class': 'flowfake-hero-copy' }, [
							E('h2', {}, _('诊断与 A/B 测试')),
							E('p', {}, _('用交替样本比较 FlowFake 关闭与开启时的 TCP、UDP 吞吐表现。'))
						])
					]),
					E('div', { 'class': 'flowfake-hero-tags' }, [
						E('span', { 'class': 'flowfake-chip flowfake-chip-accent' }, _('受控测量')),
						E('span', { 'class': 'flowfake-chip' }, _('iperf3'))
					])
				]),
				E('div', { 'class': 'flowfake-map' }, mapNode),
				E('div', { 'class': 'flowfake-notice flowfake-notice-warning' }, [
					E('span', { 'class': 'flowfake-notice-icon' }, '!'),
					E('div', {}, [
						E('strong', {}, _('测试前请先保存并应用参数。')),
						' ',
						_('A/B helper 会短暂停止和启动 FlowFake；生产环境运行时请确认不会影响关键连接。')
					])
				]),
				E('div', { 'class': 'flowfake-toolbar' }, [
					E('div', { 'class': 'flowfake-toolbar-groups' }, [
						E('div', { 'class': 'flowfake-action-group' }, [
							E('span', { 'class': 'flowfake-action-label' }, _('测试控制')),
							E('button', {
								'id': 'flowfake-ab-start',
								'type': 'button',
								'class': 'btn cbi-button cbi-button-positive flowfake-button',
								'disabled': initialData.running ? true : null,
								'click': L.bind(function() {
									return this.handleABAction('start');
								}, this)
							}, _('开始 A/B 测试')),
							E('button', {
								'id': 'flowfake-ab-stop',
								'type': 'button',
								'class': 'btn cbi-button cbi-button-negative flowfake-button',
								'disabled': initialData.running ? null : true,
								'click': L.bind(function() {
									return this.handleABAction('stop');
								}, this)
							}, _('停止测试'))
						])
					]),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-action flowfake-button',
						'click': ui.createHandlerFn(this, 'handleABAction', 'status')
					}, _('刷新结果'))
				]),
				E('section', {
					'id': 'flowfake-ab-result',
					'class': 'flowfake-panel'
				}, renderResult(data[1])),
				E('div', { 'class': 'flowfake-notice' }, [
					E('span', { 'class': 'flowfake-notice-icon' }, 'i'),
					E('div', {}, _('A/B 结果只反映当前路径上的相关性，不能单独证明运营商采用了特定识别或调度策略。'))
				])
			]);
		}, this));
	}
});
