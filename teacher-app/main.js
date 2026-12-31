const { app, BrowserWindow, ipcMain, dialog, screen, desktopCapturer, shell, Notification } = require('electron');
const path = require('path');
const http = require('http');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const url = require('url');
const { spawn, execFile } = require('child_process');
const net = require('net');

// Load .env (kept out of git) — lets you set a fixed secret PRODESK_TEACHER_TOKEN
// instead of the auto-generated per-PC one. Checked next to this file (dev source /
// bundled asar) AND next to the installed .exe (so an admin can drop a .env beside a
// packaged install without rebuilding).
try {
    const dotenv = require('dotenv');
    const envCandidates = [
        path.join(__dirname, '.env'),
        path.join(path.dirname(process.execPath), '.env')
    ];
    for (const envPath of envCandidates) {
        if (fs.existsSync(envPath)) { dotenv.config({ path: envPath }); break; }
    }
} catch (_e) { /* dotenv optional — falls back to the auto-generated token */ }

let mainWindow;

// Whether an exam is currently in progress (set by the renderer via 'set-exam-running').
// Used to warn the teacher before closing the app mid-exam.
let examInProgress = false;
// Set true once the teacher confirms "Close anyway", so the second close() passes through.
let allowWindowClose = false;

// Renderer tells us when an exam starts / ends so we can guard the window close.
ipcMain.on('set-exam-running', (_event, running) => {
    examInProgress = Boolean(running);
});

// ===== Embedded ProDesk server =====
// When the teacher app launches we spin up the Node server (Express +
// Socket.IO + SQLite) inside the main process so the teacher PC can act as
// the server. Students and the teacher UI all connect to this PC's IP.
let embeddedServerStartedAt = 0;
let teacherToken = '';
// Module of the embedded server (server/index.js) so the app can pass the
// "Teacher name" field to it at runtime.
let embeddedServerModule = null;
let teacherNameFromUi = '';
// Which server slot this copy uses. Slot 0 is the normal single-teacher PC:
// TCP 3001, UDP 3009, data dir `prodesk-server-data`. When 3001 is already
// taken (a second ProDesk Teacher copy on the same PC), the app moves to the
// next slot: TCP 3002, UDP 3010, data dir `prodesk-server-data-2`. Each slot
// has its own identity (instance.json) and its own name, so students see two
// separate teachers.
const embeddedServerSlot = { index: 0, port: 3001, discoveryPort: 3009 };
const EMBEDDED_SERVER_MAX_SLOTS = 3;
const DISCOVERY_PORT_BASE = 3009;

function isTcpPortFree(port) {
    return new Promise((resolve) => {
        const probe = net.createServer();
        let done = false;
        const finish = (free) => {
            if (done) return;
            done = true;
            try { probe.close(); } catch (_e) { /* ignore */ }
            resolve(free);
        };
        probe.once('error', () => finish(false));
        probe.once('listening', () => finish(true));
        try {
            probe.listen(port, '0.0.0.0');
        } catch (_e) {
            finish(false);
        }
    });
}

async function chooseEmbeddedServerSlot() {
    const basePort = Number(process.env.PORT) || 3001;
    const baseDiscovery = Number(process.env.PRODESK_DISCOVERY_PORT) || DISCOVERY_PORT_BASE;
    for (let i = 0; i < EMBEDDED_SERVER_MAX_SLOTS; i++) {
        const port = basePort + i;
        if (await isTcpPortFree(port)) {
            embeddedServerSlot.index = i;
            embeddedServerSlot.port = port;
            embeddedServerSlot.discoveryPort = baseDiscovery + i;
            return embeddedServerSlot;
        }
    }
    // All slots busy: keep the old behaviour (server code falls back to
    // client-only mode when the port is already in use).
    embeddedServerSlot.index = 0;
    embeddedServerSlot.port = basePort;
    embeddedServerSlot.discoveryPort = baseDiscovery;
    return embeddedServerSlot;
}

// Load (or first-time generate) the shared teacher auth token, persisted in the
// server data dir so it's stable across restarts.
function loadOrCreateTeacherToken(dataDir) {
    const tokenPath = path.join(dataDir, 'teacher-token.txt');
    try {
        if (fs.existsSync(tokenPath)) {
            const existing = fs.readFileSync(tokenPath, 'utf8').trim();
            if (existing) return existing;
        }
    } catch (_e) { /* regenerate below */ }
    const token = crypto.randomBytes(24).toString('hex');
    try { fs.writeFileSync(tokenPath, token, 'utf8'); } catch (_e) { /* ignore */ }
    return token;
}

