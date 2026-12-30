/*
 * LAN discovery responder for ProDesk Teacher.
 *
 * ProDesk Student sends a small UDP "discover" message to port 3009. This
 * responder answers with the teacher instance id, name and server port.
 * The reply leaves through the same socket, so its source address is always
 * the teacher PC's current IP address on that network. When the school network
 * gives the PC a new IP address, the next reply carries the new address. No
 * restart or setting change is needed.
 */
const dgram = require('dgram');

const DISCOVERY_PORT = Number(process.env.PRODESK_DISCOVERY_PORT) || 3009;
const PROTOCOL_VERSION = 1;

function createDiscoveryResponder(options = {}) {
    const port = Number(options.port) || DISCOVERY_PORT;
    const getInfo = options.getInfo;
    const log = options.log || console;
    let socket = null;
    let closed = false;

    function sendReply(rinfo) {
        if (!socket || closed || typeof getInfo !== 'function') return;
        let info;
        try {
            info = getInfo();
        } catch (_error) {
            return;
        }
        if (!info || !info.id) return;
        const reply = Buffer.from(JSON.stringify({
            prodesk: 'teacher',
            v: PROTOCOL_VERSION,
            id: String(info.id),
            name: String(info.name || 'ProDesk Teacher'),
            port: Number(info.port) || 3001
        }), 'utf8');
        try {
            socket.send(reply, 0, reply.length, rinfo.port, rinfo.address, (error) => {
                if (error) log.warn('[DISCOVERY] Reply failed:', error.message || error);
            });
        } catch (_error) { /* ignore */ }
    }

    try {
        socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch (error) {
        log.warn('[DISCOVERY] Could not open UDP socket:', error.message || error);
        return { port, close() {} };
    }

    socket.on('error', (error) => {
        log.warn('[DISCOVERY] UDP socket error:', error.message || error);
        try { socket.close(); } catch (_error) { /* ignore */ }
        socket = null;
    });

    socket.on('message', (message, rinfo) => {
        let data;
        try {
            data = JSON.parse(Buffer.from(message).toString('utf8'));
        } catch (_error) {
            return;
        }
        if (!data || data.prodesk !== 'discover') return;
        sendReply(rinfo);
    });

    socket.bind(port, '0.0.0.0', () => {
        if (closed) return;
        try { socket.setBroadcast(true); } catch (_error) { /* ignore */ }
        log.log(`[DISCOVERY] Answering student searches on UDP port ${port}`);
    });

    return {
        port,
        close() {
            closed = true;
            if (socket) {
                try { socket.close(); } catch (_error) { /* ignore */ }
                socket = null;
            }
        }
    };
}

module.exports = { createDiscoveryResponder, DISCOVERY_PORT, PROTOCOL_VERSION };
