'use strict';
'require dom';
'require form';
'require fs';
'require poll';
'require uci';
'require ui';
'require view';

var STATUS_HELPER = '/usr/libexec/flowfake-status';
var LOG_HELPER = '/usr/libexec/flowfake-logread';
var INIT_SCRIPT = '/etc/init.d/flowfake';
var MAX_OUTPUT = 131072;
var SERVICE_ACTIONS = [ 'start', 'stop', 'restart', 'enable', 'disable' ];
var SERVICE_ACTION_LABELS = {
	start: _('启动'),
	stop: _('停止'),
	restart: _('重启'),
	enable: _('启用开机启动'),
	disable: _('禁用开机启动')
};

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

function execFailure(result, fallback) {
	var message = result && (result.stderr || result.stdout);
	return clippedText(message || fallback);
}

function parseStatus(result) {
	var raw;
	var parsed;

	if (!result || result.code !== 0)
		return {
			running: false,
			error: execFailure(result, _('状态 helper 执行失败'))
		};

	raw = clippedText(result.stdout || '').trim();
	if (!raw)
		return {
			running: false,
			error: _('状态 helper 未返回数据')
		};

	try {
		parsed = JSON.parse(raw);
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
			return parsed;
	} catch (e) {
		return {
			running: false,
			error: _('状态 helper 返回的不是有效 JSON'),
			raw: raw
		};
	}

	return {
		running: false,
		error: _('状态 helper 必须返回 JSON 对象'),
		raw: raw
	};
}

function nestedValue(object, path, fallback) {
	var value = object;
	var parts = path.split('.');
	var i;

	for (i = 0; i < parts.length; i++) {
		if (value == null || typeof value !== 'object' || !(parts[i] in value))
			return fallback;
		value = value[parts[i]];
	}

	if (value == null || value === '')
		return fallback;
	if (typeof value === 'object')
		return JSON.stringify(value);

	return String(value);
}

function truthyStatus(value) {
	return value === true || value === 1 || value === '1' ||
		value === 'running' || value === 'enabled' || value === 'active';
}