// The renderer asks for the token so it can authenticate its own register-teacher.
ipcMain.handle('get-teacher-token', () => teacherToken);

function getEmbeddedServerEntry() {
    // Server lives inside the teacher app at `teacher-app/server/index.js`
    // (single source of truth for the ProDesk server). Resolve it relative to
    // the teacher app's source directory in both dev and packaged builds.
    const candidate = path.join(__dirname, 'server', 'index.js');
    if (fs.existsSync(candidate)) {
        return candidate;
    }
    return null;
}

// Base Electron settings folder (captured before a second copy changes it).
let baseUserDataDir = '';
try {
    baseUserDataDir = app.getPath('userData');
} catch (_e) {
    baseUserDataDir = path.join(os.tmpdir(), 'prodesk');
}

// The second Teacher copy on the same PC must not share settings (teacher name,
// saved address, theme, course-file list) with the first copy. Slot 0 keeps
// the normal settings folder; slot 1 uses `<userData>-2`, slot 2 `<userData>-3`.
function applySlotSettingsDir() {
    if (embeddedServerSlot.index <= 0) return;
    const isolatedDir = `${baseUserDataDir}-${embeddedServerSlot.index + 1}`;
    try {
        fs.mkdirSync(isolatedDir, { recursive: true });
    } catch (_e) { /* ignore */ }
    try {
        app.setPath('userData', isolatedDir);
        app.setPath('sessionData', isolatedDir);
    } catch (_e) { /* ignore */ }
}

// Slot selection must run before the first window so the isolated settings
// folder is active before the renderer reads localStorage.
const slotReady = chooseEmbeddedServerSlot()
    .then(() => { applySlotSettingsDir(); })
    .catch(() => { /* keep slot 0 */ });

function getEmbeddedServerDataDir() {
    try {
        // Server data (instance id, token, database) always stays under the
        // base folder, so a second copy keeps its old student pairing.
        return path.join(baseUserDataDir, 'prodesk-server-data');
    } catch (_e) {
        return path.join(os.tmpdir(), 'prodesk-server-data');
    }
}

function startEmbeddedServer() {
    if (embeddedServerStartedAt) {
        return;
    }
    const entry = getEmbeddedServerEntry();
    if (!entry) {
        console.warn('[EMBEDDED SERVER] No server source found; running in client-only mode.');
        return;
    }

    const slot = embeddedServerSlot.index;
    const baseDataDir = getEmbeddedServerDataDir();
    // Each slot gets its own data folder, so it also gets its own instance id.
    const dataDir = slot === 0 ? baseDataDir : `${baseDataDir}-${slot + 1}`;
    try {
        fs.mkdirSync(dataDir, { recursive: true });
    } catch (_e) { /* ignore */ }

    process.env.PRODESK_DATA_DIR = dataDir;
    process.env.PORT = String(embeddedServerSlot.port);
    process.env.PRODESK_DISCOVERY_PORT = String(embeddedServerSlot.discoveryPort);
    if (slot > 0 && !String(process.env.PRODESK_TEACHER_NAME || '').trim()) {
        // A second copy on the same PC shows a different name in the student picker.
        process.env.PRODESK_TEACHER_NAME = `${os.hostname()} (${slot + 1})`;
    }

    // Shared teacher token: only this Teacher app (and whoever it shares the token
    // with) can register as a teacher and control students. Prefer a value from .env
    // (PRODESK_TEACHER_TOKEN); otherwise auto-generate + persist a per-PC one.
    teacherToken = String(process.env.PRODESK_TEACHER_TOKEN || '').trim() || loadOrCreateTeacherToken(dataDir);
    process.env.PRODESK_TEACHER_TOKEN = teacherToken;

    try {
        embeddedServerModule = require(entry);
        if (embeddedServerModule && typeof embeddedServerModule.setTeacherName === 'function') {
            embeddedServerModule.setTeacherName(teacherNameFromUi);
        }
        embeddedServerStartedAt = Date.now();
        console.log('[EMBEDDED SERVER] Started, data dir:', dataDir);
    } catch (error) {
        console.error('[EMBEDDED SERVER] Failed to start:', error);
        try {
            dialog.showErrorBox(
                'ProDesk server failed to start',
                `${(error && error.message) || error}\n\n` +
                'Teacher app will still run, but students will not be able to connect ' +
                'until the server starts. Check console / firewall and try again.'
            );
        } catch (_e) { /* ignore */ }
    }
}

function getLanIPv4Addresses() {
    const results = [];
    try {
        const ifaces = os.networkInterfaces();
        for (const name of Object.keys(ifaces)) {
            for (const info of ifaces[name] || []) {
                if (info.family === 'IPv4' && !info.internal) {
                    results.push({ name, address: info.address });
                }
            }
        }
    } catch (_e) { /* ignore */ }
    return results;
}

