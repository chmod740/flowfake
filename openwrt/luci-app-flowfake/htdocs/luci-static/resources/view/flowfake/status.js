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
		var raw;

		try {
			raw = JSON.stringify(status, null, 2);
		} catch (e) {
			raw = String(status);
		}

		return E('div', {}, [
			E('div', { 'class': 'flowfake-summary' }, [
				E('div', { 'class': 'flowfake-card' }, [
					E('div', { 'class': 'flowfake-card-label' }, _('服务状态')),
					E('div', { 'class': 'flowfake-card-value' }, [
						E('span', {
							'class': 'flowfake-badge ' +
								(running ? 'flowfake-badge-running' : 'flowfake-badge-stopped')
						}, running ? _('运行中') : _('已停止'))
					])
				]),
				E('div', { 'class': 'flowfake-card' }, [
					E('div', { 'class': 'flowfake-card-label' }, _('开机启动')),
					E('div', { 'class': 'flowfake-card-value' },
						enabled ? _('已启用') : _('未启用'))
				]),
				E('div', { 'class': 'flowfake-card' }, [
					E('div', { 'class': 'flowfake-card-label' }, _('TCP 注入')),
					E('div', { 'class': 'flowfake-card-value' },
						nestedValue(status, 'tcp.state',
							nestedValue(status, 'tcp.enabled', '-')))
				]),
				E('div', { 'class': 'flowfake-card' }, [
					E('div', { 'class': 'flowfake-card-label' }, _('UDP 注入')),
					E('div', { 'class': 'flowfake-card-value' },
						nestedValue(status, 'udp.state',
							nestedValue(status, 'udp.enabled', '-')))
				]),
				E('div', { 'class': 'flowfake-card' }, [
					E('div', { 'class': 'flowfake-card-label' }, _('进程 PID')),
					E('div', { 'class': 'flowfake-card-value' },
						nestedValue(status, 'pid', '-'))
				]),
				E('div', { 'class': 'flowfake-card' }, [
					E('div', { 'class': 'flowfake-card-label' }, _('运行时间')),
					E('div', { 'class': 'flowfake-card-value' },
						nestedValue(status, 'uptime', '-'))
				])
			]),
			status.error
				? E('div', { 'class': 'alert-message error' }, String(status.error))
				: E([]),
			E('details', {}, [
				E('summary', {}, _('查看完整状态 JSON')),
				E('pre', { 'class': 'flowfake-output' }, clippedText(raw))
			])
		]);
	},

	refreshStatus: function() {
		return this.fetchStatus().then(L.bind(function(status) {
			var node = document.getElementById('flowfake-status-content');
			if (node)
				dom.content(node, this.renderStatus(status));
		}, this));
	},

	refreshLog: function() {
		return this.fetchLog().then(function(log) {
			var node = document.getElementById('flowfake-log-content');
			if (node)
				dom.content(node, log);
		});
	},

	handleServiceAction: function(action) {
		if (SERVICE_ACTIONS.indexOf(action) === -1)
			return Promise.reject(new Error(_('不允许的服务操作')));

		return fs.exec(INIT_SCRIPT, [ action ]).then(L.bind(function(result) {
			if (!result || result.code !== 0)
				throw new Error(execFailure(result, _('服务操作失败')));

			ui.addNotification(null,
				E('p', {}, _('服务操作已完成：') + action), 'info');
			return this.refreshStatus();
		}, this)).catch(function(error) {
			ui.addNotification(_('FlowFake 操作失败'),
				E('p', {}, String(error.message || error)), 'error');
		});
	},

	render: function(data) {
		var m;
		var s;
		var o;

		installStylesheet();

		m = new form.Map('flowfake', _('全局设置'),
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
			return E('div', {}, [
				E('h2', {}, _('FlowFake')),
				E('p', {},
					_('统一管理 TCP FakeHTTP 与 UDP FakeSIP 风格的低 TTL 前置负载注入。')),
				E('div', { 'id': 'flowfake-status-content' },
					this.renderStatus(data[1])),
				E('div', { 'class': 'flowfake-actions' }, [
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-positive',
						'click': ui.createHandlerFn(this, 'handleServiceAction', 'start')
					}, _('启动')),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-negative',
						'click': ui.createHandlerFn(this, 'handleServiceAction', 'stop')
					}, _('停止')),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-action',
						'click': ui.createHandlerFn(this, 'handleServiceAction', 'restart')
					}, _('重启')),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-positive',
						'click': ui.createHandlerFn(this, 'handleServiceAction', 'enable')
					}, _('启用开机启动')),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-neutral',
						'click': ui.createHandlerFn(this, 'handleServiceAction', 'disable')
					}, _('禁用开机启动')),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-action',
						'click': ui.createHandlerFn(this, 'refreshStatus')
					}, _('刷新状态'))
				]),
				E('div', { 'class': 'cbi-section' }, [
					E('h3', {}, _('运行日志')),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-action',
						'click': ui.createHandlerFn(this, 'refreshLog')
					}, _('刷新日志')),
					E('pre', {
						'id': 'flowfake-log-content',
						'class': 'flowfake-output'
					}, data[2])
				]),
				mapNode
			]);
		}, this));
	}
});
