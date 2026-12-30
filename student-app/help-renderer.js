/*
 * ProDesk Student — Help Session window.
 *
 * The student approves the request, then the app sends low-rate screen frames
 * to the teacher. The teacher can only send a yellow pointer and one short line
 * of text. No mouse or keyboard input is accepted from the teacher.
 */
(function () {
    'use strict';

    const { ipcRenderer } = require('electron');
    const io = require('socket.io-client');

    const params = new URLSearchParams(window.location.search);
    const serverUrl = params.get('server') || '';
    const token = params.get('token') || '';

    const FRAME_INTERVAL_MS = 140;
    const CAPTURE_WIDTH = 1280;
    const CAPTURE_QUALITY = 58;

    let socket = null;
    let accepted = false;
    let ended = false;
    let captureTimer = null;
    let capturing = false;
    let captureSize = { width: CAPTURE_WIDTH, height: Math.round(CAPTURE_WIDTH * 9 / 16) };

    function byId(id) {
        return document.getElementById(id);
    }

    function showState(name) {
        ['connecting', 'approve', 'share', 'ended'].forEach((key) => {
            const el = byId('state-' + key);
            if (el) el.hidden = key !== name;
        });
    }

    function showEnded(title, text) {
        ended = true;
        stopCapture();
        hideOverlay();
        showState('ended');
        const titleEl = byId('endedTitle');
        const textEl = byId('endedText');
        if (titleEl) titleEl.textContent = title || 'Oturum bitti';
        if (textEl) textEl.textContent = text || '';
    }

    function setTeacherText(text) {
        const el = byId('teacherText');
        if (!el) return;
        if (!text) {
            el.hidden = true;
            el.textContent = '';
            return;
        }
        el.textContent = text;
        el.hidden = false;
    }

    function hideOverlay() {
        try { ipcRenderer.send('help-overlay-hide'); } catch (_e) { /* ignore */ }
    }

    function stopCapture() {
        if (captureTimer) clearTimeout(captureTimer);
        captureTimer = null;
    }

    function startCapture() {
        stopCapture();
        const loop = async () => {
            if (!accepted || ended || !socket || !socket.connected) return;
            if (!capturing) {
                capturing = true;
                try {
                    const res = await ipcRenderer.invoke('capture-primary-screen-jpeg', {
                        width: captureSize.width,
                        height: captureSize.height,
                        quality: CAPTURE_QUALITY
                    });
                    if (res && res.ok && res.dataUrl && accepted && !ended && socket && socket.connected) {
                        socket.volatile.emit('help-frame', res.dataUrl);
                    }
                } catch (_e) { /* try again on the next tick */ }
                capturing = false;
            }
            if (accepted && !ended) {
                captureTimer = setTimeout(loop, FRAME_INTERVAL_MS);
            }
        };
        captureTimer = setTimeout(loop, 0);
    }

    function stopSharing(reason) {
        accepted = false;
        stopCapture();
        hideOverlay();
        const sock = socket;
        socket = null;
        if (sock) {
            try {
                if (sock.connected) sock.emit('help-stop');
                sock.removeAllListeners();
                sock.disconnect();
            } catch (_e) { /* ignore */ }
        }
        const titles = {
            student: 'Oturum durduruldu',
            expired: 'Oturum süresi doldu',
            teacher: 'Öğretmen oturumu bitirdi'
        };
        const texts = {
            student: 'Ekran paylaşımı durdu. Pencereyi kapatabilirsiniz.',
            expired: 'Oturum en fazla 30 dakika sürer. Yeni bir bağlantı isteyin.',
            teacher: 'Ekran paylaşımı durdu. Pencereyi kapatabilirsiniz.'
        };
        showEnded(titles[reason] || 'Oturum bitti', texts[reason] || 'Pencereyi kapatabilirsiniz.');
    }

    function handleRemoteEnd(reason) {
        accepted = false;
        stopCapture();
        hideOverlay();
        const titles = {
            expired: 'Oturum süresi doldu',
            teacher: 'Öğretmen oturumu bitirdi',
            closed: 'Oturum bitti',
            'teacher-left': 'Oturum bitti'
        };
        const texts = {
            expired: 'Oturum en fazla 30 dakika sürer. Yeni bir bağlantı isteyin.',
            teacher: 'Ekran paylaşımı durdu. Pencereyi kapatabilirsiniz.',
            closed: 'Ekran paylaşımı durdu. Pencereyi kapatabilirsiniz.',
            'teacher-left': 'Öğretmen bağlantısı kesildi. Pencereyi kapatabilirsiniz.'
        };
        showEnded(titles[reason] || 'Oturum bitti', texts[reason] || 'Pencereyi kapatabilirsiniz.');
    }

    async function prepareCaptureSize() {
        try {
            const size = await ipcRenderer.invoke('get-screen-size');
            if (size && size.width && size.height) {
                captureSize = {
                    width: CAPTURE_WIDTH,
                    height: Math.max(120, Math.round(CAPTURE_WIDTH * size.height / size.width))
                };
            }
        } catch (_e) { /* use default 16:9 */ }
    }

    function connect() {
        if (!serverUrl || !token) {
            showEnded('Bağlantı geçersiz', 'Bu bağlantı eksik veya bozuk. Öğretmeninizden yeni bir bağlantı isteyin.');
            return;
        }
        showState('connecting');
        prepareCaptureSize().then(() => {
            if (ended) return;
            socket = io(serverUrl + '/help', {
                auth: { role: 'student', token },
                transports: ['websocket', 'polling'],
                reconnection: false,
                timeout: 15000
            });

            socket.on('connect', () => {
                if (ended) return;
                showState('approve');
            });

            socket.on('connect_error', (error) => {
                if (ended) return;
                const msg = String((error && error.message) || '');
                if (msg === 'invalid-token' || msg === 'no-session' || msg === 'invalid-role') {
                    showEnded('Bağlantı geçersiz', 'Bu bağlantı geçersiz veya süresi dolmuş. Öğretmeninizden yeni bir bağlantı isteyin.');
                } else {
                    showEnded('Bağlanılamadı', 'Sunucuya bağlanılamadı. İnternet bağlantınızı kontrol edip tekrar deneyin.');
                }
            });

            socket.on('help-error', (payload) => {
                if (ended) return;
                if (payload && payload.code === 'busy') {
                    showEnded('Oturum dolu', 'Bu yardım oturumuna başka bir öğrenci zaten bağlı.');
                }
            });

            socket.on('help-accepted', () => {
                if (ended) return;
                accepted = true;
                setTeacherText('');
                showState('share');
                try { ipcRenderer.send('help-overlay-show', true); } catch (_e) { /* ignore */ }
                startCapture();
            });

            socket.on('help-rejected', () => {
                if (ended) return;
                showEnded('İstek reddedildi', 'Ekranınız paylaşılmadı. Pencereyi kapatabilirsiniz.');
                const sock = socket;
                socket = null;
                if (sock) {
                    try { sock.removeAllListeners(); sock.disconnect(); } catch (_e) { /* ignore */ }
                }
            });

            socket.on('help-pointer', (payload) => {
                if (!accepted || ended) return;
                if (!payload || typeof payload.x !== 'number' || typeof payload.y !== 'number') return;
                try { ipcRenderer.send('help-overlay-pointer', { x: payload.x, y: payload.y }); } catch (_e) { /* ignore */ }
            });

            socket.on('help-text', (payload) => {
                if (ended) return;
                setTeacherText(String((payload && payload.text) || ''));
            });

            socket.on('help-session-ended', (payload) => {
                if (ended) return;
                handleRemoteEnd((payload && payload.reason) || 'ended');
            });

            socket.on('disconnect', () => {
                if (ended) return;
                showEnded('Bağlantı kesildi', 'Yardım oturumu sona erdi. Pencereyi kapatabilirsiniz.');
            });
        });
    }

    const acceptBtn = byId('acceptBtn');
    if (acceptBtn) {
        acceptBtn.addEventListener('click', () => {
            if (!socket || ended) return;
            acceptBtn.disabled = true;
            socket.emit('help-accept');
        });
    }

    const rejectBtn = byId('rejectBtn');
    if (rejectBtn) {
        rejectBtn.addEventListener('click', () => {
            const sock = socket;
            socket = null;
            if (sock) {
                try {
                    if (sock.connected) sock.emit('help-reject');
                    sock.removeAllListeners();
                    sock.disconnect();
                } catch (_e) { /* ignore */ }
            }
            showEnded('İstek reddedildi', 'Ekranınız paylaşılmadı. Pencereyi kapatabilirsiniz.');
        });
    }

    const stopBtn = byId('stopBtn');
    if (stopBtn) {
        stopBtn.addEventListener('click', () => {
            stopSharing('student');
        });
    }

    const closeBtn = byId('closeBtn');
    if (closeBtn) {
        closeBtn.addEventListener('click', () => {
            window.close();
        });
    }

    window.addEventListener('beforeunload', () => {
        accepted = false;
        stopCapture();
        hideOverlay();
        const sock = socket;
        socket = null;
        if (sock) {
            try {
                if (sock.connected) sock.emit('help-stop');
                sock.disconnect();
            } catch (_e) { /* ignore */ }
        }
    });

    connect();
})();