ipcMain.handle('embedded-server-info', () => {
    return {
        running: Boolean(embeddedServerStartedAt),
        startedAt: embeddedServerStartedAt,
        port: embeddedServerSlot.port,
        discoveryPort: embeddedServerSlot.discoveryPort,
        slot: embeddedServerSlot.index,
        dataDir: process.env.PRODESK_DATA_DIR || null,
        addresses: getLanIPv4Addresses()
    };
});

// ===== Windows Firewall check =====
// Old installs (before the NSIS firewall rules existed) have no rule for
// UDP 3009, so LAN auto-discovery fails silently. On startup we check the
// rules for the active ports and try to add them. Adding needs admin rights.
// When it fails, the renderer shows a warning banner with the command to run.
function runNetsh(args) {
    return new Promise((resolve) => {
        try {
            execFile('netsh', args, { windowsHide: true, timeout: 15000 }, (error, stdout, stderr) => {
                resolve({
                    ok: !error,
                    stdout: String(stdout || ''),
                    stderr: String(stderr || ''),
                    error: error ? (error.message || String(error)) : ''
                });
            });
        } catch (error) {
            resolve({ ok: false, stdout: '', stderr: '', error: error.message || String(error) });
        }
    });
}

function getFirewallRulesForSlot() {
    const suffix = embeddedServerSlot.index > 0 ? ` ${embeddedServerSlot.index + 1}` : '';
    return [
        { name: `ProDesk Teacher Server${suffix}`, proto: 'TCP', port: embeddedServerSlot.port },
        { name: `ProDesk Teacher Discovery${suffix}`, proto: 'UDP', port: embeddedServerSlot.discoveryPort }
    ];
}

function firewallCommandFor(rule) {
    return `netsh advfirewall firewall add rule name="${rule.name}" dir=in action=allow protocol=${rule.proto} localport=${rule.port} profile=private,domain`;
}

async function ensureFirewallRules() {
    if (process.platform !== 'win32') {
        return { ok: true, skipped: true, rules: [] };
    }
    const result = { ok: true, skipped: false, rules: [] };
    for (const rule of getFirewallRulesForSlot()) {
        const exists = await runNetsh(['advfirewall', 'firewall', 'show', 'rule', `name=${rule.name}`]);
        if (exists.ok) {
            result.rules.push({ ...rule, status: 'present' });
            continue;
        }
        const added = await runNetsh([
            'advfirewall', 'firewall', 'add', 'rule',
            `name=${rule.name}`, 'dir=in', 'action=allow',
            `protocol=${rule.proto}`, `localport=${rule.port}`, 'profile=private,domain'
        ]);
        if (added.ok) {
            result.rules.push({ ...rule, status: 'added' });
        } else {
            result.ok = false;
            result.rules.push({ ...rule, status: 'failed', command: firewallCommandFor(rule) });
        }
    }
    return result;
}

// Restart the app as administrator (Windows only) so it can add the firewall
// rules itself. The old process quits first; PowerShell waits a moment, then
// asks for administrator rights and starts the new copy.
// The "Teacher name" field is sent from the renderer. The embedded server puts
// this name in its discovery reply and /api/teacher-info, so students see the
// teacher name instead of the PC name.
ipcMain.handle('set-teacher-name', (_event, name) => {
    teacherNameFromUi = String(name == null ? '' : name).trim();
    try {
        if (embeddedServerModule && typeof embeddedServerModule.setTeacherName === 'function') {
            return { ok: true, name: embeddedServerModule.setTeacherName(teacherNameFromUi) };
        }
    } catch (_error) { /* ignore */ }
    return { ok: false };
});

ipcMain.handle('restart-as-admin', () => {
    if (process.platform !== 'win32') {
        return { ok: false, error: 'Windows only' };
    }
    try {
        const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
        const args = app.isPackaged ? [] : [app.getAppPath()];
        const argList = args.length ? ` -ArgumentList ${args.map(quote).join(',')}` : '';
        const verb = 'Run' + 'As';
        const script = `Start-Sleep -Milliseconds 1200; Start-Process -FilePath ${quote(process.execPath)}${argList} -Verb ${verb}`;
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
            detached: true, stdio: 'ignore', windowsHide: true
        });
        child.on('error', () => { /* ignore: the banner stays and the user can retry */ });
        child.unref();
        setTimeout(() => app.quit(), 300);
        return { ok: true };
    } catch (error) {
        return { ok: false, error: error.message || String(error) };
    }
});

