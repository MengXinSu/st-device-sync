import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const info = {
    id: 'device-sync',
    name: '设备数据直传',
    description: '局域网内发送端/接收端直传酒馆 data 数据，谁新谁赢合并，4 位确认码防误传',
};

const VERSION = '1.0.0';
const pluginDir = path.dirname(fileURLToPath(import.meta.url));
const settingsPath = path.join(pluginDir, 'settings.json');

const DEFAULT_SETTINGS = {
    userDir: 'default-user',
    includeSettingsJson: false,
    exclude: [
        'backups',
        'thumbnails',
        '_cache',
        '_storage',
        '_uploads',
        'context',
        'vectors',
        'extensions',
        'stats.json',
        'content.log',
        'access.log',
        'image-metadata.json',
        'cookie-secret.txt',
    ],
};

function loadSettings() {
    try {
        const raw = fs.readFileSync(settingsPath, 'utf8');
        const saved = JSON.parse(raw);
        return { ...DEFAULT_SETTINGS, ...saved, exclude: Array.isArray(saved.exclude) ? saved.exclude : DEFAULT_SETTINGS.exclude };
    } catch {
        return { ...DEFAULT_SETTINGS, exclude: [...DEFAULT_SETTINGS.exclude] };
    }
}

function saveSettings(settings) {
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
}

let settings = loadSettings();
try {
    saveSettings(settings); // 确保 settings.json 存在，方便用户手工调整
} catch {
    // 插件目录只读时忽略，使用内存中的默认设置
}

const dataDir = () => path.resolve(process.cwd(), globalThis.DATA_ROOT || './data', settings.userDir);

// ---------- 运行状态 ----------
const state = {
    code: null,          // 接收端确认码
    codeExpires: 0,      // 码过期时间
    codeFails: 0,        // 错码次数
    receiving: false,    // 接收进行中
    transfer: null,      // 发送端当前传输进度 {status, total, done, bytes, doneBytes, result, error, startedAt}
};

// ---------- 工具 ----------
function getLanIps() {
    const out = [];
    for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
        for (const a of addrs || []) {
            if (a.family === 'IPv4' && !a.internal) out.push(a.address);
        }
    }
    return out;
}

/** 校验相对路径，防目录穿越。返回规范化相对路径（'/' 分隔）或 null */
function safePath(rel) {
    if (typeof rel !== 'string' || !rel || rel.length > 512) return null;
    const parts = rel.split('/').filter(Boolean);
    if (parts.some(p => p === '..' || p === '.' || p.includes('\\') || p.includes('\0'))) return null;
    return parts.join('/');
}

function checkCode(code) {
    if (!state.code || Date.now() > state.codeExpires) return false;
    if (String(code) !== state.code) {
        state.codeFails++;
        if (state.codeFails >= 5) state.code = null;
        return false;
    }
    return true;
}

/** 生成发送端文件清单 */
function buildManifest() {
    const files = [];
    const base = dataDir();
    if (!fs.existsSync(base)) return files;
    const excluded = new Set(settings.exclude);
    for (const name of fs.readdirSync(base)) {
        if (excluded.has(name) || name.startsWith('.')) continue;
        const full = path.join(base, name);
        const st = fs.statSync(full);
        if (st.isDirectory()) {
            walkDir(full, name, excluded, files);
        } else if (name === 'settings.json') {
            if (settings.includeSettingsJson) files.push(makeEntry(full, name, st));
        } else if (name !== 'secrets.json') {
            files.push(makeEntry(full, name, st));
        }
    }
    return files;
}

function walkDir(dir, rel, excluded, files) {
    for (const name of fs.readdirSync(dir)) {
        if (name.startsWith('.')) continue;
        const full = path.join(dir, name);
        const childRel = rel + '/' + name;
        const st = fs.statSync(full);
        if (st.isDirectory()) {
            walkDir(full, childRel, excluded, files);
        } else {
            files.push(makeEntry(full, childRel, st));
        }
    }
}

function makeEntry(full, rel, st) {
    return { path: rel, size: st.size, mtime: Math.floor(st.mtimeMs) };
}

