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
	start: _('Start'),
	stop: _('Stop'),
	restart: _('Restart'),
	enable: _('Enable at boot'),
	disable: _('Disable at boot')
};

function installStylesheet() {
	if (document.querySelector('link[data-flowfake-styles]'))
		return;

	document.head.appendChild(E('link', {
		'rel': 'stylesheet',
		'href': L.resource('flowfake/flowfake.css') + '?v=0.3.0',
		'data-flowfake-styles': '1'
	}));
}

function clippedText(value) {
	var text = String(value == null ? '' : value);

	if (text.length > MAX_OUTPUT)
		return _('(Output truncated; showing the last 128 KiB only)') + '\n' + text.slice(-MAX_OUTPUT);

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
			error: execFailure(result, _('Status helper failed'))
		};

	raw = clippedText(result.stdout || '').trim();
	if (!raw)
		return {
			running: false,
			error: _('Status helper returned no data')
		};

	try {
		parsed = JSON.parse(raw);
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
			return parsed;
	} catch (e) {
		return {
			running: false,
			error: _('Status helper did not return valid JSON'),
			raw: raw
		};
	}

	return {
		running: false,
		error: _('Status helper must return a JSON object'),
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
		parts.push(_('%d d').format(days));
	if (hours)
		parts.push(_('%d h').format(hours));
	if (minutes || !parts.length)
		parts.push(_('%d min').format(minutes));

	return parts.join(' ');
}