ipcMain.handle('firewall-status', async () => {
    try {
        return await ensureFirewallRules();
    } catch (error) {
        return {
            ok: false,
            skipped: false,
            rules: getFirewallRulesForSlot().map((rule) => ({
                ...rule, status: 'failed', command: firewallCommandFor(rule)
            })),
            error: error.message || String(error)
        };
    }
});

// ===== Direct file-sharing HTTP server =====
// Hosts large files on the teacher PC so students download them directly
// over LAN (no relay through the central server). This avoids the multer
// upload bottleneck and lets us saturate gigabit links for 2-3 GB files.
const sharedFiles = new Map(); // fileId -> { path, name, size, mimeType }
let fileServer = null;
let fileServerPort = 0;
let fileServerStartingPromise = null;

function startFileServer() {
    if (fileServer && fileServerPort) {
        return Promise.resolve(fileServerPort);
    }
    if (fileServerStartingPromise) {
        return fileServerStartingPromise;
    }

    fileServerStartingPromise = new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
            // Permissive CORS so the student renderer can hit this from anywhere on the LAN.
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');

            if (req.method === 'OPTIONS') {
                res.statusCode = 204;
                res.end();
                return;
            }

            const parsed = url.parse(req.url || '');
            const match = (parsed.pathname || '').match(/^\/files\/([a-zA-Z0-9_-]+)$/);
            if (!match) {
                res.statusCode = 404;
                res.end('Not Found');
                return;
            }

            const file = sharedFiles.get(match[1]);
            if (!file) {
                res.statusCode = 404;
                res.end('Not Found');
                return;
            }

            let stat;
            try {
                stat = fs.statSync(file.path);
            } catch (_error) {
                res.statusCode = 410;
                res.end('Gone');
                return;
            }

            const fileSize = stat.size;
            const range = req.headers.range;
            const safeName = encodeURIComponent(file.name || 'download');
            const contentType = file.mimeType || 'application/octet-stream';

            if (range) {
                const parts = range.replace(/bytes=/, '').split('-');
                const start = parseInt(parts[0], 10) || 0;
                const end = parts[1] ? Math.min(parseInt(parts[1], 10), fileSize - 1) : fileSize - 1;

                if (start >= fileSize || start > end) {
                    res.statusCode = 416;
                    res.setHeader('Content-Range', `bytes */${fileSize}`);
                    res.end();
                    return;
                }

                const chunkSize = (end - start) + 1;
                res.writeHead(206, {
                    'Content-Range': `bytes ${start}-${end}/${fileSize}`,
                    'Accept-Ranges': 'bytes',
                    'Content-Length': chunkSize,
                    'Content-Type': contentType,
                    'Content-Disposition': `attachment; filename*=UTF-8''${safeName}`
                });

                if (req.method === 'HEAD') {
                    res.end();
                    return;
                }

                const stream = fs.createReadStream(file.path, { start, end });
                stream.on('error', () => { try { res.end(); } catch (_e) { } });
                stream.pipe(res);
                return;
            }

            res.writeHead(200, {
                'Content-Length': fileSize,
                'Content-Type': contentType,
                'Accept-Ranges': 'bytes',
                'Content-Disposition': `attachment; filename*=UTF-8''${safeName}`
            });

            if (req.method === 'HEAD') {
                res.end();
                return;
            }

            const stream = fs.createReadStream(file.path);
            stream.on('error', () => { try { res.end(); } catch (_e) { } });
            stream.pipe(res);
        });

        server.on('error', (err) => {
            console.error('[FILE SERVER] Failed to start:', err.message);
            fileServerStartingPromise = null;
            reject(err);
        });

        // Listen on 0 → OS picks a free ephemeral port
        server.listen(0, '0.0.0.0', () => {
            fileServer = server;
            fileServerPort = server.address().port;
            console.log(`[FILE SERVER] Listening on port ${fileServerPort}`);
            resolve(fileServerPort);
        });
    });

    return fileServerStartingPromise;
}

ipcMain.handle('register-shared-file', async (_event, payload) => {
    try {
        if (!payload || !payload.path) {
            return { success: false, error: 'No file path provided' };
        }

        const stat = await fs.promises.stat(payload.path);
        if (!stat.isFile()) {
            return { success: false, error: 'Not a regular file' };
        }

        await startFileServer();

        const id = crypto.randomBytes(8).toString('hex');
        sharedFiles.set(id, {
            id,
            path: payload.path,
            name: payload.name || path.basename(payload.path),
            size: stat.size,
            mimeType: payload.mimeType || 'application/octet-stream'
        });

        return {
            success: true,
            id,
            port: fileServerPort,
            size: stat.size,
            name: payload.name || path.basename(payload.path)
        };
    } catch (error) {
        return {
            success: false,
            error: (error && error.message) ? error.message : String(error)
        };
    }
});