function formatCounter(value) {
	var number = Number(value);

	if (!isFinite(number) || number < 0)
		return '-';

	return String(Math.floor(number)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function formatUptime(value) {
	var seconds = Number(value);
	var days;
	var hours;
	var minutes;
	var parts = [];

	if (!isFinite(seconds) || seconds < 0)
		return '-';

	seconds = Math.floor(seconds);
	days = Math.floor(seconds / 86400);
	hours = Math.floor((seconds % 86400) / 3600);
	minutes = Math.floor((seconds % 3600) / 60);

	if (days)
		parts.push(days + _(' 天'));
	if (hours)
		parts.push(hours + _(' 小时'));
	if (minutes || !parts.length)
		parts.push(minutes + _(' 分钟'));

	return parts.join(' ');
}

function statusMeta(value, errors) {
	if (Number(errors) > 0)
		return { label: _('有错误'), tone: 'danger' };

	switch (String(value == null ? '' : value).toLowerCase()) {
	case 'active':
	case 'running':
	case 'enabled':
		return { label: _('活跃'), tone: 'running' };
	case 'waiting':
		return { label: _('等待队列'), tone: 'warning' };
	case 'disabled':
	case 'stopped':
		return { label: _('已关闭'), tone: 'muted' };
	default:
		return { label: value == null || value === '' ? _('未知') : String(value), tone: 'muted' };
	}
}

function statusBadge(meta) {
	return E('span', {
		'class': 'flowfake-badge flowfake-badge-' +
			(meta.tone === 'danger' ? 'stopped' : meta.tone)
	}, meta.label);
}

function metric(label, value) {
	return E('div', { 'class': 'flowfake-metric' }, [
		E('span', { 'class': 'flowfake-metric-label' }, label),
		E('span', { 'class': 'flowfake-metric-value' }, value)
	]);
}

function protocolCard(status, key, label, queueBoundKey) {
	var protocol = status[key] && typeof status[key] === 'object'
		? status[key]
		: {};
	var errors = Number(protocol.errors || 0);
	var meta = statusMeta(protocol.state, errors);
	var bound = truthyStatus(status[queueBoundKey]);
	var running = truthyStatus(status.running) ||
		truthyStatus(status.active) ||
		truthyStatus(status.state);
	var enabled = truthyStatus(protocol.enabled);
	var queueExpected = running && enabled;
	var queueLabel = !enabled
		? _('协议未启用')
		: !running
			? _('服务未运行')
			: bound
				? _('队列已绑定')
				: _('队列未绑定');
	var cardTone = errors > 0
		? ' flowfake-card-danger'
		: meta.tone === 'running'
			? ' flowfake-card-success'
			: meta.tone === 'warning'
				? ' flowfake-card-warning'
				: '';

	return E('article', { 'class': 'flowfake-card' + cardTone }, [
		E('div', { 'class': 'flowfake-card-head' }, [
			E('div', { 'class': 'flowfake-card-title' }, [
				E('div', { 'class': 'flowfake-card-eyebrow' }, _('协议通道')),
				E('h3', {}, label),
				E('div', { 'class': 'flowfake-card-subtitle' },
					_('NFQUEUE ') + nestedValue(protocol, 'queue', '-'))
			]),
			statusBadge(meta)
		]),
		E('div', { 'class': 'flowfake-metrics' }, [
			metric(_('已注入'), formatCounter(protocol.injected)),
			metric(_('已匹配'), formatCounter(protocol.matched)),
			metric(_('已排队'), formatCounter(protocol.queued)),
			metric(_('错误'), formatCounter(protocol.errors))
		]),
		E('div', { 'class': 'flowfake-card-foot' }, [
			E('span', {
				'class': 'flowfake-health-dot ' +
					(queueExpected
						? (bound ? 'flowfake-health-dot-ok' : 'flowfake-health-dot-warn')
						: '')
			}),
			queueLabel
		])
	]);
}

function validateInterface(sectionId, value) {
	if (value == null || value === '')
		return true;

	return /^[A-Za-z0-9_.:@-]{1,15}$/.test(value)
		? true
		: _('请输入有效的网络接口名称（最多 15 个字符）');
}

function validateMark(sectionId, value) {
	var mark;

	if (!/^0x[0-9a-fA-F]{1,8}$/.test(value || ''))
		return _('请输入十六进制 mark，例如 0x40000000');

	mark = parseInt(value, 16);
	if (mark >= 0x10000 && mark <= 0x7fffffff && (mark & 0xff) !== 1)
		return true;

	return _('内部 mark 必须在 0x10000 到 0x7fffffff，且低字节不能为 0x01');
}

function validateBypassMark(sectionId, value) {
	var mark;

	if (!/^0x[0-9a-fA-F]{1,8}$/.test(value || ''))
		return _('请输入十六进制 mark，例如 0xff');

	mark = parseInt(value, 16);
	if (mark >= 2 && mark <= 0xffffffff)
		return true;

	return _('旁路 mark 必须在 0x2 到 0xffffffff；0x1 常被透明代理用作捕获标记');
}

function validateStatusFile(sectionId, value) {
	if (/^\/(?:var\/run|tmp)\/flowfake\/[A-Za-z0-9_.-]{1,64}$/.test(value || ''))
		return true;

	return _('状态文件必须直接位于 /var/run/flowfake/ 或 /tmp/flowfake/ 下');
}

return view.extend({
	fetchStatus: function() {
		return L.resolveDefault(fs.exec(STATUS_HELPER, []), {
			code: 127,
			stdout: '',
			stderr: _('无法执行状态 helper')
		}).then(parseStatus);
	},

	fetchLog: function() {
		return L.resolveDefault(fs.exec(LOG_HELPER, []), {
			code: 127,
			stdout: '',
			stderr: _('无法执行日志 helper')
		}).then(function(result) {
			if (!result || result.code !== 0)
				return execFailure(result, _('日志读取失败'));

			return clippedText(result.stdout || _('暂无日志'));
		});
	},

	load: function() {
		return Promise.all([
			L.resolveDefault(uci.load('flowfake'), null),
			this.fetchStatus(),
			this.fetchLog()
		]);
	},

	renderStatus: function(status) {
		var running = truthyStatus(status.running) ||
			truthyStatus(status.active) ||
			truthyStatus(status.state);
		var enabled = truthyStatus(status.enabled) ||
			truthyStatus(status.autostart);
		var configured = truthyStatus(status.configured);
		var firewall = truthyStatus(status.firewall);
		var serviceMeta = running
			? { label: _('运行中'), tone: 'running' }
			: { label: configured ? _('未运行') : _('未启用'), tone: configured ? 'danger' : 'muted' };
		var raw;

		try {
			raw = JSON.stringify(status, null, 2);
		} catch (e) {
			raw = String(status);
		}

		return E('div', {}, [
			E('section', {
				'class': 'flowfake-dashboard',
				'aria-label': _('运行状态概览')
			}, [
				E('article', {
					'class': 'flowfake-card ' +
						(running ? 'flowfake-card-success' : configured ? 'flowfake-card-danger' : '')
				}, [
					E('div', { 'class': 'flowfake-card-head' }, [
						E('div', { 'class': 'flowfake-card-title' }, [
							E('div', { 'class': 'flowfake-card-eyebrow' }, _('核心服务')),
							E('h3', {}, _('FlowFake')),
							E('div', { 'class': 'flowfake-card-subtitle' },
								_('版本 ') + nestedValue(status, 'version', '-'))
						]),
						statusBadge(serviceMeta)
					]),
					E('div', { 'class': 'flowfake-metrics' }, [
						metric(_('运行时长'), formatUptime(status.uptime)),
						metric(_('WAN 接口'), nestedValue(status, 'interface', '-')),
						metric(_('进程 PID'), nestedValue(status, 'pid', '-')),
						metric(_('开机启动'), enabled ? _('已启用') : _('未启用'))
					]),
					E('div', { 'class': 'flowfake-card-foot' }, [
						E('span', {
							'class': 'flowfake-health-dot ' +
								(configured
									? (firewall ? 'flowfake-health-dot-ok' : 'flowfake-health-dot-warn')
									: '')
						}),
						!configured
							? _('配置总开关未启用')
							: firewall
								? _('nftables 规则已加载')
								: _('nftables 规则未加载')
					])
				]),
				protocolCard(status, 'tcp', 'TCP', 'tcp_queue_bound'),
				protocolCard(status, 'udp', 'UDP', 'udp_queue_bound'),
				E('article', { 'class': 'flowfake-card' }, [
					E('div', { 'class': 'flowfake-card-head' }, [
						E('div', { 'class': 'flowfake-card-title' }, [
							E('div', { 'class': 'flowfake-card-eyebrow' }, _('运行边界')),
							E('h3', {}, _('系统集成')),
							E('div', { 'class': 'flowfake-card-subtitle' },
								_('透明代理与队列状态'))
						]),
						statusBadge({
							label: configured ? _('已配置') : _('未配置'),
							tone: configured ? 'running' : 'muted'
						})
					]),
					E('div', { 'class': 'flowfake-metrics' }, [
						metric(_('防火墙'), !configured ? _('未启用') : firewall ? _('正常') : _('缺失')),
						metric(_('旁路 mark'), nestedValue(status, 'bypass_mark', '-')),
						metric(_('TCP 队列'), nestedValue(status, 'tcp_queue', '-')),
						metric(_('UDP 队列'), nestedValue(status, 'udp_queue', '-'))
					]),
					E('div', { 'class': 'flowfake-card-foot' }, [
						E('span', {
							'class': 'flowfake-health-dot ' +
								(!configured
									? ''
									: running && firewall
										? 'flowfake-health-dot-ok'
										: 'flowfake-health-dot-warn')
						}),
						!configured
							? _('等待启用')
							: running && firewall
								? _('服务与规则一致')
								: _('请检查服务与规则')
					])
				])
			]),
			status.error
				? E('div', { 'class': 'flowfake-error' }, String(status.error))
				: E([]),
			E('details', { 'class': 'flowfake-details' }, [
				E('summary', {}, _('查看完整状态 JSON')),
				E('pre', { 'class': 'flowfake-output' }, clippedText(raw))
			])
		]);
	},

	refreshStatus: function() {
		return this.fetchStatus().then(L.bind(function(status) {
			var node = document.getElementById('flowfake-status-content');
			var details = node && node.querySelector('.flowfake-details');
			var detailsOpen = !!(details && details.open);

			if (node) {
				dom.content(node, this.renderStatus(status));
				details = node.querySelector('.flowfake-details');
				if (details)
					details.open = detailsOpen;
			}

			this.updateActionStates(status);
			return status;
		}, this));
	},

	updateActionStates: function(status) {
		var running = truthyStatus(status.running) ||
			truthyStatus(status.active) ||
			truthyStatus(status.state);
		var configured = truthyStatus(status.configured);
		var enabled = truthyStatus(status.enabled) ||
			truthyStatus(status.autostart);
		var states = {
			start: running || !configured,
			stop: !running,
			restart: !running,
			enable: enabled,
			disable: !enabled
		};
		var action;
		var button;

		for (action in states) {
			button = document.getElementById('flowfake-action-' + action);
			if (button && !button.classList.contains('spinning'))
				button.disabled = states[action];
		}
	},

	refreshLog: function() {
		return this.fetchLog().then(function(log) {
			var node = document.getElementById('flowfake-log-content');
			if (node)
				dom.content(node, log);
		});
	},

	handleServiceAction: function(action) {
		var button;

		if (SERVICE_ACTIONS.indexOf(action) === -1)
			return Promise.reject(new Error(_('不允许的服务操作')));

		button = document.getElementById('flowfake-action-' + action);
		if (button) {
			button.disabled = true;
			button.classList.add('spinning');
		}

		return fs.exec(INIT_SCRIPT, [ action ]).then(L.bind(function(result) {
			if (!result || result.code !== 0)
				throw new Error(execFailure(result, _('服务操作失败')));

			ui.addNotification(null,
				E('p', {}, _('服务操作已完成：') +
					(SERVICE_ACTION_LABELS[action] || action)), 'info');
			return this.refreshStatus();
		}, this)).catch(L.bind(function(error) {
			ui.addNotification(_('FlowFake 操作失败'),
				E('p', {}, String(error.message || error)), 'error');
			return this.refreshStatus();
		}, this)).then(L.bind(function(result) {
			if (button)
				button.classList.remove('spinning');
			this.updateActionStates(result || {});
			return result;
		}, this));
	},

	render: function(data) {
		var m;
		var s;
		var o;
		var initialStatus = data[1] || {};
		var running = truthyStatus(initialStatus.running) ||
			truthyStatus(initialStatus.active) ||
			truthyStatus(initialStatus.state);
		var configured = truthyStatus(initialStatus.configured);
		var enabled = truthyStatus(initialStatus.enabled) ||
			truthyStatus(initialStatus.autostart);

		installStylesheet();

		m = new form.Map('flowfake', _('基础配置'),
			_('保存并应用配置后，再重启服务使运行中的规则生效。'));

		s = m.section(form.NamedSection, 'main', 'flowfake', _('基本设置'));
		s.anonymous = true;
		s.addremove = false;

		o = s.option(form.Flag, 'enabled', _('总开关'));
		o.default = '0';
		o.rmempty = false;

		o = s.option(form.Value, 'interface', _('WAN 接口'),
			_('填写实际设备名或后端支持的逻辑网络名，例如 eth1 或 wan。'));
		o.placeholder = 'wan';
		o.validate = validateInterface;
		o.rmempty = false;

		o = s.option(form.Flag, 'ipv6', _('处理 IPv6'));
		o.default = '0';
		o.rmempty = false;

		o = s.option(form.ListValue, 'log_level', _('日志级别'));
		o.value('error', _('错误'));
		o.value('warn', _('警告'));
		o.value('info', _('信息'));
		o.value('debug', _('调试'));
		o.default = 'info';
		o.rmempty = false;

		o = s.option(form.Value, 'mark', _('防火墙 mark'),
			_('用于避免注入包再次进入 NFQUEUE；必须与其他代理或 QoS 规则使用的 mark 不冲突。'));
		o.default = '0x40000000';
		o.validate = validateMark;
		o.rmempty = false;

		o = s.option(form.Value, 'bypass_mark', _('代理旁路 mark'),
			_('假包离开 raw socket 后改用此 mark 绕过透明代理。Passwall 常用 0xff 作为旁路标记。'));
		o.default = '0xff';
		o.validate = validateBypassMark;
		o.rmempty = false;

		o = s.option(form.Value, 'status_file', _('状态文件'),
			_('仅允许写入 FlowFake 自己的运行时目录。'));
		o.default = '/var/run/flowfake/status.json';
		o.validate = validateStatusFile;
		o.rmempty = false;

		poll.add(L.bind(this.refreshStatus, this), 5);

		return m.render().then(L.bind(function(mapNode) {
			return E('div', { 'class': 'flowfake-page' }, [
				E('section', { 'class': 'flowfake-hero' }, [
					E('div', { 'class': 'flowfake-hero-main' }, [
						E('div', { 'class': 'flowfake-hero-mark' }, 'FF'),
						E('div', { 'class': 'flowfake-hero-copy' }, [
							E('h2', {}, _('FlowFake 控制中心')),
							E('p', {},
								_('统一管理 TCP 与 UDP 的低 TTL 前置负载注入、队列健康和运行边界。'))
						])
					]),
					E('div', { 'class': 'flowfake-hero-tags' }, [
						E('span', { 'class': 'flowfake-chip flowfake-chip-accent' }, _('TCP + UDP')),
						E('span', { 'class': 'flowfake-chip' }, _('NFQUEUE')),
						E('span', { 'class': 'flowfake-chip' },
							_('版本 ') + nestedValue(initialStatus, 'version', '-'))
					])
				]),
				E('div', { 'class': 'flowfake-notice' }, [
					E('span', { 'class': 'flowfake-notice-icon' }, 'i'),
					E('div', {}, [
						E('strong', {}, _('安全提示：')),
						' ',
						_('低 TTL 不能保证伪装负载一定在目标前过期；请从窄端口范围开始并持续观察错误计数。')
					])
				]),
				E('div', { 'id': 'flowfake-status-content' },
					this.renderStatus(initialStatus)),
				E('div', { 'class': 'flowfake-toolbar' }, [
					E('div', { 'class': 'flowfake-toolbar-groups' }, [
						E('div', { 'class': 'flowfake-action-group' }, [
							E('span', { 'class': 'flowfake-action-label' }, _('服务')),
							E('button', {
								'type': 'button',
								'id': 'flowfake-action-start',
								'class': 'btn cbi-button cbi-button-positive flowfake-button',
								'disabled': running || !configured ? true : null,
								'click': L.bind(function() {
									return this.handleServiceAction('start');
								}, this)
							}, _('启动')),
							E('button', {
								'type': 'button',
								'id': 'flowfake-action-stop',
								'class': 'btn cbi-button cbi-button-negative flowfake-button',
								'disabled': !running ? true : null,
								'click': L.bind(function() {
									return this.handleServiceAction('stop');
								}, this)
							}, _('停止')),
							E('button', {
								'type': 'button',
								'id': 'flowfake-action-restart',
								'class': 'btn cbi-button cbi-button-action flowfake-button',
								'disabled': !running ? true : null,
								'click': L.bind(function() {
									return this.handleServiceAction('restart');
								}, this)
							}, _('重启'))
						]),
						E('div', { 'class': 'flowfake-action-group' }, [
							E('span', { 'class': 'flowfake-action-label' }, _('开机')),
							E('button', {
								'type': 'button',
								'id': 'flowfake-action-enable',
								'class': 'btn cbi-button cbi-button-positive flowfake-button',
								'disabled': enabled ? true : null,
								'click': L.bind(function() {
									return this.handleServiceAction('enable');
								}, this)
							}, _('启用')),
							E('button', {
								'type': 'button',
								'id': 'flowfake-action-disable',
								'class': 'btn cbi-button cbi-button-neutral flowfake-button',
								'disabled': !enabled ? true : null,
								'click': L.bind(function() {
									return this.handleServiceAction('disable');
								}, this)
							}, _('禁用'))
						])
					]),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-action flowfake-button',
						'click': ui.createHandlerFn(this, 'refreshStatus')
					}, _('刷新状态'))
				]),
				E('div', { 'class': 'flowfake-map' }, [ mapNode ]),
				E('section', { 'class': 'flowfake-panel' }, [
					E('div', { 'class': 'flowfake-panel-header' }, [
						E('div', {}, [
							E('h3', {}, _('运行日志')),
							E('div', { 'class': 'flowfake-panel-kicker' },
								_('仅显示 FlowFake 服务相关日志'))
						]),
						E('button', {
							'type': 'button',
							'class': 'btn cbi-button cbi-button-action flowfake-button',
							'click': ui.createHandlerFn(this, 'refreshLog')
						}, _('刷新日志'))
					]),
					E('pre', {
						'id': 'flowfake-log-content',
						'class': 'flowfake-output'
					}, data[2])
				])
			]);
		}, this));
	}
});
