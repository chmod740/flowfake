'use strict';
'require form';
'require uci';
'require view';

function installStylesheet() {
	if (document.querySelector('link[data-flowfake-styles]'))
		return;

	document.head.appendChild(E('link', {
		'rel': 'stylesheet',
		'href': L.resource('flowfake/flowfake.css') + '?v=0.3.0',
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
		return _('Separate ports with commas, not spaces alone');

	tokens = value.replace(/\s+/g, '').split(',');
	for (i = 0; i < tokens.length; i++) {
		match = tokens[i].match(/^([0-9]{1,5})(?:-([0-9]{1,5}))?$/);
		if (!match)
			return _('Use only numbers, commas, and ranges, for example 80,443,8000-8010');

		first = Number(match[1]);
		last = Number(match[2] || match[1]);
		if (first < 1 || last > 65535 || first > last)
			return _('Ports must be between 1 and 65535, and a range start must not exceed its end');
	}

	return true;
}

function validatePayloadPath(sectionId, value) {
	if (/^\/etc\/flowfake\/payloads\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value || ''))
		return true;

	return _('The file must be under /etc/flowfake/payloads/ and its name may contain only letters, numbers, dots, underscores, and hyphens');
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

		m = new form.Map('flowfake', _('TCP settings'),
			_('Inject a low-TTL HTTP, TLS ClientHello, or custom prelude during TCP connection setup.'));

		s = m.section(form.NamedSection, 'tcp', 'tcp', _('TCP injection settings'));
		s.anonymous = true;
		s.addremove = false;
		s.tab('general', _('General'));
		s.tab('payload', _('Payload'));
		s.tab('advanced', _('Advanced'));

		o = s.taboption('general', form.Flag, 'enabled', _('Enable TCP injection'));
		o.default = '1';
		o.rmempty = false;

		o = s.taboption('general', form.Flag, 'outbound', _('Process outbound connections'),
			_('Send a decoy prelude for TCP connections initiated by LAN clients or the router.'));
		o.default = '1';
		o.rmempty = false;

		o = s.taboption('general', form.Flag, 'inbound', _('Process inbound connections'),
			_('Send a reverse decoy prelude for external TCP connections to router or LAN services.'));
		o.default = '0';
		o.rmempty = false;

		o = s.taboption('general', form.Value, 'ports', _('Destination ports'),
			_('Use * for all ports, or enter comma-separated ports and ranges.'));
		o.default = '80,443';
		o.validate = validatePortSpec;
		o.rmempty = false;

		o = s.taboption('general', form.Value, 'ttl', _('Decoy packet TTL'),
			_('Validate this against the real path; an excessive TTL may let the decoy payload reach its destination.'));
		o.default = '3';
		o.datatype = 'range(1,255)';
		o.rmempty = false;

		o = s.taboption('advanced', form.Flag, 'dynamic_ttl', _('Dynamic TTL'),
			_('Calculate TTL from the observed peer hop count, while retaining the fixed TTL as a lower bound.'));
		o.default = '0';
		o.rmempty = false;

		o = s.taboption('advanced', form.Value, 'dynamic_percent', _('Dynamic TTL percentage'));
		o.default = '50';
		o.datatype = 'range(1,100)';
		o.depends('dynamic_ttl', '1');
		o.rmempty = false;

		o = s.taboption('advanced', form.Value, 'repeat', _('Repetitions per trigger'));
		o.default = '2';
		o.datatype = 'range(1,10)';
		o.rmempty = false;

		o = s.taboption('advanced', form.Value, 'queue', _('NFQUEUE number'),
			_('Choose a number that is not used by another NFQUEUE program.'));
		o.default = '512';
		o.datatype = 'range(1,65535)';
		o.rmempty = false;

		o = s.taboption('advanced', form.Value, 'packet_limit', _('Triggers per connection'),
			_('Limit injection triggers for each TCP connection; FakeHTTP-style operation normally uses 1.'));
		o.default = '1';
		o.datatype = 'range(1,64)';
		o.rmempty = false;

		o = s.taboption('advanced', form.Flag, 'strip_tfo', _('Remove TCP Fast Open cookie'),
			_('Enabled by default to keep TFO from competing with the prelude for sequence space. This rewrites the TFO cookie in the real SYN and can be disabled if compatibility issues occur. Connections carrying SYN data always skip injection.'));
		o.default = '1';
		o.rmempty = false;

		o = s.taboption('payload', form.ListValue, 'payload_type', _('Payload type'));
		o.value('http', _('HTTP Host request'));
		o.value('tls', _('TLS ClientHello / SNI'));
		o.value('custom', _('Custom binary file'));
		o.default = 'http';
		o.rmempty = false;

		o = s.taboption('payload', form.Value, 'hostname', _('Decoy hostname'),
			_('HTTP Host or TLS SNI, for example www.speedtest.cn.'));
		o.default = 'www.speedtest.net';
		o.placeholder = 'www.speedtest.net';
		o.datatype = 'hostname';
		o.depends('payload_type', 'http');
		o.depends('payload_type', 'tls');
		o.rmempty = false;

		o = s.taboption('payload', form.Value, 'payload_file', _('Custom payload file'),
			_('The file must be under /etc/flowfake/payloads/ and no larger than 1200 bytes. Its type and size are checked again when the service starts.'));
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
							E('h2', {}, _('TCP prelude injection')),
							E('p', {},
								_('Send a low-TTL payload before the real handshake completes, while allowing the real connection through only once.'))
						])
					]),
					E('div', { 'class': 'flowfake-hero-tags' }, [
						E('span', { 'class': 'flowfake-chip flowfake-chip-accent' }, _('Handshake stage')),
						E('span', { 'class': 'flowfake-chip' }, _('HTTP / TLS')),
						E('span', { 'class': 'flowfake-chip' }, _('Custom payload'))
					])
				]),
				E('div', { 'class': 'flowfake-notice flowfake-notice-warning' }, [
					E('span', { 'class': 'flowfake-notice-icon' }, '!'),
					E('div', {},
						_('Start with outbound-only processing and a narrow port range. Validate each application before enabling inbound processing, dynamic TTL, or changing TFO handling.'))
				]),
				E('div', { 'class': 'flowfake-map' }, [ mapNode ])
			]);
		});
	}
});