ipcMain.handle('unregister-shared-file', (_event, fileId) => {
    if (fileId && sharedFiles.has(fileId)) {
        sharedFiles.delete(fileId);
        return { success: true };
    }
    return { success: false };
});


// ===== Help Session (tunnel + separate help server on port 3002) =====
// The help session is separate from the LAN server (port 3001). Only the small
// help server is exposed through a cloudflared quick tunnel while a session is active.
const HELP_TUNNEL_TIMEOUT_MS = 25000;
const HELP_PORT_START = 3002;
const HELP_PORT_TRIES = 10;

let helpServer = null;
let helpTunnel = null;
let helpInfo = null; // { active, token, code, expiresAt, localUrl, publicUrl, shareUrl }

function makeHelpError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function getHelpServerModulePath() {
    const candidate = path.join(__dirname, 'server', 'help-server.js');
    return fs.existsSync(candidate) ? candidate : null;
}

function findCloudflaredBinary() {
    const binName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    const candidates = [];
    const envPath = String(process.env.PRODESK_CLOUDFLARED_PATH || '').trim();
    if (envPath) candidates.push(envPath);
    candidates.push(path.join(__dirname, 'vendor', 'cloudflared', binName));
    if (__dirname.includes('app.asar')) {
        candidates.push(path.join(__dirname.replace('app.asar', 'app.asar.unpacked'), 'vendor', 'cloudflared', binName));
    }
    if (process.resourcesPath) {
        candidates.push(path.join(process.resourcesPath, 'cloudflared', binName));
        candidates.push(path.join(process.resourcesPath, 'app.asar.unpacked', 'vendor', 'cloudflared', binName));
    }
    for (const candidate of candidates) {
        try {
            if (candidate && fs.existsSync(candidate)) return candidate;
        } catch (_e) { /* ignore */ }
    }
    // Last resort: cloudflared on PATH.
    return binName;
}

function stopHelpTunnel() {
    const child = helpTunnel;
    helpTunnel = null;
    if (child) {
        try { child.kill(); } catch (_e) { /* ignore */ }
    }
}

function startHelpTunnel(localUrl) {
    return new Promise((resolve, reject) => {
        const bin = findCloudflaredBinary();
        let child;
        try {
            child = spawn(bin, ['tunnel', '--no-autoupdate', '--url', localUrl], {
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe']
            });
        } catch (_error) {
            reject(makeHelpError('cloudflared-missing', 'cloudflared was not found. Install cloudflared or bundle it in the app.'));
            return;
        }
        let settled = false;
        let output = '';
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            if (helpTunnel !== child) {
                try { child.kill(); } catch (_e) { /* ignore */ }
            }
            reject(makeHelpError('tunnel-timeout', 'Tunnel did not open in time. Check your internet connection and try again.'));
        }, HELP_TUNNEL_TIMEOUT_MS);
        const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            fn(value);
        };
        const onData = (chunk) => {
            output += chunk.toString();
            if (output.length > 12000) output = output.slice(-12000);
            const match = output.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
            if (match && !settled) {
                helpTunnel = child;
                finish(resolve, match[0]);
            }
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
        child.on('error', (error) => {
            if (error && error.code === 'ENOENT') {
                finish(reject, makeHelpError('cloudflared-missing', 'cloudflared was not found. Install cloudflared or bundle it in the app.'));
            } else {
                finish(reject, makeHelpError('tunnel-error', (error && error.message) || 'The tunnel could not start.'));
            }
        });
        child.on('exit', () => {
            if (!settled) {
                finish(reject, makeHelpError('tunnel-exit', 'Tunnel closed before it was ready. Check your internet connection and try again.'));
                return;
            }
            if (helpTunnel === child) {
                helpTunnel = null;
                if (helpInfo) handleHelpEnded({ reason: 'tunnel' });
            }
        });
    });
}

function handleHelpEnded(info) {
    const reason = (info && info.reason) || 'ended';
    const hadSession = Boolean(helpInfo);
    helpInfo = null;
    stopHelpTunnel();
    const server = helpServer;
    helpServer = null;
    if (server) {
        try { server.close().catch(() => {}); } catch (_e) { /* ignore */ }
    }
    if (hadSession && mainWindow && !mainWindow.isDestroyed()) {
        try { mainWindow.webContents.send('help-session-ended', { reason }); } catch (_e) { /* ignore */ }
    }
}

