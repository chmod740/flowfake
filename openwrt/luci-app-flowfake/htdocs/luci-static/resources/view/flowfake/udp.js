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
			return _('Use only numbers, commas, and ranges, for example 443,5000-5010');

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

function validateSipUri(sectionId, value) {
	var uri = (value || '').trim();
	var match;

	if (/[\r\n\x00 \t<>"\\]/.test(uri) || uri.length > 253)
		return _('The SIP URI contains unsafe characters or is too long');

	uri = uri.replace(/^sips?:/i, '');
	match = uri.match(/^[^@]+@([^:;]+)(?::([0-9]{1,5}))?(?:;.*)?$/);
	if (!match)
		return _('Enter user@example.com or sip:user@example.com');
	if (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535))
		return _('The port in the SIP URI must be between 1 and 65535');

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

		m = new form.Map('flowfake', _('UDP settings'),
			_('Send a low-TTL SIP or custom payload with the same five-tuple before the real UDP datagram.'));

		s = m.section(form.NamedSection, 'udp', 'udp', _('UDP injection settings'));
		s.anonymous = true;
		s.addremove = false;
		s.tab('general', _('General'));
		s.tab('payload', _('Payload'));
		s.tab('advanced', _('Advanced'));

		o = s.taboption('general', form.Flag, 'enabled', _('Enable UDP injection'));
		o.default = '0';
		o.rmempty = false;

		o = s.taboption('general', form.Flag, 'outbound', _('Process outbound traffic'),
			_('UDP supports only the outbound LAN-to-WAN direction.'));
		o.default = '1';
		o.rmempty = false;

		o = s.taboption('general', form.Value, 'ports', _('Destination ports'),
			_('Configure only the ports used by the target application to avoid affecting DNS. Use * for all UDP ports.'));
		o.default = '443,3478,5004,5060,19302-19309';
		o.validate = validatePortSpec;
		o.rmempty = false;

		o = s.taboption('general', form.Value, 'ttl', _('Decoy packet TTL'),
			_('Validate this against the real path; an excessive TTL may let the SIP or custom payload reach its destination.'));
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
		o.default = '513';
		o.datatype = 'range(1,65535)';
		o.rmempty = false;

		o = s.taboption('advanced', form.Value, 'packet_limit', _('Datagrams per flow'),
			_('FakeSIP-style operation processes the first 5 real datagrams in each conntrack UDP flow by default.'));
		o.default = '5';
		o.datatype = 'range(1,64)';
		o.rmempty = false;

		o = s.taboption('payload', form.ListValue, 'payload_type', _('Payload type'));
		o.value('sip', _('Generated SIP INVITE'));
		o.value('custom', _('Custom binary file'));
		o.default = 'sip';
		o.rmempty = false;

		o = s.taboption('payload', form.Value, 'sip_uri', _('SIP URI'),
			_('Used to generate the INVITE request, with or without a sip:/sips: prefix.'));
		o.default = 'sip:speedtest@example.net';
		o.validate = validateSipUri;
		o.depends('payload_type', 'sip');
		o.rmempty = false;

		o = s.taboption('payload', form.Value, 'payload_file', _('Custom payload file'),
			_('The file must be under /etc/flowfake/payloads/ and no larger than 1200 bytes. UDP length and file size are checked again when the service starts.'));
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
							E('h2', {}, _('UDP prelude injection')),
							E('p', {},
								_('Send a low-TTL payload with the same five-tuple before releasing the real datagram, which is delivered only once.'))
						])
					]),
					E('div', { 'class': 'flowfake-hero-tags' }, [
						E('span', { 'class': 'flowfake-chip flowfake-chip-accent' }, _('Outbound only')),
						E('span', { 'class': 'flowfake-chip' }, _('SIP INVITE')),
						E('span', { 'class': 'flowfake-chip' }, _('Custom payload'))
					])
				]),
				E('div', { 'class': 'flowfake-notice flowfake-notice-warning' }, [
					E('span', { 'class': 'flowfake-notice-icon' }, '!'),
					E('div', {},
						_('Start UDP processing with one application port and the first datagram of each flow. Do not include infrastructure ports such as DNS, DHCP, or NTP.'))
				]),
				E('div', { 'class': 'flowfake-map' }, [ mapNode ])
			]);
		});
	}
});
