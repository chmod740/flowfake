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

function parseResult(result) {
	var raw;
	var parsed;
	var fallback;

	if (!result)
		return {
			data: {
				running: false,
				error: _('A/B helper returned no result')
			},
			raw: _('A/B helper returned no result')
		};

	raw = clippedText(result.stdout || result.stderr || '').trim();
	fallback = result.code === 0 ? _('No test results available') : _('A/B helper failed');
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
			error: _('A/B helper must return a JSON object')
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
		return { label: _('Error'), tone: 'stopped' };
	if (data && data.running) {
		switch (String(data.phase || '').toLowerCase()) {
		case 'off':
			return { label: _('Baseline test running'), tone: 'warning' };
		case 'on':
			return { label: _('Enabled-state test running'), tone: 'running' };
		default:
			return { label: _('Preparing'), tone: 'warning' };
		}
	}
	if (data && data.summary)
		return { label: _('Test complete'), tone: 'running' };

	return { label: _('Idle'), tone: 'muted' };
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
				E('div', { 'class': 'flowfake-card-eyebrow' }, _('Throughput comparison')),
				E('h3', {}, protocol.toUpperCase()),
				E('div', { 'class': 'flowfake-card-subtitle' }, _('Unit: Mbit/s'))
			])
		]),
		E('div', { 'class': 'flowfake-metrics' }, [
			E('div', { 'class': 'flowfake-metric' }, [
				E('span', { 'class': 'flowfake-metric-label' }, _('Off')),
				E('span', { 'class': 'flowfake-metric-value' }, displayValue(off))
			]),
			E('div', { 'class': 'flowfake-metric' }, [
				E('span', { 'class': 'flowfake-metric-label' }, _('On')),
				E('span', { 'class': 'flowfake-metric-value' }, displayValue(on))
			])
		]),
		E('div', { 'class': 'flowfake-card-foot' }, [
			_('Change:'),
			' ',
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
				E('th', {}, _('Stage')),
				E('th', {}, _('Protocol')),
				E('th', {}, _('Result')),
				E('th', {}, _('Throughput')),
				E('th', {}, _('Packet loss')),
				E('th', {}, _('Error'))
			])),
			E('tbody', {}, runs.map(function(run) {
				return E('tr', {}, [
					E('td', {}, run.state === 'on' ? _('On') : _('Off')),
					E('td', {}, String(run.protocol || '—').toUpperCase()),
					E('td', {}, run.ok ? _('Succeeded') : _('Failed')),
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
				E('div', { 'class': 'flowfake-panel-kicker' }, _('Live status and measurements')),
				E('h3', {}, _('A/B test results'))
			]),
			statusBadge(meta)
		])
	];

	if (data.error)
		children.push(E('div', { 'class': 'flowfake-error' }, String(data.error)));

	if (data.running)
		children.push(E('div', { 'class': 'flowfake-result-meta' }, [
			E('span', {}, [
				E('strong', {}, _('Current phase:')),
				' ',
				meta.label
			]),
			E('span', {}, [
				E('strong', {}, _('Process PID:')),
				' ',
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
					E('strong', {}, _('Target:')),
					' ',
					displayValue(data.target)
				]),
				E('span', {}, [
					E('strong', {}, _('Test sequence:')),
					' ',
					displayValue(data.sequence)
				])
			])
		]));

	if (table)
		children.push(table);

	if (data.log)
		children.push(E('pre', { 'class': 'flowfake-output' }, clippedText(data.log)));

	children.push(E('details', { 'class': 'flowfake-details' }, [
		E('summary', {}, _('View raw JSON')),
		E('pre', { 'class': 'flowfake-output' }, result.raw)
	]));

	return children;
}