async function startHelpSession() {
    if (helpInfo && helpInfo.active) {
        return { ok: true, session: helpInfo };
    }
    const modulePath = getHelpServerModulePath();
    if (!modulePath) {
        return { ok: false, error: 'Help server module was not found.' };
    }
    if (!teacherToken) {
        try { teacherToken = loadOrCreateTeacherToken(getEmbeddedServerDataDir()); } catch (_e) { /* ignore */ }
    }

    const { createHelpServer } = require(modulePath);
    let server = null;
    let lastError = null;
    for (let i = 0; i < HELP_PORT_TRIES; i++) {
        const candidate = createHelpServer({
            teacherToken,
            port: HELP_PORT_START + i,
            onSessionEnded: (endedInfo) => handleHelpEnded(endedInfo)
        });
        try {
            await candidate.listen();
            server = candidate;
            break;
        } catch (error) {
            lastError = error;
            try { await candidate.close(); } catch (_e) { /* ignore */ }
            if (!error || error.code !== 'EADDRINUSE') break;
        }
    }
    if (!server) {
        return { ok: false, error: 'Help server could not start: ' + ((lastError && lastError.message) || 'port error') };
    }

    helpServer = server;
    server.startSession();
    const localUrl = server.getInfo().localUrl;
    let publicUrl = '';
    try {
        publicUrl = await startHelpTunnel(localUrl);
    } catch (error) {
        if (helpServer === server) helpServer = null;
        helpInfo = null;
        try { await server.close(); } catch (_e) { /* ignore */ }
        return { ok: false, error: (error && error.message) || 'The tunnel could not start.' };
    }
    server.setPublicUrl(publicUrl);
    helpInfo = server.getInfo();
    return { ok: true, session: helpInfo };
}

async function stopHelpSession() {
    const server = helpServer;
    helpServer = null;
    helpInfo = null;
    stopHelpTunnel();
    if (server) {
        try { await server.close(); } catch (_e) { /* ignore */ }
    }
    return { ok: true };
}

ipcMain.handle('help-session-start', async () => {
    try {
        return await startHelpSession();
    } catch (error) {
        return { ok: false, error: (error && error.message) || String(error) };
    }
});

ipcMain.handle('help-session-stop', async () => {
    try {
        return await stopHelpSession();
    } catch (error) {
        return { ok: false, error: (error && error.message) || String(error) };
    }
});

ipcMain.handle('help-session-info', () => {
    return (helpInfo && helpInfo.active) ? helpInfo : { active: false };
});

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1400,
        height: 900,
        show: false,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
            enableRemoteModule: true,
            plugins: true
        },
        icon: path.join(__dirname, 'assets', 'icon.png')
    });

    mainWindow.loadFile('index.html');

    mainWindow.once('ready-to-show', () => {
        mainWindow.maximize();
        mainWindow.show();
    });

    if (process.argv.includes('--dev')) {
        mainWindow.webContents.openDevTools();
    }

    // Guard against accidentally closing the app while an exam is running. If the teacher
    // clicks X (or Alt+F4) mid-exam, ask before closing rather than silently ending the
    // exam. (If they close anyway, students still auto-restore to normal via the student
    // failsafe a few seconds later — no manual Reset needed.)
    mainWindow.on('close', (event) => {
        if (!examInProgress || allowWindowClose) {
            return; // no exam running, or already confirmed — let it close
        }
        event.preventDefault();
        const choice = dialog.showMessageBoxSync(mainWindow, {
            type: 'warning',
            buttons: ['Stay', 'Close anyway'],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
            title: 'Exam in progress',
            message: 'An exam is still running.',
            detail: 'If you close ProDesk now, the exam ends and student PCs return to normal. '
                + 'Do you want to close anyway, or stay and keep the exam running?'
        });
        if (choice === 1) {
            allowWindowClose = true;
            mainWindow.close();
        }
    });

    mainWindow.on('closed', () => {
        mainWindow = null;
    });
}

function ensureMacScreenPermission() {
    if (process.platform !== 'darwin') return;
    try {
        const { systemPreferences } = require('electron');
        if (systemPreferences.getMediaAccessStatus('screen') === 'granted') return;
        dialog.showMessageBox({
            type: 'warning',
            title: 'Screen Recording Permission',
            message: 'ProDesk needs Screen Recording permission on macOS.',
            detail: 'Open System Settings > Privacy & Security > Screen Recording and enable ProDesk, then restart the app.',
            buttons: ['Open System Settings', 'Later'],
            defaultId: 0,
            cancelId: 1
        }).then((result) => {
            if (result.response === 0) {
                shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
            }
        }).catch(() => {});
    } catch (_error) { /* ignore */ }
}