function normalizePeer(peer) {
    let p = String(peer || '').trim();
    if (!p) throw new Error('对端地址为空');
    if (!/^https?:\/\//i.test(p)) p = 'http://' + p;
    return p.replace(/\/+$/, '');
}

/** 对端请求（带 CSRF token + 可选 basicAuth），返回 {status, json} */
async function peerFetch(base, method, route, { body, rawBody, mime, basicUser, basicPass, cookie, csrf } = {}) {
    const headers = {};
    if (basicUser) headers.Authorization = 'Basic ' + Buffer.from(`${basicUser}:${basicPass || ''}`).toString('base64');
    if (cookie) headers.Cookie = cookie;
    if (csrf) headers['x-csrf-token'] = csrf;
    if (rawBody !== undefined) headers['Content-Type'] = 'application/octet-stream';
    else if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + route, {
        method,
        headers,
        body: rawBody !== undefined ? rawBody : (body !== undefined ? JSON.stringify(body) : undefined),
        signal: AbortSignal.timeout(600000),
    });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON 响应 */ }
    return { status: res.status, json, text, setCookies };
}

// ---------- 传输核心 ----------
async function runSend(peerRaw, code, basicUser, basicPass) {
    const base = normalizePeer(peerRaw);
    const t = state.transfer;
    t.status = 'connecting';

    // 1. 拿对端 CSRF（GET 免 CSRF，响应会带 session cookie）；拿不到就降级继续
    let cookie = '';
    let csrf = '';
    try {
        const tokenRes = await peerFetch(base, 'GET', '/csrf-token', { basicUser, basicPass });
        if (tokenRes.status === 200 && tokenRes.json?.token && tokenRes.json.token !== 'disabled') {
            csrf = tokenRes.json.token;
            cookie = tokenRes.setCookies.map(c => c.split(';')[0]).join('; ');
        }
    } catch {
        // 对端不可达或没有 CSRF 路由，后面探测会给出更准确的错误
    }

    // 2. 探测对端插件
    const infoRes = await peerFetch(base, 'GET', '/api/plugins/device-sync/info', { basicUser, basicPass, cookie, csrf });
    if (infoRes.status !== 200 || !infoRes.json?.id) {
        throw new Error(`对端没装 device-sync 插件或未启用：HTTP ${infoRes.status}`);
    }

    // 3. 建清单，让接收端算差异
    const manifest = buildManifest();
    t.status = 'negotiating';
    t.total = manifest.length;
    const beginRes = await peerFetch(base, 'POST', '/api/plugins/device-sync/import-begin', {
        body: { code, manifest },
        basicUser, basicPass, cookie, csrf,
    });
    if (beginRes.status === 403) throw new Error('确认码不对，或接收端未生成码');
    if (beginRes.status !== 200) throw new Error(`接收端拒绝传输：HTTP ${beginRes.status} ${beginRes.text?.slice(0, 200)}`);
    const needed = beginRes.json?.needed || [];
    t.status = 'transferring';
    t.total = needed.length;
    t.done = 0;

    // 4. 并发 4 逐文件上传
    const byPath = new Map(manifest.map(f => [f.path, f]));
    const CONCURRENCY = 4;
    const queue = [...needed];
    async function worker() {
        while (queue.length) {
            const rel = queue.shift();
            const entry = byPath.get(rel);
            if (!entry) continue;
            const full = path.join(dataDir(), ...rel.split('/'));
            let raw;
            try {
                raw = fs.readFileSync(full);
            } catch (e) {
                throw new Error(`读取本地文件失败：${rel}（${e.message}）`);
            }
            const q = new URLSearchParams({ code, path: rel, mtime: String(entry.mtime) });
            const res = await peerFetch(base, 'POST', '/api/plugins/device-sync/import-file?' + q.toString(), {
                rawBody: raw,
                basicUser, basicPass, cookie, csrf,
            });
            if (res.status !== 200) throw new Error(`上传失败 ${rel}：HTTP ${res.status}`);
            t.done++;
            t.doneBytes += raw.length;
        }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

    // 5. 收尾
    const finRes = await peerFetch(base, 'POST', '/api/plugins/device-sync/import-finalize', {
        body: { code },
        basicUser, basicPass, cookie, csrf,
    });
    if (finRes.status !== 200) throw new Error(`收尾失败：HTTP ${finRes.status}`);
    t.status = 'done';
    t.result = { transferred: needed.length, bytes: t.doneBytes, totalFiles: manifest.length };
}

// ---------- 路由 ----------
export async function init(router) {
    // 本机信息（对端探测 + UI 显示局域网 IP）
    router.get('/info', (req, res) => {
        res.json({ id: info.id, version: VERSION, hostname: os.hostname(), ips: getLanIps(), userDir: settings.userDir });
    });

    // 接收端：生成 4 位确认码
    router.post('/receiver-code', (req, res) => {
        state.code = String(Math.floor(1000 + Math.random() * 9000));
        state.codeExpires = Date.now() + 10 * 60 * 1000;
        state.codeFails = 0;
        state.receiving = false;
        res.json({ code: state.code, expiresIn: 600 });
    });

    // 接收端：本机 UI 查询当前状态
    router.get('/receiver-status', (req, res) => {
        res.json({
            code: state.code && Date.now() < state.codeExpires ? state.code : null,
            receiving: state.receiving,
        });
    });

    // 接收端：取消当前码
    router.post('/receiver-cancel', (req, res) => {
        state.code = null;
        state.receiving = false;
        res.json({ ok: true });
    });

    // 发送端：开始传输（立即返回，后台跑）
    router.post('/send', async (req, res) => {
        const { peer, code, basicUser, basicPass } = req.body || {};
        if (state.transfer && state.transfer.status === 'transferring') {
            return res.status(409).json({ error: '已有传输进行中' });
        }
        state.transfer = { status: 'starting', total: 0, done: 0, doneBytes: 0, result: null, error: null, startedAt: Date.now() };
        runSend(peer, code, basicUser, basicPass).catch(e => {
            state.transfer.status = 'error';
            state.transfer.error = String(e?.message || e);
        });
        res.json({ started: true });
    });

    // 发送端：进度查询（UI 轮询）
    router.get('/progress', (req, res) => {
        res.json(state.transfer || { status: 'idle' });
    });

    // ===== 以下为对端（发送端）调用的接口，全部要求确认码 =====

    // 1. 清单交换：接收端计算需要传输的文件
    router.post('/import-begin', (req, res) => {
        if (!checkCode(req.body?.code)) return res.status(403).json({ error: 'bad code' });
        if (state.receiving) return res.status(409).json({ error: 'busy' });
        const manifest = Array.isArray(req.body?.manifest) ? req.body.manifest : [];
        const base = dataDir();
        const needed = [];
        for (const f of manifest) {
            const rel = safePath(f.path);
            if (!rel || !Number.isFinite(f.size) || !Number.isFinite(f.mtime)) continue;
            const local = path.join(base, ...rel.split('/'));
            if (!fs.existsSync(local)) { needed.push(rel); continue; }
            if (fs.statSync(local).mtimeMs < f.mtime) needed.push(rel);
        }
        state.receiving = true;
        res.json({ needed });
    });

    // 2. 逐文件写入（raw body）
    router.post('/import-file', (req, res) => {
        if (!checkCode(String(req.query.code || ''))) return res.status(403).json({ error: 'bad code' });
        if (!state.receiving) return res.status(409).json({ error: 'no session' });
        const rel = safePath(String(req.query.path || ''));
        const mtime = Number(req.query.mtime);
        if (!rel || !Number.isFinite(mtime)) return res.status(400).json({ error: 'bad path' });
        const local = path.join(dataDir(), ...rel.split('/'));
        fs.mkdirSync(path.dirname(local), { recursive: true });
        const ws = fs.createWriteStream(local);
        req.on('data', c => { if (!ws.write(c)) { req.pause(); ws.once('drain', () => req.resume()); } });
        req.on('end', () => {
            ws.end(() => {
                try { fs.utimesSync(local, new Date(), new Date(mtime)); } catch { /* mtime 设置失败不影响合并 */ }
                res.json({ ok: true });
            });
        });
        ws.on('error', () => { try { res.status(500).json({ error: 'write failed' }); } catch { /* 已响应 */ } });
        req.on('error', () => { ws.destroy(); try { res.status(500).json({ error: 'body error' }); } catch { /* 已响应 */ } });
    });

    // 3. 传输收尾
    router.post('/import-finalize', (req, res) => {
        if (!checkCode(String(req.body?.code || ''))) return res.status(403).json({ error: 'bad code' });
        state.receiving = false;
        state.code = null;
        res.json({ ok: true });
    });
}

export function exit() {
    state.code = null;
}