function statusMeta(value, errors) {
	if (Number(errors) > 0)
		return { label: _('Errors'), tone: 'danger' };

	switch (String(value == null ? '' : value).toLowerCase()) {
	case 'active':
	case 'running':
	case 'enabled':
		return { label: _('Active'), tone: 'running' };
	case 'waiting':
		return { label: _('Waiting for queue'), tone: 'warning' };
	case 'disabled':
	case 'stopped':
		return { label: _('Disabled'), tone: 'muted' };
	default:
		return { label: value == null || value === '' ? _('Unknown') : String(value), tone: 'muted' };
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
		? _('Protocol disabled')
		: !running
			? _('Service not running')
			: bound
				? _('Queue bound')
				: _('Queue not bound');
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
				E('div', { 'class': 'flowfake-card-eyebrow' }, _('Protocol channel')),
				E('h3', {}, label),
				E('div', { 'class': 'flowfake-card-subtitle' },
					_('NFQUEUE %s').format(nestedValue(protocol, 'queue', '-')))
			]),
			statusBadge(meta)
		]),
		E('div', { 'class': 'flowfake-metrics' }, [
			metric(_('Injected'), formatCounter(protocol.injected)),
			metric(_('Matched'), formatCounter(protocol.matched)),
			metric(_('Queued'), formatCounter(protocol.queued)),
			metric(_('Errors'), formatCounter(protocol.errors))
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
		: _('Enter a valid network interface name (up to 15 characters)');
}

function validateMark(sectionId, value) {
	var mark;

	if (!/^0x[0-9a-fA-F]{1,8}$/.test(value || ''))
		return _('Enter a hexadecimal mark, for example 0x40000000');

	mark = parseInt(value, 16);
	if (mark >= 0x10000 && mark <= 0x7fffffff && (mark & 0xff) !== 1)
		return true;

	return _('The internal mark must be between 0x10000 and 0x7fffffff, and its low byte must not be 0x01');
}

function validateBypassMark(sectionId, value) {
	var mark;

	if (!/^0x[0-9a-fA-F]{1,8}$/.test(value || ''))
		return _('Enter a hexadecimal mark, for example 0xff');

	mark = parseInt(value, 16);
	if (mark >= 2 && mark <= 0xffffffff)
		return true;

	return _('The bypass mark must be between 0x2 and 0xffffffff; 0x1 is commonly used as a capture mark by transparent proxies');
}

function validateStatusFile(sectionId, value) {
	if (/^\/(?:var\/run|tmp)\/flowfake\/[A-Za-z0-9_.-]{1,64}$/.test(value || ''))
		return true;

	return _('The status file must be located directly under /var/run/flowfake/ or /tmp/flowfake/');
}

return view.extend({
	fetchStatus: function() {
		return L.resolveDefault(fs.exec(STATUS_HELPER, []), {
			code: 127,
			stdout: '',
			stderr: _('Unable to execute status helper')
		}).then(parseStatus);
	},

	fetchLog: function() {
		return L.resolveDefault(fs.exec(LOG_HELPER, []), {
			code: 127,
			stdout: '',
			stderr: _('Unable to execute log helper')
		}).then(function(result) {
			if (!result || result.code !== 0)
				return execFailure(result, _('Failed to read the log'));

			return clippedText(result.stdout || _('No log entries'));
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
			? { label: _('Running'), tone: 'running' }
			: { label: configured ? _('Stopped') : _('Disabled'), tone: configured ? 'danger' : 'muted' };
		var raw;

		try {
			raw = JSON.stringify(status, null, 2);
		} catch (e) {
			raw = String(status);
		}

		return E('div', {}, [
			E('section', {
				'class': 'flowfake-dashboard',
				'aria-label': _('Runtime status overview')
			}, [
				E('article', {
					'class': 'flowfake-card ' +
						(running ? 'flowfake-card-success' : configured ? 'flowfake-card-danger' : '')
				}, [
					E('div', { 'class': 'flowfake-card-head' }, [
						E('div', { 'class': 'flowfake-card-title' }, [
							E('div', { 'class': 'flowfake-card-eyebrow' }, _('Core service')),
							E('h3', {}, _('FlowFake')),
							E('div', { 'class': 'flowfake-card-subtitle' },
								_('Version %s').format(nestedValue(status, 'version', '-')))
						]),
						statusBadge(serviceMeta)
					]),
					E('div', { 'class': 'flowfake-metrics' }, [
						metric(_('Uptime'), formatUptime(status.uptime)),
						metric(_('WAN interface'), nestedValue(status, 'interface', '-')),
						metric(_('Process PID'), nestedValue(status, 'pid', '-')),
						metric(_('Start at boot'), enabled ? _('Enabled') : _('Disabled'))
					]),
					E('div', { 'class': 'flowfake-card-foot' }, [
						E('span', {
							'class': 'flowfake-health-dot ' +
								(configured
									? (firewall ? 'flowfake-health-dot-ok' : 'flowfake-health-dot-warn')
									: '')
						}),
						!configured
							? _('Master switch is disabled')
							: firewall
								? _('nftables rules loaded')
								: _('nftables rules not loaded')
					])
				]),
				protocolCard(status, 'tcp', 'TCP', 'tcp_queue_bound'),
				protocolCard(status, 'udp', 'UDP', 'udp_queue_bound'),
				E('article', { 'class': 'flowfake-card' }, [
					E('div', { 'class': 'flowfake-card-head' }, [
						E('div', { 'class': 'flowfake-card-title' }, [
							E('div', { 'class': 'flowfake-card-eyebrow' }, _('Runtime boundary')),
							E('h3', {}, _('System integration')),
							E('div', { 'class': 'flowfake-card-subtitle' },
								_('Transparent proxy and queue status'))
						]),
						statusBadge({
							label: configured ? _('Configured') : _('Not configured'),
							tone: configured ? 'running' : 'muted'
						})
					]),
					E('div', { 'class': 'flowfake-metrics' }, [
						metric(_('Firewall'), !configured ? _('Disabled') : firewall ? _('Healthy') : _('Missing')),
						metric(_('Bypass mark'), nestedValue(status, 'bypass_mark', '-')),
						metric(_('TCP queue'), nestedValue(status, 'tcp_queue', '-')),
						metric(_('UDP queue'), nestedValue(status, 'udp_queue', '-'))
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
							? _('Waiting to be enabled')
							: running && firewall
								? _('Service and rules are in sync')
								: _('Check the service and rules')
					])
				])
			]),
			status.error
				? E('div', { 'class': 'flowfake-error' }, String(status.error))
				: E([]),
			E('details', { 'class': 'flowfake-details' }, [
				E('summary', {}, _('View full status JSON')),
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
			return Promise.reject(new Error(_('Service action not allowed')));

		button = document.getElementById('flowfake-action-' + action);
		if (button) {
			button.disabled = true;
			button.classList.add('spinning');
		}

		return fs.exec(INIT_SCRIPT, [ action ]).then(L.bind(function(result) {
			if (!result || result.code !== 0)
				throw new Error(execFailure(result, _('Service action failed')));

			ui.addNotification(null,
				E('p', {}, _('Service action completed: %s').format(
					SERVICE_ACTION_LABELS[action] || action)), 'info');
			return this.refreshStatus();
		}, this)).catch(L.bind(function(error) {
			ui.addNotification(_('FlowFake action failed'),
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

		m = new form.Map('flowfake', _('Basic configuration'),
			_('Save and apply the configuration, then restart the service to update the active rules.'));

		s = m.section(form.NamedSection, 'main', 'flowfake', _('General settings'));
		s.anonymous = true;
		s.addremove = false;

		o = s.option(form.Flag, 'enabled', _('Master switch'));
		o.default = '0';
		o.rmempty = false;

		o = s.option(form.Value, 'interface', _('WAN interface'),
			_('Enter the actual device name or a logical network name supported by the backend, such as eth1 or wan.'));
		o.placeholder = 'wan';
		o.validate = validateInterface;
		o.rmempty = false;

		o = s.option(form.Flag, 'ipv6', _('Process IPv6'));
		o.default = '0';
		o.rmempty = false;

		o = s.option(form.ListValue, 'log_level', _('Log level'));
		o.value('error', _('Error'));
		o.value('warn', _('Warning'));
		o.value('info', _('Info'));
		o.value('debug', _('Debug'));
		o.default = 'info';
		o.rmempty = false;

		o = s.option(form.Value, 'mark', _('Firewall mark'),
			_('Prevents injected packets from re-entering NFQUEUE; it must not conflict with marks used by other proxy or QoS rules.'));
		o.default = '0x40000000';
		o.validate = validateMark;
		o.rmempty = false;

		o = s.option(form.Value, 'bypass_mark', _('Proxy bypass mark'),
			_('Decoy packets use this mark after leaving the raw socket to bypass transparent proxies. PassWall commonly uses 0xff as its bypass mark.'));
		o.default = '0xff';
		o.validate = validateBypassMark;
		o.rmempty = false;

		o = s.option(form.Value, 'status_file', _('Status file'),
			_('Writing is restricted to FlowFake runtime directories.'));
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
							E('h2', {}, _('FlowFake Control Center')),
							E('p', {},
								_('Manage low-TTL prelude injection for TCP and UDP, queue health, and runtime boundaries in one place.'))
						])
					]),
					E('div', { 'class': 'flowfake-hero-tags' }, [
						E('span', { 'class': 'flowfake-chip flowfake-chip-accent' }, _('TCP + UDP')),
						E('span', { 'class': 'flowfake-chip' }, _('NFQUEUE')),
						E('span', { 'class': 'flowfake-chip' },
							_('Version %s').format(nestedValue(initialStatus, 'version', '-')))
					])
				]),
				E('div', { 'class': 'flowfake-notice' }, [
					E('span', { 'class': 'flowfake-notice-icon' }, 'i'),
					E('div', {}, [
						E('strong', {}, _('Safety note:')),
						' ',
						_('A low TTL cannot guarantee that decoy payloads expire before reaching the destination. Start with a narrow port range and keep monitoring the error counters.')
					])
				]),
				E('div', { 'id': 'flowfake-status-content' },
					this.renderStatus(initialStatus)),
				E('div', { 'class': 'flowfake-toolbar' }, [
					E('div', { 'class': 'flowfake-toolbar-groups' }, [
						E('div', { 'class': 'flowfake-action-group' }, [
							E('span', { 'class': 'flowfake-action-label' }, _('Service')),
							E('button', {
								'type': 'button',
								'id': 'flowfake-action-start',
								'class': 'btn cbi-button cbi-button-positive flowfake-button',
								'disabled': running || !configured ? true : null,
								'click': L.bind(function() {
									return this.handleServiceAction('start');
								}, this)
							}, _('Start')),
							E('button', {
								'type': 'button',
								'id': 'flowfake-action-stop',
								'class': 'btn cbi-button cbi-button-negative flowfake-button',
								'disabled': !running ? true : null,
								'click': L.bind(function() {
									return this.handleServiceAction('stop');
								}, this)
							}, _('Stop')),
							E('button', {
								'type': 'button',
								'id': 'flowfake-action-restart',
								'class': 'btn cbi-button cbi-button-action flowfake-button',
								'disabled': !running ? true : null,
								'click': L.bind(function() {
									return this.handleServiceAction('restart');
								}, this)
							}, _('Restart'))
						]),
						E('div', { 'class': 'flowfake-action-group' }, [
							E('span', { 'class': 'flowfake-action-label' }, _('At boot')),
							E('button', {
								'type': 'button',
								'id': 'flowfake-action-enable',
								'class': 'btn cbi-button cbi-button-positive flowfake-button',
								'disabled': enabled ? true : null,
								'click': L.bind(function() {
									return this.handleServiceAction('enable');
								}, this)
							}, _('Enable')),
							E('button', {
								'type': 'button',
								'id': 'flowfake-action-disable',
								'class': 'btn cbi-button cbi-button-neutral flowfake-button',
								'disabled': !enabled ? true : null,
								'click': L.bind(function() {
									return this.handleServiceAction('disable');
								}, this)
							}, _('Disable'))
						])
					]),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-action flowfake-button',
						'click': ui.createHandlerFn(this, 'refreshStatus')
					}, _('Refresh status'))
				]),
				E('div', { 'class': 'flowfake-map' }, [ mapNode ]),
				E('section', { 'class': 'flowfake-panel' }, [
					E('div', { 'class': 'flowfake-panel-header' }, [
						E('div', {}, [
							E('h3', {}, _('Runtime log')),
							E('div', { 'class': 'flowfake-panel-kicker' },
								_('Shows FlowFake service logs only'))
						]),
						E('button', {
							'type': 'button',
							'class': 'btn cbi-button cbi-button-action flowfake-button',
							'click': ui.createHandlerFn(this, 'refreshLog')
						}, _('Refresh log'))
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