app.on('ready', async () => {
    // Required on Windows so chat toast notifications show the app name
    // (instead of "electron.app.Electron") and appear in the Action Center.
    if (process.platform === 'win32') {
        app.setAppUserModelId('com.prodesk.teacher');
    }
    ensureMacScreenPermission();
    await slotReady;
    startEmbeddedServer();
    createWindow();
});

// Native desktop toast (bottom-right of screen) for incoming chat messages.
// Works even when the window is minimized; clicking it focuses the app.
ipcMain.handle('show-chat-notification', (_event, payload) => {
    try {
        if (!Notification.isSupported()) {
            return { ok: false, reason: 'unsupported' };
        }
        const title = String((payload && payload.title) || 'New chat message').slice(0, 120);
        const body = String((payload && payload.body) || '').slice(0, 240);
        const notif = new Notification({ title, body, silent: false });
        notif.on('click', () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
                if (mainWindow.isMinimized()) mainWindow.restore();
                mainWindow.show();
                mainWindow.focus();
            }
        });
        notif.show();
        return { ok: true };
    } catch (error) {
        return { ok: false, error: error.message };
    }
});

app.on('before-quit', () => {
    stopHelpTunnel();
    const server = helpServer;
    helpServer = null;
    helpInfo = null;
    if (server) {
        try { server.close(); } catch (_e) { /* ignore */ }
    }
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

app.on('activate', () => {
    if (mainWindow === null) {
        createWindow();
    }
});

// Get screen size
ipcMain.handle('get-screen-size', () => {
    const primaryDisplay = screen.getPrimaryDisplay();
    return {
        width: primaryDisplay.size.width,
        height: primaryDisplay.size.height,
        scaleFactor: primaryDisplay.scaleFactor,
        displayId: String(primaryDisplay.id)
    };
});

// Capture teacher screen frame from the main process. Required because
// `desktopCapturer.getSources` is not available in the renderer process
// in Electron 17+. Returns a JPEG data URL or { success: false, error }.
ipcMain.handle('capture-teacher-screen-frame', async (_event, options = {}) => {
    try {
        const safeNumber = (value, fallback) => {
            const parsed = Number(value);
            return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
        };

        const width = Math.round(safeNumber(options && options.width, 1280));
        const height = Math.round(safeNumber(options && options.height, 720));
        const quality = Math.max(40, Math.min(100, Math.round(safeNumber(options && options.quality, 80))));
        const requestedDisplayId = options && options.displayId ? String(options.displayId) : null;

        const sources = await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: { width, height }
        });

        if (!sources || sources.length === 0) {
            return { success: false, error: 'no-screen-sources' };
        }

        let source = null;
        if (requestedDisplayId) {
            source = sources.find((candidate) => String(candidate.display_id || '') === requestedDisplayId) || null;
        }

        if (!source) {
            try {
                const primaryId = String(screen.getPrimaryDisplay().id);
                source = sources.find((candidate) => String(candidate.display_id || '') === primaryId) || null;
            } catch (_error) {
                source = null;
            }
        }

        if (!source) {
            source = sources[0];
        }

        if (!source || !source.thumbnail || source.thumbnail.isEmpty()) {
            return { success: false, error: 'empty-thumbnail' };
        }

        const jpegBuffer = source.thumbnail.toJPEG(quality);
        return {
            success: true,
            dataUrl: `data:image/jpeg;base64,${jpegBuffer.toString('base64')}`
        };
    } catch (error) {
        return {
            success: false,
            error: (error && error.message) ? error.message : String(error)
        };
    }
});

ipcMain.handle('pick-directory', async () => {
    if (!mainWindow) {
        return { ok: false, canceled: true };
    }
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || !result.filePaths || !result.filePaths[0]) {
        return { ok: false, canceled: true };
    }
    return { ok: true, path: result.filePaths[0] };
});

// ===== Per-course local file store =====
// Teacher's important course files are copied into the app's userData folder
// (true local storage, no size limit) and the metadata is kept per-course in
// the renderer's localStorage. Binaries never live in localStorage.
function getCourseFilesDir() {
    let base;
    try { base = app.getPath('userData'); } catch (_e) { base = os.tmpdir(); }
    const dir = path.join(base, 'course-files');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_e) {}
    return dir;
}

