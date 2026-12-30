/*
 * ProDesk Help Session server.
 *
 * Runs inside the teacher app on 127.0.0.1 (port 3002) and is exposed to the
 * internet only through a cloudflared tunnel. It is separate from the main
 * ProDesk server (port 3001), so exam, file and control endpoints stay on the LAN.
 *
 * Flow:
 *   teacher app -> startSession(), setPublicUrl()
 *   student opens  https://<tunnel>/h/<token>  (landing page) -> prodesk://help?...
 *   student app -> socket /help  auth { role:'student', token }
 *   teacher app -> socket /help  auth { role:'teacher', token, teacherToken }
 *   events: help-frame (student -> teacher), help-pointer / help-text (teacher -> student),
 *           help-stop (either side ends the session).
 */
'use strict';

const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const DEFAULT_HELP_PORT = 3002;
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_TEXT_LENGTH = 240;
const MAX_FRAME_BYTES = 3 * 1024 * 1024;

function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function normalizePointer(payload) {
    if (!payload || typeof payload !== 'object') return null;
    const x = Number(payload.x);
    const y = Number(payload.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return {
        x: Math.max(0, Math.min(1, x)),
        y: Math.max(0, Math.min(1, y))
    };
}

function cleanText(value) {
    return String(value == null ? '' : value)
        .replace(/[\r\n\t]+/g, ' ')
        .trim()
        .slice(0, MAX_TEXT_LENGTH);
}

function pageShell(title, body) {
    return '<!doctype html><html lang="tr"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>' + escapeHtml(title) + '</title><style>' +
        'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;' +
        'font-family:system-ui,-apple-system,"Segoe UI",Arial,sans-serif;background:#0f172a;color:#e5e7eb;padding:20px}' +
        '.card{max-width:440px;width:100%;background:#111c33;border:1px solid #263653;border-radius:18px;' +
        'padding:26px;box-shadow:0 18px 50px rgba(0,0,0,.4);text-align:center}' +
        'h1{font-size:20px;margin:0 0 10px}p{font-size:14px;line-height:1.6;color:#b6c2da;margin:0 0 14px}' +
        '.btn{display:inline-block;margin:8px 0 14px;padding:14px 22px;border-radius:12px;background:#facc15;' +
        'color:#1f2937;font-weight:800;font-size:16px;text-decoration:none}' +
        '.code{font-size:30px;font-weight:800;letter-spacing:6px;color:#fde68a;margin:10px 0 16px}' +
        '.small{font-size:12px;color:#8ea0bf}' +
        '.brand{font-size:12px;color:#8ea0bf;margin-bottom:14px;letter-spacing:1px}' +
        '</style></head><body><div class="card">' + body + '</div></body></html>';
}

function notFoundPage() {
    return pageShell('ProDesk Yardım Oturumu',
        '<div class="brand">ProDesk</div>' +
        '<h1>Bağlantı geçersiz</h1>' +
        '<p>Bu yardım bağlantısı geçersiz veya süresi dolmuş. Öğretmeninizden yeni bir bağlantı isteyin.</p>' +
        '<p class="small">This help link is invalid or expired.</p>');
}

function createHelpServer(options) {
    const opts = options || {};
    const teacherToken = String(opts.teacherToken || '');
    const requestedPort = Number(opts.port) || DEFAULT_HELP_PORT;
    const onSessionEnded = typeof opts.onSessionEnded === 'function' ? opts.onSessionEnded : null;

    let app = null;
    let httpServer = null;
    let io = null;
    let listening = false;
    let boundPort = 0;
    let publicUrl = null;
    let session = null;
    let expiryTimer = null;
    let teacherSocket = null;
    let studentSocket = null;
    let studentAccepted = false;
    let teacherGraceTimer = null;

    function getInfo() {
        if (!session) return { active: false };
        const base = publicUrl ? publicUrl.replace(/\/+$/, '') : null;
        return {
            active: true,
            token: session.token,
            code: session.code,
            expiresAt: session.expiresAt,
            publicUrl: base,
            localUrl: boundPort ? ('http://127.0.0.1:' + boundPort) : null,
            shareUrl: base ? (base + '/h/' + session.token) : null,
            studentWaiting: Boolean(studentSocket && !studentAccepted),
            studentConnected: Boolean(studentSocket && studentAccepted)
        };
    }

    function startSession() {
        if (session) return getInfo();
        const token = crypto.randomBytes(16).toString('hex');
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
        const now = Date.now();
        session = { token, code, createdAt: now, expiresAt: now + SESSION_TTL_MS };
        studentAccepted = false;
        clearTimeout(expiryTimer);
        expiryTimer = setTimeout(() => endSession('expired'), SESSION_TTL_MS);
        if (expiryTimer.unref) expiryTimer.unref();
        return getInfo();
    }

    function setPublicUrl(url) {
        const value = String(url || '').trim();
        publicUrl = value ? value.replace(/\/+$/, '') : null;
        return getInfo();
    }

    function endSession(reason) {
        if (!session) return;
        const endedInfo = { reason: String(reason || 'ended') };
        const t = teacherSocket;
        const s = studentSocket;
        session = null;
        studentAccepted = false;
        teacherSocket = null;
        studentSocket = null;
        publicUrl = null;
        clearTimeout(expiryTimer);
        expiryTimer = null;
        clearTimeout(teacherGraceTimer);
        teacherGraceTimer = null;
        try { if (t) { t.emit('help-session-ended', endedInfo); t.disconnect(true); } } catch (_e) { /* ignore */ }
        try { if (s) { s.emit('help-session-ended', endedInfo); s.disconnect(true); } } catch (_e) { /* ignore */ }
        if (onSessionEnded) {
            try { onSessionEnded(endedInfo); } catch (_e) { /* ignore */ }
        }
    }

    function renderLandingPage(token) {
        if (!session || session.token !== token) return null;
        const info = getInfo();
        if (!info.publicUrl) {
            return pageShell('ProDesk Yardım Oturumu',
                '<meta http-equiv="refresh" content="2">' +
                '<div class="brand">ProDesk</div>' +
                '<h1>Tünel hazırlanıyor...</h1>' +
                '<p>Bu sayfa kendini birkaç saniye içinde yeniler.</p>' +
                '<p class="small">Preparing the help tunnel...</p>');
        }
        const protocolLink = 'prodesk://help?server=' + encodeURIComponent(info.publicUrl) +
            '&token=' + encodeURIComponent(token);
        return pageShell('ProDesk Yardım Oturumu',
            '<div class="brand">ProDesk · Yardım Oturumu</div>' +
            '<h1>Öğretmen seninle bağlantı kurmak istiyor</h1>' +
            '<p>Aşağıdaki düğmeye bas. ProDesk Student açılır ve onay ekranı görünür. ' +
            'Ekranını paylaşmayı kabul edersen öğretmen ekranını görür ve sarı imleçle yer gösterir.</p>' +
            '<a class="btn" href="' + escapeHtml(protocolLink) + '">ProDesk Student ile Aç</a>' +
            '<p>Oturum kodu</p><div class="code">' + escapeHtml(info.code) + '</div>' +
            '<p class="small">ProDesk Student uygulaması gerekir. Düğme açılmazsa uygulamayı kurup bu sayfayı yenileyin.<br>' +
            'This page opens ProDesk Student. Approve the request in the app to share your screen.</p>');
    }

    function listen() {
        if (listening) {
            return Promise.resolve({ port: boundPort, localUrl: 'http://127.0.0.1:' + boundPort });
        }
        app = express();
        app.disable('x-powered-by');

        app.get('/h/:token', (req, res) => {
            const token = String((req.params && req.params.token) || '');
            const html = renderLandingPage(token);
            if (!html) {
                res.status(404).type('html').send(notFoundPage());
                return;
            }
            res.setHeader('Cache-Control', 'no-store');
            res.type('html').send(html);
        });

        app.get('/', (_req, res) => {
            res.status(404).type('html').send(notFoundPage());
        });

        httpServer = http.createServer(app);
        io = new Server(httpServer, {
            maxHttpBufferSize: MAX_FRAME_BYTES,
            serveClient: false
        });

        const nsp = io.of('/help');

        nsp.use((socket, next) => {
            const auth = socket.handshake.auth || {};
            const role = String(auth.role || '');
            if (!session) return next(new Error('no-session'));
            if (String(auth.token || '') !== session.token) return next(new Error('invalid-token'));
            if (role === 'teacher') {
                if (!teacherToken || String(auth.teacherToken || '') !== teacherToken) {
                    return next(new Error('invalid-teacher'));
                }
                return next();
            }
            if (role === 'student') return next();
            return next(new Error('invalid-role'));
        });

        nsp.on('connection', (socket) => {
            const role = String(((socket.handshake.auth || {}).role) || '');

            if (role === 'teacher') {
                if (teacherSocket && teacherSocket !== socket) {
                    try { teacherSocket.disconnect(true); } catch (_e) { /* ignore */ }
                }
                clearTimeout(teacherGraceTimer);
                teacherGraceTimer = null;
                teacherSocket = socket;

                socket.emit('help-state', {
                    code: session.code,
                    expiresAt: session.expiresAt,
                    studentWaiting: Boolean(studentSocket && !studentAccepted),
                    studentConnected: Boolean(studentSocket && studentAccepted)
                });

                socket.on('help-pointer', (payload) => {
                    if (!session || !studentSocket || !studentAccepted) return;
                    const pointer = normalizePointer(payload);
                    if (pointer) studentSocket.emit('help-pointer', pointer);
                });

                socket.on('help-text', (payload) => {
                    if (!session || !studentSocket || !studentAccepted) return;
                    studentSocket.emit('help-text', { text: cleanText(payload && payload.text) });
                });

                socket.on('help-stop', () => {
                    if (teacherSocket === socket) endSession('teacher');
                });

                socket.on('disconnect', () => {
                    if (teacherSocket !== socket) return;
                    teacherSocket = null;
                    if (!session) return;
                    clearTimeout(teacherGraceTimer);
                    teacherGraceTimer = setTimeout(() => {
                        teacherGraceTimer = null;
                        if (!teacherSocket && session) endSession('teacher-left');
                    }, 5000);
                    if (teacherGraceTimer.unref) teacherGraceTimer.unref();
                });
                return;
            }

            // Student socket.
            if (studentSocket && studentSocket !== socket) {
                socket.emit('help-error', { code: 'busy' });
                socket.disconnect(true);
                return;
            }
            studentSocket = socket;
            studentAccepted = false;
            socket.emit('help-ready', { code: session.code, expiresAt: session.expiresAt });
            if (teacherSocket) teacherSocket.emit('help-student-ready');

            socket.on('help-accept', () => {
                if (studentSocket !== socket || !session) return;
                studentAccepted = true;
                socket.emit('help-accepted', { expiresAt: session.expiresAt });
                if (teacherSocket) teacherSocket.emit('help-student-joined');
            });

            socket.on('help-reject', () => {
                if (studentSocket !== socket) return;
                studentAccepted = false;
                studentSocket = null;
                socket.emit('help-rejected');
                if (teacherSocket) teacherSocket.emit('help-student-left', { reason: 'rejected' });
                try { socket.disconnect(true); } catch (_e) { /* ignore */ }
            });

            socket.on('help-frame', (dataUrl) => {
                if (studentSocket !== socket || !studentAccepted || !session) return;
                if (typeof dataUrl !== 'string' || dataUrl.length > MAX_FRAME_BYTES) return;
                if (!/^data:image\/jpeg;base64,/.test(dataUrl)) return;
                if (teacherSocket) teacherSocket.volatile.emit('help-frame', dataUrl);
            });

            socket.on('help-stop', () => {
                if (studentSocket === socket) endSession('student');
            });

            socket.on('disconnect', () => {
                if (studentSocket !== socket) return;
                studentSocket = null;
                studentAccepted = false;
                if (teacherSocket) teacherSocket.emit('help-student-left', { reason: 'left' });
            });
        });

        return new Promise((resolve, reject) => {
            const onError = (error) => {
                httpServer.removeListener('listening', onListening);
                try { if (io) io.close(); } catch (_e) { /* ignore */ }
                io = null;
                httpServer = null;
                reject(error);
            };
            const onListening = () => {
                httpServer.removeListener('error', onError);
                listening = true;
                boundPort = httpServer.address().port;
                resolve({ port: boundPort, localUrl: 'http://127.0.0.1:' + boundPort });
            };
            httpServer.once('error', onError);
            httpServer.once('listening', onListening);
            httpServer.listen(requestedPort, '127.0.0.1');
        });
    }

    function close() {
        endSession('closed');
        listening = false;
        return new Promise((resolve) => {
            const server = httpServer;
            const serverIo = io;
            httpServer = null;
            io = null;
            try { if (serverIo) serverIo.close(); } catch (_e) { /* ignore */ }
            try {
                if (server && server.listening) {
                    server.close(() => resolve());
                } else {
                    resolve();
                }
            } catch (_e) {
                resolve();
            }
        });
    }

    return {
        listen,
        close,
        startSession,
        setPublicUrl,
        endSession,
        getInfo
    };
}

module.exports = {
    createHelpServer,
    DEFAULT_HELP_PORT,
    SESSION_TTL_MS
};
