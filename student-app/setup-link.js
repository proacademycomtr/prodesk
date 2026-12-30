/*
 * Shared helpers for ProDesk setup links.
 *
 * A setup link looks like:
 *   prodesk://setup?server=http%3A%2F%2F192.168.1.20%3A3001
 *
 * A help session link looks like:
 *   prodesk://help?server=https%3A%2F%2Fexample.trycloudflare.com&token=...
 *
 * The teacher's app or website page builds the link. The student app parses it.
 * Setup links save the server address; help links open the Help Session window.
 */

const DEFAULT_SERVER_PORT = '3001';

function normalizeServerUrl(raw) {
    if (raw === null || raw === undefined) {
        return null;
    }
    let value = String(raw).trim();
    if (!value) {
        return null;
    }
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
        value = 'http://' + value;
    }

    let parsed;
    try {
        parsed = new URL(value);
    } catch (_error) {
        return null;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
    }
    if (!parsed.hostname || /\s/.test(parsed.hostname)) {
        return null;
    }
    if (parsed.username || parsed.password) {
        return null;
    }

    // LAN servers use port 3001. HTTPS tunnel addresses (cloudflared) have no
    // explicit port, so do not add 3001 there.
    let port = parsed.port;
    if (!port && parsed.protocol === 'http:') {
        port = DEFAULT_SERVER_PORT;
    }
    return parsed.protocol + '//' + parsed.hostname + (port ? ':' + port : '');
}

function parseProDeskUrl(rawUrl) {
    try {
        const parsed = new URL(String(rawUrl || '').trim());
        return parsed.protocol === 'prodesk:' ? parsed : null;
    } catch (_error) {
        return null;
    }
}

function parseSetupProtocolUrl(rawUrl) {
    const parsed = parseProDeskUrl(rawUrl);
    if (!parsed) {
        return null;
    }
    const route = String(parsed.hostname || '').toLowerCase();
    if (route === 'help') {
        return null;
    }
    return normalizeServerUrl(parsed.searchParams.get('server'));
}

function parseHelpProtocolUrl(rawUrl) {
    const parsed = parseProDeskUrl(rawUrl);
    if (!parsed) {
        return null;
    }
    if (String(parsed.hostname || '').toLowerCase() !== 'help') {
        return null;
    }
    const serverUrl = normalizeServerUrl(parsed.searchParams.get('server'));
    const token = String(parsed.searchParams.get('token') || '').trim();
    if (!serverUrl || !/^[a-f0-9]{16,64}$/i.test(token)) {
        return null;
    }
    return { serverUrl, token };
}

function buildSetupProtocolUrl(serverUrl) {
    const normalized = normalizeServerUrl(serverUrl);
    if (!normalized) {
        return null;
    }
    return 'prodesk://setup?server=' + encodeURIComponent(normalized);
}

module.exports = {
    DEFAULT_SERVER_PORT,
    normalizeServerUrl,
    parseSetupProtocolUrl,
    parseHelpProtocolUrl,
    buildSetupProtocolUrl
};