// Pick files and copy them into the store. Returns metadata for each copy.
ipcMain.handle('course-files-add', async () => {
    if (!mainWindow) {
        return { ok: false, canceled: true };
    }
    const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Add files to course',
        properties: ['openFile', 'multiSelections']
    });
    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
        return { ok: false, canceled: true };
    }
    const dir = getCourseFilesDir();
    const added = [];
    for (const srcPath of result.filePaths) {
        try {
            const original = path.basename(srcPath);
            const id = 'cf_' + Date.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex');
            const storedName = `${id}__${original}`;
            const destPath = path.join(dir, storedName);
            fs.copyFileSync(srcPath, destPath);
            const stat = fs.statSync(destPath);
            added.push({ id, name: original, storedName, size: stat.size });
        } catch (_err) { /* skip files that fail to copy */ }
    }
    if (added.length === 0) {
        return { ok: false, error: 'Could not copy the selected file(s).' };
    }
    return { ok: true, files: added };
});

// Open a stored file with the OS default application.
ipcMain.handle('course-files-open', async (_event, storedName) => {
    try {
        const safe = path.basename(String(storedName || ''));
        if (!safe) return { ok: false, error: 'Invalid file' };
        const p = path.join(getCourseFilesDir(), safe);
        if (!fs.existsSync(p)) return { ok: false, error: 'File no longer exists on disk' };
        const err = await shell.openPath(p);
        return err ? { ok: false, error: err } : { ok: true };
    } catch (err) {
        return { ok: false, error: err.message };
    }
});

// Remove a stored file from disk.
ipcMain.handle('course-files-delete', async (_event, storedName) => {
    try {
        const safe = path.basename(String(storedName || ''));
        if (!safe) return { ok: false, error: 'Invalid file' };
        const p = path.join(getCourseFilesDir(), safe);
        if (fs.existsSync(p)) fs.unlinkSync(p);
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err.message };
    }
});

// Zip a course's stored files to a user-chosen location, preserving names.
ipcMain.handle('course-files-zip', async (_event, payload) => {
    const courseName = String((payload && payload.courseName) || 'course').trim();
    const files = Array.isArray(payload && payload.files) ? payload.files : [];
    if (files.length === 0) {
        return { ok: false, error: 'No files in this course' };
    }
    const safeCourse = (courseName || 'course').replace(/[^a-z0-9_-]/gi, '_') || 'course';
    const save = await dialog.showSaveDialog(mainWindow, {
        title: 'Save course files as ZIP',
        defaultPath: `${safeCourse}-files.zip`,
        filters: [{ name: 'ZIP archive', extensions: ['zip'] }]
    });
    if (save.canceled || !save.filePath) {
        return { ok: false, canceled: true };
    }

    const storeDir = getCourseFilesDir();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prodesk-course-'));
    try {
        const usedNames = new Set();
        let copied = 0;
        files.forEach((f) => {
            const safe = path.basename(String((f && f.storedName) || ''));
            if (!safe) return;
            const src = path.join(storeDir, safe);
            if (!fs.existsSync(src)) return;
            // Restore the original filename inside the zip, de-duplicating clashes.
            let outName = String((f && f.name) || safe).replace(/[\\/:*?"<>|]/g, '_');
            if (usedNames.has(outName.toLowerCase())) {
                const ext = path.extname(outName);
                const stem = outName.slice(0, outName.length - ext.length);
                outName = `${stem} (${copied + 1})${ext}`;
            }
            usedNames.add(outName.toLowerCase());
            fs.copyFileSync(src, path.join(tmpDir, outName));
            copied++;
        });

        if (copied === 0) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
            return { ok: false, error: 'The files are missing on disk.' };
        }

        const { execFileSync } = require('child_process');
        if (process.platform === 'win32') {
            const safeZip = save.filePath.replace(/'/g, "''");
            const safeSrc = path.join(tmpDir, '*').replace(/'/g, "''");
            execFileSync('powershell', [
                '-NoProfile', '-Command',
                `Compress-Archive -Path '${safeSrc}' -DestinationPath '${safeZip}' -Force`
            ], { windowsHide: true });
        } else {
            // macOS / Linux: use the system `zip` tool.
            execFileSync('zip', ['-q', '-r', save.filePath, '.'], { cwd: tmpDir });
        }

        fs.rmSync(tmpDir, { recursive: true, force: true });
        return { ok: true, path: save.filePath, count: copied };
    } catch (err) {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_e) {}
        return { ok: false, error: err.message || 'Failed to create ZIP' };
    }
});

// IPC handlers
ipcMain.on('select-file', async (event) => {
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openFile'],
        filters: [
            { name: 'Documents', extensions: ['pdf', 'pptx', 'docx', 'txt'] },
            { name: 'All Files', extensions: ['*'] }
        ]
    });

    if (!result.canceled && result.filePaths.length > 0) {
        event.reply('file-selected', result.filePaths[0]);
    }
});
