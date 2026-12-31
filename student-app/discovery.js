/*
 * LAN discovery client for ProDesk Student.
 *
 * Sends a small UDP "discover" message to the local network and collects the
 * ProDesk Teacher answers ({ id, name, url }). The teacher's IP address is
 * taken from the answer packet itself, so it is always the current address.
 */
const dgram = require('dgram');
const os = require('os');

const DISCOVERY_PORT = Number(process.env.PRODESK_DISCOVERY_PORT) || 3009;
// A second ProDesk Teacher copy on the same PC answers on the next port
// (3010, then 3011). Ask on all three ports in one search.
const DISCOVERY_PORT_COUNT = 3;
const QUERY = Buffer.from(JSON.stringify({ prodesk: 'discover', v: 1 }), 'utf8');

function subnetBroadcastAddress(address, netmask) {
    const ipParts = String(address || '').split('.').map(Number);
    const maskParts = String(netmask || '').split('.').map(Number);
    if (ipParts.length !== 4 || maskParts.length !== 4) return null;
    if (ipParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    if (maskParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    return ipParts.map((part, index) => ((part & maskParts[index]) | (~maskParts[index] & 255))).join('.');
}

function getDiscoveryTargets() {
    const targets = new Set(['255.255.255.255', '127.0.0.1']);
    try {
        const interfaces = os.networkInterfaces();
        for (const name of Object.keys(interfaces)) {
            for (const info of interfaces[name] || []) {
                if (info.family !== 'IPv4' || info.internal) continue;
                const broadcast = subnetBroadcastAddress(info.address, info.netmask);
                if (broadcast) targets.add(broadcast);
            }
        }
    } catch (_error) { /* use default targets */ }
    return Array.from(targets);
}

function discoverTeachers(options = {}) {
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 1000;
    const knownId = String(options.knownId || '').trim();
    const basePort = Number(options.port) || DISCOVERY_PORT;
    const portCount = Math.max(1, Number(options.portCount) || DISCOVERY_PORT_COUNT);
    const ports = [];
    for (let i = 0; i < portCount; i++) ports.push(basePort + i);
    const targets = getDiscoveryTargets();

    return new Promise((resolve) => {
        const found = new Map();
        let finished = false;
        let timer = null;
        let repeatTimer = null;
        let socket = null;

        const finish = () => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            clearTimeout(repeatTimer);
            if (socket) {
                try { socket.close(); } catch (_error) { /* ignore */ }
                socket = null;
            }
            resolve(Array.from(found.values()));
        };

        const sendQuery = () => {
            if (!socket || finished) return;
            for (const target of targets) {
                for (const port of ports) {
                    try {
                        socket.send(QUERY, 0, QUERY.length, port, target, () => { /* best effort */ });
                    } catch (_error) { /* ignore one target/port */ }
                }
            }
        };

        try {
            socket = dgram.createSocket('udp4');
        } catch (_error) {
            resolve([]);
            return;
        }

        socket.on('error', finish);
        socket.on('message', (message, rinfo) => {
            let data;
            try {
                data = JSON.parse(Buffer.from(message).toString('utf8'));
            } catch (_error) {
                return;
            }
            if (!data || data.prodesk !== 'teacher' || !data.id) return;
            const serverPort = Number(data.port) || 3001;
            const entry = {
                id: String(data.id),
                name: String(data.name || 'ProDesk Teacher'),
                url: `http://${rinfo.address}:${serverPort}`,
                address: rinfo.address,
                port: serverPort
            };
            found.set(entry.id, entry);
            // A saved teacher answered: connect at once.
            if (knownId && entry.id === knownId) finish();
        });

        try {
            socket.bind(0, () => {
                if (finished) return;
                try { socket.setBroadcast(true); } catch (_error) { /* ignore */ }
                sendQuery();
                // One repeat covers a lost UDP packet on Wi-Fi.
                repeatTimer = setTimeout(sendQuery, Math.min(450, Math.floor(timeoutMs / 2)));
            });
        } catch (_error) {
            finish();
            return;
        }

        timer = setTimeout(finish, timeoutMs);
    });
}

module.exports = { discoverTeachers, getDiscoveryTargets, subnetBroadcastAddress, DISCOVERY_PORT, DISCOVERY_PORT_COUNT };
