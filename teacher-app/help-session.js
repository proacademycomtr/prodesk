/*
 * ProDesk Teacher — Help Session panel.
 *
 * The teacher starts a help session (tunnel + local help server on the teacher PC),
 * shares the link or the 6-digit code, watches the student's screen, clicks the
 * screen to send a yellow pointer, and can send one short line of text.
 * No mouse or keyboard control is sent.
 */
(function () {
    'use strict';

    const { ipcRenderer } = require('electron');
    const io = require('socket.io-client');

    let session = null;
    let helpSocket = null;
    let studentState = 'none'; // none | waiting | connected
    let started = false;
    let busy = false;
    let countdownTimer = null;
    let markTimer = null;

    function t(text) {
        return window.PRODESK_t ? window.PRODESK_t(text) : text;
    }

    function byId(id) {
        return document.getElementById(id);
    }

    function showError(message) {
        const box = byId('helpError');
        if (!box) return;
        if (!message) {
            box.style.display = 'none';
            box.textContent = '';
            return;
        }
        box.textContent = message;
        box.style.display = 'block';
    }

    function setStartButtonLabel(label, icon) {
        const btn = byId('helpStartBtn');
        if (!btn) return;
        btn.innerHTML = '<i class="fa-solid ' + icon + '"></i> ' + label;
    }

    function formatCode(code) {
        const value = String(code || '');
        return value.length === 6 ? value.slice(0, 3) + ' ' + value.slice(3) : value;
    }

    function endMessageFor(reason, fallback) {
        if (reason === 'expired') return t('The help session ended (30 minute limit).');
        if (reason === 'student') return t('The student ended the help session.');
        if (reason === 'teacher-left') return t('The teacher connection was lost.');
        if (reason === 'tunnel') return t('The tunnel closed. Start a new session.');
        if (reason === 'teacher' || reason === 'closed') return '';
        return fallback || '';
    }

    function renderIdle(message) {
        const panel = byId('helpSessionPanel');
        if (panel) panel.style.display = 'none';
        const link = byId('helpShareLink');
        if (link) link.value = '';
        const code = byId('helpCode');
        if (code) code.textContent = '------';
        setStartButtonLabel(t('Start Help Session'), 'fa-link');
        const startBtn = byId('helpStartBtn');
        if (startBtn) startBtn.disabled = false;
        const status = byId('helpStatus');
        if (status) status.textContent = message || t('Not active');
        const expiry = byId('helpExpiry');
        if (expiry) expiry.textContent = '';
        clearScreen();
        updateInputControls();
    }

    function renderSession() {
        if (!session) return;
        const panel = byId('helpSessionPanel');
        if (panel) panel.style.display = 'block';
        const startBtn = byId('helpStartBtn');
        if (startBtn) startBtn.disabled = true;
        const link = byId('helpShareLink');
        if (link) link.value = session.shareUrl || '';
        const code = byId('helpCode');
        if (code) code.textContent = formatCode(session.code);
        startCountdown();
        updateUi();
    }

    function updateUi() {
        const sessionActive = Boolean(session);
        const connected = sessionActive && studentState === 'connected';
        const status = byId('helpStatus');
        if (status) {
            if (!sessionActive) {
                status.textContent = t('Not active');
            } else if (studentState === 'connected') {
                status.textContent = t('Student connected. Click the screen to point.');
            } else if (studentState === 'waiting') {
                status.textContent = t('Student opened the link. Waiting for approval.');
            } else {
                status.textContent = t('Waiting for the student to open the link.');
            }
        }
        const empty = byId('helpScreenEmpty');
        if (empty && !connected && !(byId('helpScreenImg') && byId('helpScreenImg').src)) {
            empty.style.display = 'block';
        }
        updateInputControls();
    }

    function updateInputControls() {
        const connected = Boolean(session) && studentState === 'connected';
        const input = byId('helpTextInput');
        const send = byId('helpSendTextBtn');
        if (input) {
            input.disabled = !connected;
            if (!connected) input.value = '';
        }
        if (send) send.disabled = !connected;
        const img = byId('helpScreenImg');
        if (img) img.style.cursor = connected ? 'crosshair' : 'default';
    }

    function startCountdown() {
        if (countdownTimer) clearInterval(countdownTimer);
        const tick = () => {
            const el = byId('helpExpiry');
            if (!el) return;
            if (!session) {
                el.textContent = '';
                clearInterval(countdownTimer);
                countdownTimer = null;
                return;
            }
            const remaining = Math.max(0, Math.round(((session.expiresAt || 0) - Date.now()) / 1000));
            const minutes = Math.floor(remaining / 60);
            const seconds = remaining % 60;
            el.textContent = t('Time left') + ': ' + minutes + ':' + String(seconds).padStart(2, '0');
        };
        tick();
        countdownTimer = setInterval(tick, 1000);
    }

    function clearScreen() {
        const img = byId('helpScreenImg');
        if (img) {
            img.removeAttribute('src');
            img.style.display = 'none';
        }
        const wrap = byId('helpScreenWrap');
        if (wrap) wrap.style.display = 'none';
        const empty = byId('helpScreenEmpty');
        if (empty) empty.style.display = 'block';
        const mark = byId('helpTeacherMark');
        if (mark) mark.style.display = 'none';
    }

    function disconnectTeacherSocket() {
        const sock = helpSocket;
        helpSocket = null;
        if (sock) {
            try { sock.removeAllListeners(); sock.disconnect(); } catch (_e) { /* ignore */ }
        }
    }

    function applyStudentState(state) {
        if (!state) return;
        if (state.studentConnected) {
            studentState = 'connected';
        } else if (state.studentWaiting) {
            studentState = 'waiting';
        } else {
            studentState = 'none';
        }
        if (studentState !== 'connected') clearScreen();
        updateUi();
    }

    function connectTeacherSocket() {
        disconnectTeacherSocket();
        if (!session || !session.localUrl) return;
        const token = session.token;
        ipcRenderer.invoke('get-teacher-token').then((value) => {
            if (!session || session.token !== token) return;
            const sock = io(session.localUrl + '/help', {
                auth: { role: 'teacher', token, teacherToken: value || '' },
                transports: ['websocket', 'polling'],
                reconnection: true,
                reconnectionDelay: 800,
                reconnectionDelayMax: 4000
            });
            helpSocket = sock;
            sock.on('connect', () => {
                if (helpSocket !== sock) return;
                showError('');
            });
            sock.on('connect_error', (error) => {
                if (helpSocket !== sock) return;
                const msg = String((error && error.message) || '');
                if (msg === 'invalid-teacher') {
                    showError(t('Teacher token mismatch.'));
                } else if (msg !== 'no-session') {
                    showError(t('Could not connect to the help server.'));
                }
            });
            sock.on('help-state', (state) => {
                if (helpSocket !== sock) return;
                applyStudentState(state);
            });
            sock.on('help-student-ready', () => {
                if (helpSocket !== sock) return;
                studentState = 'waiting';
                updateUi();
            });
            sock.on('help-student-joined', () => {
                if (helpSocket !== sock) return;
                studentState = 'connected';
                updateUi();
            });
            sock.on('help-student-left', () => {
                if (helpSocket !== sock) return;
                studentState = 'waiting';
                clearScreen();
                updateUi();
            });
            sock.on('help-frame', (dataUrl) => {
                if (helpSocket !== sock || typeof dataUrl !== 'string') return;
                const img = byId('helpScreenImg');
                const wrap = byId('helpScreenWrap');
                const empty = byId('helpScreenEmpty');
                if (img) {
                    img.src = dataUrl;
                    img.style.display = 'block';
                }
                if (wrap) wrap.style.display = 'block';
                if (empty) empty.style.display = 'none';
            });
            sock.on('disconnect', () => {
                if (helpSocket !== sock || !session) return;
                const status = byId('helpStatus');
                if (status) status.textContent = t('Reconnecting to the help server...');
            });
            sock.on('help-session-ended', (payload) => {
                if (helpSocket !== sock) return;
                cleanup(endMessageFor(payload && payload.reason));
            });
        }).catch(() => { /* ignore */ });
    }

    function cleanup(message) {
        disconnectTeacherSocket();
        clearScreen();
        if (countdownTimer) {
            clearInterval(countdownTimer);
            countdownTimer = null;
        }
        session = null;
        studentState = 'none';
        renderIdle(message || '');
    }

    async function startSession() {
        if (busy || session) return;
        busy = true;
        showError('');
        setStartButtonLabel(t('Starting tunnel...'), 'fa-spinner fa-spin');
        const startBtn = byId('helpStartBtn');
        if (startBtn) startBtn.disabled = true;
        let res = null;
        try {
            res = await ipcRenderer.invoke('help-session-start');
        } catch (error) {
            res = { ok: false, error: (error && error.message) || String(error) };
        }
        busy = false;
        if (!res || !res.ok || !res.session) {
            renderIdle();
            showError((res && res.error) || t('Could not start the help session.'));
            return;
        }
        session = res.session;
        showError('');
        renderSession();
        connectTeacherSocket();
    }

    async function endSession() {
        if (!session) return;
        try {
            await ipcRenderer.invoke('help-session-stop');
        } catch (_e) { /* ignore */ }
        cleanup('');
    }

    function copyText(text, button) {
        if (!text) return;
        const done = () => {
            if (!button) return;
            const original = button.innerHTML;
            button.innerHTML = '<i class="fa-solid fa-check"></i> ' + t('Copied');
            setTimeout(() => { button.innerHTML = original; }, 1500);
        };
        const fallback = () => {
            try {
                const area = document.createElement('textarea');
                area.value = text;
                document.body.appendChild(area);
                area.select();
                document.execCommand('copy');
                document.body.removeChild(area);
                done();
            } catch (_e) { /* ignore */ }
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done).catch(fallback);
        } else {
            fallback();
        }
    }

    function onScreenClick(event) {
        if (!session || !helpSocket || studentState !== 'connected') return;
        const img = byId('helpScreenImg');
        if (!img) return;
        const rect = img.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
        const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
        helpSocket.emit('help-pointer', { x, y });
        const mark = byId('helpTeacherMark');
        if (mark) {
            mark.style.left = (x * 100) + '%';
            mark.style.top = (y * 100) + '%';
            mark.style.display = 'block';
            if (markTimer) clearTimeout(markTimer);
            markTimer = setTimeout(() => {
                markTimer = null;
                mark.style.display = 'none';
            }, 1800);
        }
    }

    function sendText() {
        if (!session || !helpSocket || studentState !== 'connected') return;
        const input = byId('helpTextInput');
        if (!input) return;
        const text = input.value.trim();
        if (!text) return;
        helpSocket.emit('help-text', { text });
        input.value = '';
        input.focus();
    }

    async function refreshExisting() {
        let info = null;
        try {
            info = await ipcRenderer.invoke('help-session-info');
        } catch (_e) { /* ignore */ }
        if (info && info.active) {
            session = info;
            showError('');
            renderSession();
            connectTeacherSocket();
        } else if (!session) {
            renderIdle();
        }
    }

    function init() {
        if (started) {
            refreshExisting();
            return;
        }
        started = true;

        const startBtn = byId('helpStartBtn');
        if (startBtn) startBtn.addEventListener('click', startSession);

        const endBtn = byId('helpEndBtn');
        if (endBtn) endBtn.addEventListener('click', endSession);

        const copyBtn = byId('helpCopyBtn');
        if (copyBtn) {
            copyBtn.addEventListener('click', () => {
                if (session && session.shareUrl) copyText(session.shareUrl, copyBtn);
            });
        }

        const copyCodeBtn = byId('helpCopyCodeBtn');
        if (copyCodeBtn) {
            copyCodeBtn.addEventListener('click', () => {
                if (session && session.code) copyText(session.code, copyCodeBtn);
            });
        }

        const sendBtn = byId('helpSendTextBtn');
        if (sendBtn) sendBtn.addEventListener('click', sendText);

        const textInput = byId('helpTextInput');
        if (textInput) {
            textInput.addEventListener('keydown', (event) => {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    sendText();
                }
            });
        }

        const img = byId('helpScreenImg');
        if (img) img.addEventListener('click', onScreenClick);

        ipcRenderer.on('help-session-ended', (_event, payload) => {
            const message = endMessageFor(payload && payload.reason, payload && payload.error);
            cleanup(message);
            if (payload && payload.error) showError(payload.error);
        });

        renderIdle();
        refreshExisting();
    }

    window.ldInitHelpSession = init;
})();