return view.extend({
	fetchResult: function() {
		return L.resolveDefault(fs.exec(AB_HELPER, [ 'status' ]), {
			code: 127,
			stdout: '',
			stderr: _('Unable to execute A/B helper')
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
					? _('A/B test started')
					: _('A/B test stopped')), 'info');
			return result;
		}, this)).catch(function(error) {
			ui.addNotification(_('A/B action failed'),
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
			return Promise.reject(new Error(_('A/B action not allowed')));
		if (action === 'status')
			return this.refreshResult();

		if (action === 'start') {
			ui.showModal(_('Confirm A/B test'), [
				E('p', {}, _('The test switches FlowFake off and on and continuously consumes test bandwidth. Ensure the settings are saved and applied, and no critical connections are active.')),
				E('div', { 'class': 'right' }, [
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button',
						'click': ui.hideModal
					}, _('Cancel')),
					' ',
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-positive',
						'click': L.bind(function() {
							ui.hideModal();
							return this.runABAction(action);
						}, this)
					}, _('Start test'))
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

		m = new form.Map('flowfake', _('A/B settings'),
			_('Measures FlowFake-off and FlowFake-on results sequentially with the same target and settings. The test helper only reads the UCI options below and never executes shell commands entered on this page.'));

		s = m.section(form.NamedSection, 'ab', 'ab', _('Test settings'));
		s.anonymous = true;
		s.addremove = false;

		o = s.option(form.ListValue, 'protocol', _('Test protocol'));
		o.value('tcp', 'TCP');
		o.value('udp', 'UDP');
		o.value('both', _('TCP and UDP'));
		o.default = 'both';
		o.rmempty = false;

		o = s.option(form.Value, 'target_host', _('Target host'),
			_('Enter the hostname or IP address of a controlled test server.'));
		o.placeholder = '198.51.100.10';
		o.datatype = 'host';
		o.rmempty = false;

		o = s.option(form.Value, 'tcp_port', _('TCP test port'));
		o.default = '5201';
		o.datatype = 'port';
		o.depends('protocol', 'tcp');
		o.depends('protocol', 'both');
		o.rmempty = false;

		o = s.option(form.Value, 'udp_port', _('UDP test port'));
		o.default = '5201';
		o.datatype = 'port';
		o.depends('protocol', 'udp');
		o.depends('protocol', 'both');
		o.rmempty = false;

		o = s.option(form.Value, 'duration', _('Duration per phase (seconds)'));
		o.default = '10';
		o.datatype = 'range(5,60)';
		o.rmempty = false;

		o = s.option(form.Value, 'parallel', _('Parallel streams'));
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
							E('h2', {}, _('Diagnostics and A/B Testing')),
							E('p', {}, _('Compare TCP and UDP throughput with alternating samples while FlowFake is off and on.'))
						])
					]),
					E('div', { 'class': 'flowfake-hero-tags' }, [
						E('span', { 'class': 'flowfake-chip flowfake-chip-accent' }, _('Controlled measurement')),
						E('span', { 'class': 'flowfake-chip' }, _('iperf3'))
					])
				]),
				E('div', { 'class': 'flowfake-map' }, mapNode),
				E('div', { 'class': 'flowfake-notice flowfake-notice-warning' }, [
					E('span', { 'class': 'flowfake-notice-icon' }, '!'),
					E('div', {}, [
						E('strong', {}, _('Save and apply the settings before testing.')),
						' ',
						_('The A/B helper briefly stops and starts FlowFake. In production, ensure this will not disrupt critical connections.')
					])
				]),
				E('div', { 'class': 'flowfake-toolbar' }, [
					E('div', { 'class': 'flowfake-toolbar-groups' }, [
						E('div', { 'class': 'flowfake-action-group' }, [
							E('span', { 'class': 'flowfake-action-label' }, _('Test controls')),
							E('button', {
								'id': 'flowfake-ab-start',
								'type': 'button',
								'class': 'btn cbi-button cbi-button-positive flowfake-button',
								'disabled': initialData.running ? true : null,
								'click': L.bind(function() {
									return this.handleABAction('start');
								}, this)
							}, _('Start A/B test')),
							E('button', {
								'id': 'flowfake-ab-stop',
								'type': 'button',
								'class': 'btn cbi-button cbi-button-negative flowfake-button',
								'disabled': initialData.running ? null : true,
								'click': L.bind(function() {
									return this.handleABAction('stop');
								}, this)
							}, _('Stop test'))
						])
					]),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-action flowfake-button',
						'click': ui.createHandlerFn(this, 'handleABAction', 'status')
					}, _('Refresh results'))
				]),
				E('section', {
					'id': 'flowfake-ab-result',
					'class': 'flowfake-panel'
				}, renderResult(data[1])),
				E('div', { 'class': 'flowfake-notice' }, [
					E('span', { 'class': 'flowfake-notice-icon' }, 'i'),
					E('div', {}, _('A/B results show correlation on the current path only; they cannot by themselves prove that the ISP uses a specific classification or scheduling policy.'))
				])
			]);
		}, this));
	}
});
