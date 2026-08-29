/// <reference types="@songloft/plugin-sdk" />
import {
  jsonResponse,
  createRouter,
  parseQuery,
  type HTTPRequest,
  type HTTPResponse,
} from '@songloft/plugin-sdk';

// ============================================================
// 1. 常量 / UTF-8 编码 / MD5
// ============================================================
const API_VERSION = '1.16.1';
const SERVER_TYPE = 'songloft';
const ErrorCode = { GENERIC: 0, MISSING_PARAM: 10, WRONG_CRED: 40, NOT_AUTHORIZED: 50, NOT_FOUND: 70 } as const;

/** 手写 UTF-8 编码（本沙箱无 TextEncoder，已由 500 实证） */
function utf8Encode(str: string): Uint8Array {
    const bytes: number[] = [];
    for (let i = 0; i < str.length; i++) {
        let cp = str.codePointAt(i) as number;
        if (cp > 0xFFFF) i++;
        if (cp >= 0xD800 && cp <= 0xDFFF) cp = 0xFFFD;
        if (cp < 0x80) bytes.push(cp);
        else if (cp < 0x800) bytes.push(0xC0 | (cp >> 6), 0x80 | (cp & 0x3F));
        else if (cp < 0x10000) bytes.push(0xE0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
        else bytes.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
    }
    return new Uint8Array(bytes);
}
/** ★ 用于 MD5 的 UTF-8 字节序列（md5 内部独立实现，避免对象构造开销） */
function md5(input: string): string {
    function utf8Bytes(s: string): number[] {
        const b: number[] = [];
        for (let i = 0; i < s.length; i++) {
            const c = s.charCodeAt(i);
            if (c < 0x80) b.push(c);
            else if (c < 0x800) b.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
            else if (c < 0xD800 || c >= 0xE000) b.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
            else { i++; const n = s.charCodeAt(i); const cp = 0x10000 + ((c & 0x3FF) << 10) + (n & 0x3FF);
                   b.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F)); }
        }
        return b;
    }
    const msg = utf8Bytes(input);
    const bitLen = msg.length * 8;
    const padLen = ((msg.length + 9 + 63) >> 6) << 6;
    const buf = new Uint8Array(padLen);
    buf.set(msg); buf[msg.length] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(padLen - 8, bitLen >>> 0, true);
    dv.setUint32(padLen - 4, Math.floor(bitLen / 4294967296) >>> 0, true);
    const K: number[] = [];
    for (let i = 0; i < 64; i++) K.push(Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296));
    const S = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,
               5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,
               4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,
               6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
    let a0 = 0x67452301, b0 = 0xEFCDAB89, c0 = 0x98BADCFE, d0 = 0x10325476;
    for (let c = 0; c < padLen; c += 64) {
        const M: number[] = [];
        for (let j = 0; j < 16; j++) M[j] = dv.getUint32(c + j * 4, true);
        let A = a0, B = b0, C = c0, D = d0;
        for (let i = 0; i < 64; i++) {
            let F: number, g: number;
            if (i < 16)      { F = (B & C) | (~B & D); g = i; }
            else if (i < 32) { F = (D & B) | (~D & C); g = (5*i+1)&15; }
            else if (i < 48) { F = B ^ C ^ D;          g = (3*i+5)&15; }
            else             { F = C ^ (B | ~D);       g = (7*i)&15; }
            F = (F + A + K[i] + M[g]) >>> 0;
            A = D; D = C; C = B;
            B = (B + (((F << S[i]) | (F >>> (32-S[i]))) >>> 0)) >>> 0;
        }
        a0=(a0+A)>>>0; b0=(b0+B)>>>0; c0=(c0+C)>>>0; d0=(d0+D)>>>0;
    }
    const hex = (n: number) => { let s = ''; for (let i = 0; i < 4; i++) s += ((n >>> (i*8)) & 0xFF).toString(16).padStart(2,'0'); return s; };
    return hex(a0) + hex(b0) + hex(c0) + hex(d0);
}

// ============================================================
// 2. 响应构造 + 格式协商（缺省/xml→XML，json→JSON，jsonp→JSONP）
//    ★ 铁律：文本响应一律 string body（本网关对 Uint8Array 文本体交付不稳定）
// ============================================================
function buildResponse(data: any, status: 'ok' | 'failed' = 'ok'): any {
    return { 'subsonic-response': { status, version: API_VERSION, type: SERVER_TYPE, serverVersion: API_VERSION, openSubsonic: true, ...data } };
}
function redirect(location: string): HTTPResponse { return { statusCode: 302, headers: { Location: location }, body: '' } as unknown as HTTPResponse; }

function xmlEscape(s: string): string {
    return String(s)
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
function xmlAttr(v: any): string {
    if (v === true) return 'true';
    if (v === false) return 'false';
    return xmlEscape(String(v));
}
function jsonToXml(name: string, value: any, indent: string, out: string[]): void {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) { for (const it of value) jsonToXml(name, it, indent, out); return; }
    if (typeof value === 'object') {
        const attrs: string[] = [];
        const children: Array<[string, any]> = [];
        let text = '';
        for (const [k, v] of Object.entries(value)) {
            if (v === undefined || v === null) continue;
            if (k === 'value' && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) { text = xmlAttr(v); continue; }
            if (typeof v === 'object') children.push([k, v]);
            else attrs.push(` ${k}="${xmlAttr(v)}"`);
        }
        if (children.length === 0) {
            out.push(text ? `${indent}<${name}${attrs.join('')}>${text}</${name}>` : `${indent}<${name}${attrs.join('')}/>`);
        } else {
            out.push(`${indent}<${name}${attrs.join('')}>`);
            for (const [k, v] of children) jsonToXml(k, v, indent + '  ', out);
            out.push(`${indent}</${name}>`);
        }
        return;
    }
    out.push(`${indent}<${name}>${xmlEscape(String(value))}</${name}>`);
}
function envelopeToXml(envelope: any): string {
    const root = envelope['subsonic-response'] ?? {};
    const attrs: string[] = ['xmlns="http://subsonic.org/restapi"'];
    const children: Array<[string, any]> = [];
    for (const [k, v] of Object.entries(root)) {
        if (v === undefined || v === null) continue;
        if (typeof v === 'object') children.push([k, v]);
        else attrs.push(`${k}="${xmlAttr(v)}"`);
    }
    const lines = ['<?xml version="1.0" encoding="UTF-8"?>'];
    if (children.length === 0) lines.push(`<subsonic-response ${attrs.join(' ')}/>`);
    else {
        lines.push(`<subsonic-response ${attrs.join(' ')}>`);
        for (const [k, v] of children) jsonToXml(k, v, '  ', lines);
        lines.push('</subsonic-response>');
    }
    return lines.join('\n');
}
const CALLBACK_RE = /^[A-Za-z_$][A-Za-z0-9_$.\[\]]*$/;
function rawTextResponse(contentType: string, body: string): HTTPResponse {
    return { statusCode: 200, headers: { 'Content-Type': contentType }, body } as unknown as HTTPResponse;
}
function serializeEnvelope(req: HTTPRequest, envelope: any): HTTPResponse {
    try {
        const q = getParams(req);
        const callback = pval(q, 'callback');
        if (callback && CALLBACK_RE.test(callback)) {
            return rawTextResponse('text/javascript; charset=utf-8', `${callback}(${JSON.stringify(envelope)})`);
        }
        const f = (pval(q, 'f') || 'xml').toLowerCase();
        if (f === 'json' || f === 'jsonp') return jsonResponse(envelope);
        return rawTextResponse('text/xml; charset=utf-8', envelopeToXml(envelope));
    } catch (e: any) {
        songloft.log.warn('[serialize] 异常降级 JSON: ' + (e?.message || e));
        return jsonResponse(envelope);
    }
}
function respond(req: HTTPRequest, data: any, status: 'ok' | 'failed' = 'ok'): HTTPResponse {
    return serializeEnvelope(req, buildResponse(data, status));
}
function respondError(req: HTTPRequest, code: number, message: string): HTTPResponse {
    return respond(req, { error: { code, message } }, 'failed');
}

// ============================================================
// 3. 参数解析
// ============================================================
function absorb(m: Record<string, any>, src: any, ow = false): void {
    if (!src || typeof src !== 'object') return;
    for (const [k, v] of Object.entries(src)) {
        if (v === undefined || v === null || v === '') continue;
        if (m[k] === undefined || ow) m[k] = v as any;
    }
}
function getParams(req: HTTPRequest): Record<string, string | string[]> {
    const r: any = req || {};
    const m: Record<string, any> = {};
    if (typeof r.query === 'string' && r.query.length > 0) absorb(m, parseQuery(r.query), false);
    else if (r.query && typeof r.query === 'object') absorb(m, r.query, false);
    const method = String(r.method || 'GET').toUpperCase();
    if (method === 'POST' || method === 'PUT') {
        const b = r.body;
        if (b) {
            const text = typeof b === 'string' ? b : (b instanceof Uint8Array && typeof TextDecoder !== 'undefined') ? new TextDecoder().decode(b) : null;
            if (text && text.trim()) {
                const t = text.trim();
                if (t.startsWith('{') || t.startsWith('[')) { try { absorb(m, JSON.parse(t), false); } catch {} }
                else if (t.includes('=')) absorb(m, parseQuery(t), false);
            } else if (b && typeof b === 'object' && !(b instanceof Uint8Array)) absorb(m, b, false);
        }
    }
    const url: string | undefined = r.url ?? r.rawUrl ?? r.originalUrl;
    if (typeof url === 'string' && url.includes('?')) absorb(m, parseQuery(url.slice(url.indexOf('?') + 1)), false);
    return m;
}
function pval(p: Record<string, any> | undefined, k: string): string | undefined {
    if (!p) return undefined;
    const v = p[k];
    if (v === undefined || v === null) return undefined;
    return Array.isArray(v) ? String(v[0]) : String(v);
}
function pvals(p: Record<string, any> | undefined, k: string): string[] {
    if (!p) return [];
    const v = p[k];
    if (v === undefined || v === null) return [];
    return (Array.isArray(v) ? v : [v]).map(String);
}
function toInt(v: any, def: number): number { const n = parseInt(String(v ?? ''), 10); return Number.isFinite(n) ? n : def; }
function requireParam(req: HTTPRequest, names: string[]): string | null {
    const q = getParams(req);
    for (const n of names) if (!pval(q, n)) return n;
    return null;
}

// ============================================================
// 4. KV
// ============================================================
let _psDisabled = false;
async function kvGet(key: string): Promise<any> {
    if (!_psDisabled) {
        const ps = (songloft as any).persistentStorage;
        if (ps && typeof ps.get === 'function') {
            try { const v = await ps.get(key); if (v !== undefined && v !== null) return v; }
            catch (e: any) { if (String(e?.message || e).includes('permission')) _psDisabled = true; }
        } else _psDisabled = true;
    }
    try { return await songloft.storage.get(key); } catch { return undefined; }
}
async function kvSet(key: string, val: any): Promise<void> {
    if (!_psDisabled) {
        const ps = (songloft as any).persistentStorage;
        if (ps && typeof ps.set === 'function') {
            try { await ps.set(key, val); } catch (e: any) { if (String(e?.message || e).includes('permission')) _psDisabled = true; }
        } else _psDisabled = true;
    }
    try { await songloft.storage.set(key, val); } catch {}
}
async function readJSON<T>(key: string, def: T): Promise<T> {
    try { const v = await kvGet(key); if (v !== undefined && v !== null) return (typeof v === 'string' ? JSON.parse(v) : v) as T; } catch {}
    return def;
}
async function writeJSON(key: string, val: any): Promise<void> { await kvSet(key, typeof val === 'string' ? val : JSON.stringify(val)); }

// ============================================================
// 5. 宿主 REST 直连（token + 相对路径 302 + query-token 探测）
// ============================================================
const SH: any = songloft as any;
let _hostUrl = '';
let _jwt = '';
let _jwtTs = 0;
const JWT_TTL = 10 * 60 * 1000;
async function hostBase(): Promise<string> {
    if (!_hostUrl) { try { _hostUrl = String(await SH.plugin?.getHostUrl?.() || ''); } catch { _hostUrl = ''; } }
    return _hostUrl;
}
async function jwt(): Promise<string> {
    if (!_jwt || Date.now() - _jwtTs > JWT_TTL) {
        try { _jwt = String(await SH.plugin?.getToken?.() || ''); _jwtTs = Date.now(); } catch { _jwt = ''; }
    }
    return _jwt;
}
async function hostText(path: string): Promise<string | null> {
    const h = await hostBase(); const t = await jwt();
    if (!h || !t) return null;
    try {
        const r = await fetch(h + path, { headers: { Authorization: `Bearer ${t}` } });
        if (!r.ok) return null;
        return (await r.text()) || null;
    } catch { return null; }
}
/** 相对路径 302 目标；extra 附加 query（size/format/maxBitRate 透传） */
async function hostResUrl(path: string, extra?: Record<string, string>): Promise<string | null> {
    const t = await jwt();
    if (!t) return null;
    const qs: string[] = ['access_token=' + encodeURIComponent(t)];
    if (extra) for (const [k, v] of Object.entries(extra)) qs.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
    return path + '?' + qs.join('&');
}
let _queryAuth: boolean | undefined;
let _queryAuthProbe = '';
async function queryAuthOk(): Promise<boolean> {
    if (_queryAuth !== undefined) return _queryAuth;
    const songs = await getAllSongs();
    const s = songs.find(x => x.realPath) || songs[0];
    const sid = s ? toInt(s.id, -1) : 1;
    const h = await hostBase(); const t = await jwt();
    if (!h || !t) { _queryAuth = false; _queryAuthProbe = 'no host/token'; return false; }
    try {
        const r = await fetch(`${h}/api/v1/songs/${sid}/play?access_token=${encodeURIComponent(t)}`,
                              { headers: { Range: 'bytes=0-15' } });
        _queryAuthProbe = `HTTP ${r.status}`;
        _queryAuth = r.ok || r.status === 206;
    } catch (e: any) { _queryAuthProbe = 'err:' + (e?.message || e); _queryAuth = false; }
    songloft.log.info(`[queryAuth] probe=${_queryAuthProbe} → ${_queryAuth ? 'redirect 模式' : 'fs 模式'}`);
    return _queryAuth;
}

// ============================================================
// 6. fs 层（genre tag 扫描用）
// ============================================================
function toBytes(data: any): Uint8Array | null {
    if (data instanceof Uint8Array) return data;
    if (typeof ArrayBuffer !== 'undefined' && data instanceof ArrayBuffer) return new Uint8Array(data);
    if (Array.isArray(data)) return new Uint8Array(data);
    return null;
}
function bytesToLatin1(b: Uint8Array, start: number, len: number): string {
    let s = ''; const end = Math.min(start + len, b.length);
    for (let i = start; i < end; i++) s += String.fromCharCode(b[i]);
    return s;
}
function bytesToUtf8(b: Uint8Array, start: number, len: number): string {
    const sl = b.subarray(start, Math.min(start + len, b.length));
    if (typeof TextDecoder !== 'undefined') { try { return new TextDecoder('utf-8').decode(sl); } catch {} }
    let s = '', i = 0;
    while (i < sl.length) {
        const c = sl[i];
        if (c < 0x80) { s += String.fromCharCode(c); i++; }
        else if (c < 0xE0 && i + 1 < sl.length) { s += String.fromCharCode(((c & 0x1F) << 6) | (sl[i+1] & 0x3F)); i += 2; }
        else if (c < 0xF0 && i + 2 < sl.length) { s += String.fromCharCode(((c & 0x0F) << 12) | ((sl[i+1] & 0x3F) << 6) | (sl[i+2] & 0x3F)); i += 3; }
        else if (i + 3 < sl.length) {
            let cp = ((c & 0x07) << 18) | ((sl[i+1] & 0x3F) << 12) | ((sl[i+2] & 0x3F) << 6) | (sl[i+3] & 0x3F);
            cp -= 0x10000; s += String.fromCharCode(0xD800 + (cp >> 10), 0xDC00 + (cp & 0x3FF)); i += 4;
        } else break;
    }
    return s;
}
function bytesToUtf16(b: Uint8Array, start: number, len: number, be: boolean): string {
    let s = ''; const end = Math.min(start + len, b.length);
    for (let i = start; i + 1 < end; i += 2) {
        const c = be ? ((b[i] << 8) | b[i+1]) : ((b[i+1] << 8) | b[i]);
        if (c !== 0) s += String.fromCharCode(c);
    }
    return s;
}

const AUDIO_EXT_RE = /\.(mp3|flac|m4a|aac|ogg|oga|opus|wav|ape|wma|dsf|aiff?|alac)$/i;
const AUDIO_MIME: Record<string, string> = {
    mp3: 'audio/mpeg', flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac',
    ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav',
    ape: 'audio/x-ape', wma: 'audio/x-ms-wma', dsf: 'audio/dsd', aiff: 'audio/aiff', aif: 'audio/aiff',
};
const ID3_GENRES = ["Blues","Classic Rock","Country","Dance","Disco","Funk","Grunge","Hip-Hop","Jazz","Metal","New Age","Oldies","Other","Pop","R&B","Rap","Reggae","Rock","Techno","Industrial","Alternative","Ska","Death Metal","Pranks","Soundtrack","Euro-Techno","Ambient","Trip-Hop","Vocal","Jazz+Funk","Fusion","Trance","Classical","Instrumental","Acid","House","Game","Sound Clip","Gospel","Noise","Alt. Rock","Bass","Soul","Punk","Space","Meditative","Instrumental Pop","Instrumental Rock","Ethnic","Gothic","Darkwave","Techno-Industrial","Electronic","Pop-Folk","Eurodance","Dream","Southern Rock","Comedy","Cult","Gangsta Rap","Top 40","Christian Rap","Pop/Funk","Jungle","Native American","Cabaret","New Wave","Psychedelic","Rave","Showtunes","Trailer","Lo-Fi","Tribal","Acid Punk","Acid Jazz","Polka","Retro","Musical","Rock & Roll","Hard Rock"];

const ROOT_CANDIDATES = [
    '/music', '/data/music', '/app/music', '/srv/music', '/media/music',
    '/root/music', '/home/songloft/music', '/data/songloft/music', '/opt/music',
    '/mnt/music', '/mnt/media/music', '/volume1/music', '/data', '/app', '/media', '/',
];
let _fsRoot: string | null | undefined;
let _fsMode: 'plain' | 'strip' | null | undefined;
let _fsProbeLog: any[] = [];

function splitMediaPrefix(rp: string): { stripped: string; hadPrefix: boolean } {
    const s = rp.replace(/^\/+/, '');
    const m = s.match(/^(music|media|library|files|audio|musics)\//i);
    return m ? { stripped: s.slice(m[1].length + 1), hadPrefix: true } : { stripped: s, hadPrefix: false };
}
function joinWith(root: string, mode: 'plain' | 'strip', rp: string): string {
    const rel = mode === 'strip' ? splitMediaPrefix(rp).stripped : rp.replace(/^\/+/, '');
    return root.replace(/\/+$/, '') + '/' + rel;
}
function joinFs(realPath: string): string | null {
    if (!_fsRoot || !_fsMode) return null;
    return joinWith(_fsRoot, _fsMode, realPath);
}
async function fsReaddir(path: string): Promise<string[] | null> {
    const fs = (songloft as any).fs;
    if (!fs || typeof fs.readdir !== 'function') return null;
    try {
        const r = await fs.readdir(path);
        if (Array.isArray(r)) return r.map((x: any) => typeof x === 'string' ? x : (x?.name ?? x?.path ?? '')).filter(Boolean);
        if (r && Array.isArray(r.files)) return r.files.map(String);
        if (r && Array.isArray(r.entries)) return r.entries.map((e: any) => typeof e === 'string' ? e : (e?.name ?? '')).filter(Boolean);
        if (r && Array.isArray(r.data)) return r.data.map(String);
        return null;
    } catch { return null; }
}
async function fsExists(path: string): Promise<boolean> {
    const fs = (songloft as any).fs;
    if (!fs) return false;
    if (typeof fs.exists === 'function') { try { return !!(await fs.exists(path)); } catch { return false; } }
    if (typeof fs.stat === 'function') { try { return !!(await fs.stat(path)); } catch { return false; } }
    return false;
}
async function fsRead(path: string): Promise<Uint8Array | null> {
    const fs = (songloft as any).fs;
    if (!fs || typeof fs.readFile !== 'function') return null;
    try { return toBytes(await fs.readFile(path)); } catch { return null; }
}
async function fsReadPartial(path: string, start: number, length: number): Promise<Uint8Array | null> {
    const fs = (songloft as any).fs;
    if (!fs || typeof fs.readFile !== 'function') return null;
    const variants: Array<() => any> = [
        () => fs.readFile(path, { start, length }),
        () => fs.readFile(path, { offset: start, length }),
        () => fs.readFile(path, { position: start, length }),
        () => fs.readFile(path, start, length),
    ];
    for (const v of variants) {
        try {
            const d = await v(); const b = toBytes(d);
            if (b && b.length) return b.length > length ? b.subarray(0, length) : b;
        } catch {}
    }
    return null;
}
async function fsReadHead(path: string, want: number): Promise<Uint8Array | null> {
    const p = await fsReadPartial(path, 0, want);
    if (p) return p;
    return fsRead(path);
}
function firstDirOf(rp: string): string {
    const { stripped } = splitMediaPrefix(rp);
    return stripped.split('/')[0] || '';
}
async function resolveFsRoot(): Promise<string | null> {
    if (_fsRoot !== undefined) return _fsRoot;
    const songs = (await getAllSongs()).filter(s => s.realPath);
    const sample = songs[0]?.realPath;
    if (!sample) { _fsRoot = null; _fsMode = null; return null; }
    const firstDir = firstDirOf(sample);
    const hadPrefix = splitMediaPrefix(sample).hadPrefix;
    const modes: Array<'plain' | 'strip'> = hadPrefix ? ['strip', 'plain'] : ['plain'];
    for (const root of ROOT_CANDIDATES) {
        const listing = await fsReaddir(root);
        if (listing && listing.length && listing.some(n => n === firstDir)) {
            for (const mode of modes) {
                const cand = joinWith(root, mode, sample);
                const b = await fsRead(cand);
                if (b && b.length > 0) {
                    _fsRoot = root; _fsMode = mode;
                    _fsProbeLog.push({ root, mode, via: 'readdir', ok: true });
                    songloft.log.info(`[fs] 库根目录探测成功: ${root} (mode=${mode})`);
                    return _fsRoot;
                }
            }
        }
        if (_fsProbeLog.length < 40) _fsProbeLog.push({ root, readdir: listing ? listing.length : 'denied' });
    }
    for (const root of ROOT_CANDIDATES) {
        for (const mode of modes) {
            const cand = joinWith(root, mode, sample);
            if (await fsExists(cand)) {
                const b = await fsRead(cand);
                if (b && b.length > 0) {
                    _fsRoot = root; _fsMode = mode;
                    _fsProbeLog.push({ root, mode, via: 'read', ok: true });
                    songloft.log.info(`[fs] 库根目录探测成功(exists): ${root} (mode=${mode})`);
                    return _fsRoot;
                }
            }
        }
    }
    _fsRoot = null; _fsMode = null;
    songloft.log.warn('[fs] 所有候选根目录均不可读，详见 /rest/_diag');
    return null;
}

// ============================================================
// 7. 歌曲数据（宿主 REST 优先，bridge 兜底，防空污染）
// ============================================================
function pick(obj: any, keys: string[]): any {
    for (const k of keys) { if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k]; }
    return undefined;
}
function unwrapList(res: any): any[] {
    if (Array.isArray(res)) return res;
    if (!res || typeof res !== 'object') return [];
    for (const k of ['songs', 'data', 'list', 'items', 'result', 'records', 'rows', 'content']) {
        if (Array.isArray((res as any)[k])) return (res as any)[k];
    }
    return [];
}
function normalizeSong(raw: any): any | null {
    if (!raw || typeof raw !== 'object') return null;
    const s: any = {};
    s.id       = pick(raw, ['id', 'song_id', 'songId']);
    s.title    = pick(raw, ['title', 'name', 'song_name']);
    s.artist   = pick(raw, ['artist', 'artist_name', 'singer']);
    s.albumArtist = pick(raw, ['album_artist', 'albumArtist']) || s.artist;
    s.album    = pick(raw, ['album', 'album_name']);
    s.type     = String(pick(raw, ['type']) ?? 'local').toLowerCase();
    s.track    = pick(raw, ['track', 'track_number']);
    s.year     = pick(raw, ['year']);
    s.duration = pick(raw, ['duration']);
    s.size     = pick(raw, ['size', 'file_size']);
    s.bitRate  = pick(raw, ['bit_rate', 'bitrate']);
    s.genre    = pick(raw, ['genre']);
    s.suffix   = pick(raw, ['format', 'suffix', 'ext']);
    const p = pick(raw, ['file_path', 'path', 'filePath']);
    s.realPath = (typeof p === 'string' && AUDIO_EXT_RE.test(p) && !p.startsWith('/api/')) ? p : undefined;
    s.path = p;
    if (s.year && typeof s.year === 'string' && /^\d{4}/.test(s.year)) s.year = parseInt(s.year.slice(0, 4), 10);
    if (s.track !== undefined) { const m = String(s.track).match(/\d+/); s.track = m ? parseInt(m[0], 10) : undefined; }
    const d = Number(s.duration); s.duration = Number.isFinite(d) && d > 0 ? Math.round(d) : 0;
    const n = Number(s.size); s.size = Number.isFinite(n) && n > 0 ? n : 0;
    if (s.bitRate !== undefined) { const br = Number(s.bitRate) || 0; s.bitRate = br > 0 ? br : undefined; }
    if (!s.suffix && s.realPath) s.suffix = String(s.realPath).split('.').pop();
    if (s.id === undefined) return null;
    return s;
}

let _songsCache: any[] | null = null;
let _cacheTs = 0;
const CACHE_TTL = 120000;
let _tagGenres: Record<string, string> | null = null;
let _dataSource: 'host' | 'bridge' = 'bridge';

async function fetchSongsViaHost(): Promise<any[]> {
    const h = await hostBase(); const t = await jwt();
    if (!h || !t) return [];
    try {
        const r = await fetch(h + '/api/v1/songs?limit=100000', { headers: { Authorization: `Bearer ${t}` } });
        if (!r.ok) return [];
        return unwrapList(await r.json());
    } catch { return []; }
}
async function fetchSongsViaBridge(): Promise<any[]> {
    const api = (songloft as any).songs;
    if (!api || typeof api.list !== 'function') return [];
    try {
        const arr = unwrapList(await api.list({ limit: 100000 }));
        if (arr.length) return arr;
    } catch {}
    try { return unwrapList(await api.list()); } catch { return []; }
}
async function applyTagGenres(): Promise<void> {
    if (!_songsCache) return;
    if (_tagGenres === null) _tagGenres = await readJSON<Record<string, string>>('tag_genres', {});
    let hits = 0;
    for (const s of _songsCache) {
        if (!s.genre) {
            const g = _tagGenres[String(s.id)];
            if (g) { s.genre = g; hits++; }
        }
    }
    if (hits > 0) songloft.log.info(`[tags] 应用已扫描 genre 至 ${hits} 首`);
}
let _dataWarnTs = 0;
async function getAllSongs(force = false): Promise<any[]> {
    if (!force && _songsCache && Date.now() - _cacheTs < CACHE_TTL) return _songsCache;
    let raw = await fetchSongsViaHost();
    if (raw.length) _dataSource = 'host';
    else { raw = await fetchSongsViaBridge(); if (raw.length) _dataSource = 'bridge'; }
    const fresh = raw.map(normalizeSong).filter(Boolean);
    if (fresh.length === 0 && _songsCache && _songsCache.length > 0) {
        if (Date.now() - _dataWarnTs > 10000) {
            songloft.log.warn('[data] 本次加载为空，沿用上次缓存 ' + _songsCache.length + ' 首');
            _dataWarnTs = Date.now();
        }
        _cacheTs = Date.now() - CACHE_TTL + 30000;
        return _songsCache;
    }
    _songsCache = fresh;
    _cacheTs = Date.now();
    _idx = null;
    songloft.log.info(`[data] source=${_dataSource} loaded=${fresh.length}`);
    await applyTagGenres();
    return _songsCache;
}
async function findSongById(id: string): Promise<any | undefined> {
    const n = parseInt(id, 10);
    if (Number.isFinite(n)) {
        try {
            const s = normalizeSong(await (songloft as any).songs?.getById?.(n));
            if (s) {
                if (!s.genre && _tagGenres) { const g = _tagGenres[String(s.id)]; if (g) s.genre = g; }
                return s;
            }
        } catch {}
    }
    const songs = await getAllSongs();
    return songs.find(s => String(s.id) === String(id));
}

// ============================================================
// 8. 索引（一次构建 + Map 直查）
// ============================================================
function songTitleHash(name: string): string {
    let h = 0;
    for (let i = 0; i < name.length; i++) h = ((h << 5) - h + name.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
}
interface AlbumRec { name: string; artist: string; year?: number; genre?: string; songs: any[]; }
interface Index {
    artists: Map<string, { name: string; albums: Map<string, AlbumRec> }>;
    artistByHash: Map<string, string>;
    albumByHash: Map<string, AlbumRec>;
    albumByHashName: Map<string, AlbumRec>;
    albumByHashRev: Map<string, AlbumRec>;
}

let _idx: Index | null = null;
async function getIndex(): Promise<Index> {
    if (_idx) return _idx;
    const songs = await getAllSongs();
    const artists = new Map<string, { name: string; albums: Map<string, AlbumRec> }>();
    for (const s of songs) {
        const aName = s.albumArtist || s.artist || 'Unknown Artist';
        if (!artists.has(aName)) artists.set(aName, { name: aName, albums: new Map() });
        const entry = artists.get(aName)!;
        const alName = s.album || 'Unknown Album';
        if (!entry.albums.has(alName)) entry.albums.set(alName, { name: alName, artist: aName, year: s.year, genre: s.genre, songs: [] });
        const al = entry.albums.get(alName)!;
        if (al.year === undefined && s.year !== undefined) al.year = s.year;
        if (!al.genre && s.genre) al.genre = s.genre;
        al.songs.push(s);
    }
    const artistByHash = new Map<string, string>();
    const albumByHash = new Map<string, AlbumRec>();
    // ★ 兼容旧版插件 id：旧 hash 算法可能是"仅专辑名"或"专辑|歌手"反序，多建两个候选 map
    const albumByHashName = new Map<string, AlbumRec>();
    const albumByHashRev = new Map<string, AlbumRec>();
    for (const [aName, art] of artists) {
        artistByHash.set(songTitleHash(aName), aName);
        for (const al of art.albums.values()) {
            albumByHash.set(songTitleHash(aName + '|' + al.name), al);
            if (!albumByHashName.has(songTitleHash(al.name))) albumByHashName.set(songTitleHash(al.name), al);
            albumByHashRev.set(songTitleHash(al.name + '|' + aName), al);
        }
    }
    _idx = { artists, artistByHash, albumByHash, albumByHashName, albumByHashRev };
    return _idx;

}
function songEntry(s: any, parent?: string): any {
    const aName = s.albumArtist || s.artist || 'Unknown Artist';
    const albKey = s.album ? `alb-${songTitleHash(aName + '|' + s.album)}` : undefined;
    const e: any = {
        id: String(s.id),
        parent: parent ?? albKey,
        isDir: false,
        title: s.title || 'Unknown',
        artist: s.artist,
        album: s.album,
        albumId: albKey,
        artistId: `art-${songTitleHash(aName)}`,
        track: s.track,
        year: s.year,
        genre: s.genre,
        coverArt: String(s.id),
        size: s.size || 0,
        contentType: s.suffix ? (AUDIO_MIME[String(s.suffix).toLowerCase()] || 'audio/mpeg') : 'audio/mpeg',
        suffix: s.suffix || 'mp3',
        duration: s.duration || 0,
        path: s.path,
        created: '2000-01-01T00:00:00.000Z',
        type: 'music',
    };
    if (s.bitRate) e.bitRate = s.bitRate;
    return e;
}
function albumEntryOf(aName: string, al: AlbumRec): any {
    return {
        id: `alb-${songTitleHash(aName + '|' + al.name)}`,
        name: al.name, artist: aName, artistId: `art-${songTitleHash(aName)}`,
        coverArt: al.songs.length ? String(al.songs[0].id) : '',
        songCount: al.songs.length,
        duration: al.songs.reduce((a: number, s: any) => a + (s.duration || 0), 0),
        year: al.year, genre: al.genre,
        created: '2000-01-01T00:00:00.000Z',
    };
}

// ============================================================
// 9. genre tag 提取（仅 TCON/GENRE/©gen；读取量封顶）
// ============================================================
interface ParsedTags { genre?: string; }
function syncsafe4(b: Uint8Array, o: number): number {
    return ((b[o] & 0x7f) << 21) | ((b[o+1] & 0x7f) << 14) | ((b[o+2] & 0x7f) << 7) | (b[o+3] & 0x7f);
}
function be32(b: Uint8Array, o: number): number {
    return (((b[o] << 24) | (b[o+1] << 16) | (b[o+2] << 8) | b[o+3]) >>> 0);
}
function findSeq(b: Uint8Array, s: string, from = 0): number {
    const n: number[] = [];
    for (let i = 0; i < s.length; i++) n.push(s.charCodeAt(i) & 0xFF);
    outer: for (let i = from; i + n.length <= b.length; i++) {
        for (let j = 0; j < n.length; j++) if (b[i + j] !== n[j]) continue outer;
        return i;
    }
    return -1;
}
function cleanGenre(raw: string): string {
    if (!raw) return '';
    const g = raw.split('\u0000')[0].trim();
    const m = g.match(/^\((\d+)\)\s*(.+)$/); if (m) return m[2].trim();
    if (/^\(\d+\)$/.test(g)) { const i = parseInt(g.slice(1, -1), 10); if (i >= 0 && i < ID3_GENRES.length) return ID3_GENRES[i]; }
    return g.split(/[\/,;|]/)[0].trim();
}
function id3Text(d: Uint8Array): string {
    if (!d.length) return '';
    const enc = d[0], p = d.subarray(1);
    if (enc === 1) return (p.length >= 2 && p[0] === 0xFE && p[1] === 0xFF ? bytesToUtf16(p, 2, p.length - 2, true) : bytesToUtf16(p, 0, p.length, false)).replace(/\u0000+$/g, '').trim();
    if (enc === 2) return bytesToUtf16(p, 0, p.length, true).replace(/\u0000+$/g, '').trim();
    if (enc === 3) return bytesToUtf8(p, 0, p.length).replace(/\u0000+$/g, '').trim();
    return bytesToLatin1(p, 0, p.length).replace(/\u0000+$/g, '').trim();
}
function parseId3(buf: Uint8Array, out: ParsedTags): boolean {
    if (buf.length < 10 || buf[0] !== 0x49 || buf[1] !== 0x44 || buf[2] !== 0x33) return false;
    const ver = buf[3], flags = buf[5];
    const tagSize = syncsafe4(buf, 6);
    const end = Math.min(10 + tagSize, buf.length);
    let pos = 10;
    if (flags & 0x40 && pos + 8 <= end) {
        const np = ver === 4 ? pos + syncsafe4(buf, pos) : pos + 4 + be32(buf, pos);
        if (np > pos && np + 4 <= end) {
            let ok = true;
            for (let k = 0; k < 4; k++) { const c = buf[np + k]; if (!((c >= 65 && c <= 90) || (c >= 48 && c <= 57))) { ok = false; break; } }
            if (ok) pos = np;
        }
    }
    const idLen = ver === 2 ? 3 : 4, headLen = ver === 2 ? 6 : 10;
    while (pos + headLen <= end) {
        let id = '';
        for (let k = 0; k < idLen; k++) id += String.fromCharCode(buf[pos + k]);
        if (!/^[A-Z0-9]+$/.test(id)) break;
        let fsize: number;
        if (ver === 2) fsize = (buf[pos+3] << 16) | (buf[pos+4] << 8) | buf[pos+5];
        else if (ver === 4) fsize = syncsafe4(buf, pos + 4);
        else fsize = be32(buf, pos + 4);
        if (fsize <= 0 || pos + headLen + fsize > end) break;
        const data = buf.subarray(pos + headLen, pos + headLen + fsize);
        pos = pos + headLen + fsize;
        if ((id === 'TCON' || id === 'TCO') && !out.genre) {
            const t = id3Text(data);
            if (t) out.genre = cleanGenre(t);
        }
    }
    return true;
}
function parseFlacTags(buf: Uint8Array, out: ParsedTags): boolean {
    if (buf.length < 8 || bytesToLatin1(buf, 0, 4) !== 'fLaC') return false;
    let pos = 4;
    while (pos + 4 <= buf.length) {
        const header = buf[pos];
        const isLast = (header & 0x80) !== 0;
        const type = header & 0x7f;
        const len = (buf[pos+1] << 16) | (buf[pos+2] << 8) | buf[pos+3];
        const body = buf.subarray(pos + 4, Math.min(pos + 4 + len, buf.length));
        pos += 4 + len;
        if (type === 4 && body.length > 8) {
            let p = 0;
            const rd32le = () => { const v = (body[p] | (body[p+1] << 8) | (body[p+2] << 16) | (body[p+3] << 24)) >>> 0; p += 4; return v; };
            const vendorLen = rd32le(); p += vendorLen;
            const count = rd32le();
            for (let i = 0; i < count && p + 4 <= body.length; i++) {
                const cl = rd32le();
                const kv = bytesToUtf8(body, p, cl); p += cl;
                const eq = kv.indexOf('=');
                if (eq < 0) continue;
                if (kv.slice(0, eq).toUpperCase() === 'GENRE' && !out.genre) out.genre = cleanGenre(kv.slice(eq + 1));
            }
        }
        if (isLast) break;
    }
    return true;
}
function m4aAtom(buf: Uint8Array, fourcc: string): Uint8Array | null {
    const n = [fourcc.charCodeAt(0) & 0xFF, fourcc.charCodeAt(1) & 0xFF, fourcc.charCodeAt(2) & 0xFF, fourcc.charCodeAt(3) & 0xFF];
    for (let i = 0; i + 24 <= buf.length; i++) {
        if (buf[i] !== n[0] || buf[i+1] !== n[1] || buf[i+2] !== n[2] || buf[i+3] !== n[3]) continue;
        if (!(buf[i+8] === 0x64 && buf[i+9] === 0x61 && buf[i+10] === 0x74 && buf[i+11] === 0x61)) continue;
        const dsize = be32(buf, i + 4);
        const vlen = dsize - 16;
        if (dsize < 16 || vlen <= 0 || i + 20 + vlen > buf.length) continue;
        return buf.subarray(i + 20, i + 20 + vlen);
    }
    return null;
}
function parseM4aTags(buf: Uint8Array, out: ParsedTags): boolean {
    if (!out.genre) {
        const g = m4aAtom(buf, 'gnre');
        if (g && g.length >= 2) { const idx = ((g[0] << 8) | g[1]) - 1; if (idx >= 0 && idx < ID3_GENRES.length) out.genre = ID3_GENRES[idx]; }
    }
    if (!out.genre) {
        const t = m4aAtom(buf, '\u00A9gen');
        if (t) { const s = bytesToUtf8(t, 0, t.length).trim(); if (s) out.genre = cleanGenre(s); }
    }
    return true;
}
async function extractTags(abs: string): Promise<ParsedTags | null> {
    const buf = await fsReadHead(abs, 2 << 20);
    if (!buf || buf.length < 16) return null;
    const out: ParsedTags = {};
    const isId3 = buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33;
    const isFlac = bytesToLatin1(buf, 0, 4) === 'fLaC';
    if (isId3) {
        parseId3(buf, out);
        if (!out.genre) {
            const fl = findSeq(buf, 'fLaC', 10);
            if (fl >= 0) parseFlacTags(buf.subarray(fl), out);
        }
    } else if (isFlac) {
        parseFlacTags(buf, out);
    } else {
        parseM4aTags(buf, out);
    }
    return out;
}

// ---------- 后台 genre 扫描（节流） ----------
let _scanRunning = false;
let _scanDone = false;
let _scanProgress = 0;
function scanStatus(): any { return { running: _scanRunning, done: _scanDone, scanned: _scanProgress }; }
async function runTagScan(): Promise<void> {
    if (_scanRunning) return;
    _scanRunning = true;
    try {
        const root = await resolveFsRoot();
        if (!root) { songloft.log.warn('[scan] 库根目录不可读，tag 扫描跳过（见 /rest/_diag）'); return; }
        const songs = await getAllSongs(true);
        if (_tagGenres === null) _tagGenres = await readJSON<Record<string, string>>('tag_genres', {});
        let hits = 0, checked = 0;
        _scanProgress = 0;
        for (const s of songs) {
            _scanProgress++;
            const key = String(s.id);
            if (s.genre) { _tagGenres[key] = s.genre; continue; }
            if (_tagGenres[key] !== undefined) continue;
            const abs = joinFs(s.realPath || '');
            if (!abs) { _tagGenres[key] = ''; continue; }
            try {
                const tags = await extractTags(abs);
                const g = (tags?.genre || '').trim();
                _tagGenres[key] = g;
                if (g) { s.genre = g; hits++; }
            } catch { _tagGenres[key] = ''; }
            checked++;
            if (checked % 5 === 0) await new Promise(r => setTimeout(r, 30));
            if (_scanProgress % 200 === 0) {
                songloft.log.info(`[scan] ${_scanProgress}/${songs.length} genre命中=${hits}`);
                await writeJSON('tag_genres', _tagGenres);
            }
        }
        await writeJSON('tag_genres', _tagGenres);
        _scanDone = true;
        songloft.log.info(`[scan] 完成：共${songs.length}，genre命中${hits}`);
    } catch (e: any) {
        songloft.log.warn('[scan] 异常: ' + (e?.message || e));
    } finally {
        _scanRunning = false;
    }
}
function kickTagScan(): void {
    if (_scanRunning || _scanDone) return;
    runTagScan().catch(() => {});
}

function msToLrcTime(ms: number): string {
    const m = Math.floor(ms / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    const f = Math.floor((ms % 1000) / 10);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(f).padStart(2, '0')}`;
}
/**
 * ★ 宿主歌词 JSON 形状自适应提取：
 * ① 纯字符串 / 包裹对象 {lyrics|lyric|value|text|content|data|lrc: ...}
 * ② 结构化行 {lines|line|lrcLines|lyricLines: [{start|time, value|text|content}]}
 *    —— 无时间戳行还原为纯文本，有毫秒时间戳行还原为 [mm:ss.xx] LRC 行
 */
function extractLrcText(node: any, depth = 0): string | null {
    if (node === null || node === undefined || depth > 6) return null;
    if (typeof node === 'string') return node.trim() || null;
    if (Array.isArray(node)) {
        const parts: string[] = [];
        for (const it of node) { const t = extractLrcText(it, depth + 1); if (t) parts.push(t); }
        return parts.length ? parts.join('\n') : null;
    }
    if (typeof node === 'object') {
        for (const k of ['lines', 'line', 'lrcLines', 'lyricLines']) {
            const arr = (node as any)[k];
            if (Array.isArray(arr) && arr.length) {
                const rows: string[] = [];
                for (const it of arr) {
                    if (typeof it === 'string') { if (it.trim()) rows.push(it); continue; }
                    if (!it || typeof it !== 'object') continue;
                    const txt = it.value ?? it.text ?? it.content ?? it.lyric ?? '';
                    if (!String(txt).trim()) continue;
                    const st = it.start ?? it.startTime ?? it.time;
                    const ms = Number(st);
                    rows.push(Number.isFinite(ms) && ms >= 0 ? `[${msToLrcTime(ms)}]${txt}` : String(txt));
                }
                if (rows.length) return rows.join('\n');
            }
        }
        for (const k of ['lyrics', 'lyric', 'value', 'text', 'content', 'data', 'lrc']) {
            if ((node as any)[k] !== undefined) {
                const t = extractLrcText((node as any)[k], depth + 1);
                if (t) return t;
            }
        }
    }
    return null;
}

// ---------- 歌词（宿主端点；404=宿主无词，规范返回空） ----------
function parseLrc(text: string): { synced: boolean; lines: Array<{ start: number | null; value: string }> } {
    const timeRe = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
    let anyTime = false;
    const out: Array<{ start: number | null; value: string }> = [];
    for (const raw of text.split(/\r?\n/)) {
        const times: number[] = [];
        let m: RegExpExecArray | null;
        timeRe.lastIndex = 0;
        while ((m = timeRe.exec(raw))) {
            const min = parseInt(m[1], 10), sec = parseInt(m[2], 10);
            const fr = m[3] ?? '0';
            const frac = parseInt(fr, 10) / Math.pow(10, fr.length);
            times.push(Math.round((min * 60 + sec + frac) * 1000));
            anyTime = true;
        }
        const value = raw.replace(/\[[^\]]*\]/g, '').trim();
        if (times.length === 0) {
            if (value && !/^(ti|ar|al|by|offset|re|ve|au)\s*:/i.test(raw.trim())) out.push({ start: null, value });
        } else {
            for (const t of times) out.push({ start: t, value });
        }
    }
    out.sort((a, b) => (a.start ?? 2147483647) - (b.start ?? 2147483647));
    return { synced: anyTime && out.some(l => l.start !== null), lines: out };
}
async function getSongLyrics(songId: number): Promise<string | null> {
    try {
        const txt = await hostText(`/api/v1/songs/${songId}/lyric`);
        if (txt) {
            const s0 = txt.trim();
            let lrc: string | null = null;
            if (s0.startsWith('{') || s0.startsWith('[')) {
                try { lrc = extractLrcText(JSON.parse(s0)); } catch { lrc = s0; }
            } else lrc = s0;

            if (lrc && lrc.trim()) return lrc.trim();
        }
    } catch {}
    return null;
}

// ============================================================
// 10. 鉴权（密码内存缓存）
// ============================================================
const _pwdCache = new Map<string, { pwd: string; ts: number }>();
const PWD_TTL = 5 * 60 * 1000;
async function getStoredPassword(username: string): Promise<string | undefined> {
    const c = _pwdCache.get(username);
    if (c && Date.now() - c.ts < PWD_TTL) return c.pwd;
    const byUser = await kvGet(`user_pass_${username}`);
    if (typeof byUser === 'string' && byUser) { _pwdCache.set(username, { pwd: byUser, ts: Date.now() }); return byUser; }
    const globalPwd = await kvGet('subsonic_password');
    if (typeof globalPwd === 'string' && globalPwd) { _pwdCache.set(username, { pwd: globalPwd, ts: Date.now() }); return globalPwd; }
    return undefined;
}
type AuthResult = { ok: true; userId: string } | { ok: false; code: number; message: string };
async function authenticate(req: HTTPRequest): Promise<AuthResult> {
    const q = getParams(req);
    const username = pval(q, 'u') ?? 'admin';
    const token = pval(q, 't');
    const salt = pval(q, 's');
    const apiKey = pval(q, 'apiKey');
    let plainPwd = pval(q, 'p');
    if (apiKey) {
        const uid = await kvGet(`api_key_${apiKey}`);
        if (uid) return { ok: true, userId: String(uid) };
        return { ok: false, code: ErrorCode.WRONG_CRED, message: 'Invalid API key' };
    }
    if (token && salt) {
        const pwd = await getStoredPassword(username);
        if (!pwd) return { ok: false, code: ErrorCode.WRONG_CRED, message: 'Server password not configured. Call /rest/_setupPassword?p=<pwd> first.' };
        if (String(token).toLowerCase() === md5(`${pwd}${salt}`).toLowerCase()) return { ok: true, userId: username };
        return { ok: false, code: ErrorCode.WRONG_CRED, message: 'Wrong username or password' };
    }
    if (plainPwd) {
        if (plainPwd.startsWith('enc:')) {
            try { plainPwd = decodeURIComponent(plainPwd.slice(4).replace(/(..)/g, (_m, h) => '%' + h)); } catch {}
        }
        const pwd = await getStoredPassword(username);
        if (!pwd) return { ok: false, code: ErrorCode.WRONG_CRED, message: 'Server password not configured. Call /rest/_setupPassword?p=<pwd> first.' };
        if (plainPwd === pwd) return { ok: true, userId: username };
        return { ok: false, code: ErrorCode.WRONG_CRED, message: 'Wrong username or password' };
    }
    return { ok: false, code: ErrorCode.MISSING_PARAM, message: 'Missing authentication credentials' };
}
function authError(req: HTTPRequest, r: AuthResult & { ok: false }): HTTPResponse {
    return respondError(req, r.code, r.message);
}

// ============================================================
// 11. 端点处理器
// ============================================================
async function handlePing(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    return respond(req, {});
}
async function handleGetLicense(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    return respond(req, { license: { valid: true, email: `${auth.userId}@songloft.local`, licenseExpires: '2099-12-31T23:59:59Z' } });
}
async function handleGetOpenSubsonicExtensions(req: HTTPRequest): Promise<HTTPResponse> {
    // ★ 规范要求此端点公开可访问（无需鉴权），不要 authenticate
    // ★ versions 合规格式：JSON → int 数组 [1]；XML → 逗号分隔字符串属性 versions="1"
    const f = (pval(getParams(req), 'f') || 'xml').toLowerCase();
    const v = f === 'json' ? [1] : '1';
    return respond(req, { openSubsonicExtensions: [
        { name: 'formPost', versions: v },
        { name: 'songLyrics', versions: v },
    ] });
}

async function handleGetMusicFolders(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    return respond(req, { musicFolders: { musicFolder: [{ id: '1', name: 'Music Library' }] } });
}
async function handleGetIndexes(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    kickTagScan();
    try {
        const idx = await getIndex();
        const idxMap: Record<string, any[]> = {};
        for (const [name, art] of idx.artists) {
            const ch = (name[0] || '#').toUpperCase();
            (idxMap[ch] ||= []).push({ id: `art-${songTitleHash(name)}`, name, albumCount: art.albums.size });
        }
        return respond(req, {
            indexes: { lastModified: Date.now(), ignoredArticles: 'The El La Los Las Le Les',
                       index: Object.keys(idxMap).sort().map(n => ({ name: n, artist: idxMap[n] })) },
        });
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleGetMusicDirectory(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const missing = requireParam(req, ['id']);
    if (missing) return respondError(req, ErrorCode.MISSING_PARAM, `Missing parameter: ${missing}`);
    try {
        const dirId = String(pval(getParams(req), 'id'));
        const idx = await getIndex();
        if (dirId.startsWith('art-')) {
            const aName = idx.artistByHash.get(dirId.slice(4));
            if (!aName) return respondError(req, ErrorCode.NOT_FOUND, 'Artist not found');
            const art = idx.artists.get(aName)!;
            return respond(req, {
                directory: {
                    id: dirId, name: aName, parent: 'root',
                    child: [...art.albums.values()].map(al => ({ ...albumEntryOf(aName, al), isDir: true, parent: dirId })),
                },
            });
        }
        if (dirId.startsWith('alb-')) {
            const al = idx.albumByHash.get(dirId.slice(4));
            if (!al) return respondError(req, ErrorCode.NOT_FOUND, 'Album not found');
            return respond(req, {
                directory: {
                    id: dirId, name: al.name, parent: `art-${songTitleHash(al.artist)}`,
                    child: al.songs.map(s => songEntry(s, dirId)),
                },
            });
        }
        return respondError(req, ErrorCode.NOT_FOUND, 'Directory not found');
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleGetGenres(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    kickTagScan();
    try {
        const songs = await getAllSongs();
        const genres = new Map<string, { songCount: number; albumCount: Set<string> }>();
        for (const s of songs) {
            const g = s.genre || 'Unknown';
            if (!genres.has(g)) genres.set(g, { songCount: 0, albumCount: new Set() });
            genres.get(g)!.songCount++;
            if (s.album) genres.get(g)!.albumCount.add(s.album);
        }
        const list = [...genres.entries()].map(([name, v]) => ({ value: name, songCount: v.songCount, albumCount: v.albumCount.size }));
        list.sort((a, b) => b.songCount - a.songCount);
        return respond(req, { genres: { genre: list } });
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleGetArtists(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    kickTagScan();
    try {
        const idx = await getIndex();
        const idxMap: Record<string, any[]> = {};
        for (const [name, art] of idx.artists) {
            const ch = (name[0] || '#').toUpperCase();
            const first = [...art.albums.values()][0];
            (idxMap[ch] ||= []).push({
                id: `art-${songTitleHash(name)}`, name, albumCount: art.albums.size,
                coverArt: first && first.songs.length ? String(first.songs[0].id) : undefined,
            });
        }
        return respond(req, {
            artists: { ignoredArticles: 'The El La Los Las Le Les',
                       index: Object.keys(idxMap).sort().map(n => ({ name: n, artist: idxMap[n] })) },
        });
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleGetArtist(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const missing = requireParam(req, ['id']);
    if (missing) return respondError(req, ErrorCode.MISSING_PARAM, `Missing parameter: ${missing}`);
    try {
        const id = String(pval(getParams(req), 'id'));
        if (!id.startsWith('art-')) return respondError(req, ErrorCode.NOT_FOUND, 'Artist not found');
        const idx = await getIndex();
        const aName = idx.artistByHash.get(id.slice(4));
        if (!aName) return respondError(req, ErrorCode.NOT_FOUND, 'Artist not found');
        const art = idx.artists.get(aName)!;
        return respond(req, {
            artist: { id, name: aName, albumCount: art.albums.size,
                      album: [...art.albums.values()].map(al => albumEntryOf(aName, al)) },
        });
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleGetAlbum(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const missing = requireParam(req, ['id']);
    if (missing) return respondError(req, ErrorCode.MISSING_PARAM, `Missing parameter: ${missing}`);
    try {
        const id = String(pval(getParams(req), 'id'));
        const idx = await getIndex();
        let al: AlbumRec | undefined;
        if (id.startsWith('alb-')) al = idx.albumByHash.get(id.slice(4));
        else {
            const s = await findSongById(id);
            if (s?.album) al = idx.albumByHash.get(songTitleHash((s.albumArtist || s.artist || '') + '|' + s.album));
        }
        if (!al) return respondError(req, ErrorCode.NOT_FOUND, 'Album not found');
        return respond(req, { album: { ...albumEntryOf(al.artist, al), song: al.songs.map(s => songEntry(s, id)) } });
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleGetSong(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const missing = requireParam(req, ['id']);
    if (missing) return respondError(req, ErrorCode.MISSING_PARAM, `Missing parameter: ${missing}`);
    try {
        const s = await findSongById(String(pval(getParams(req), 'id')));
        if (!s) return respondError(req, ErrorCode.NOT_FOUND, 'Song not found');
        return respond(req, { song: songEntry(s) });
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function albumListData(req: HTTPRequest): Promise<any> {
    const q = getParams(req);
    const type = String(pval(q, 'type') || 'alphabeticalByName');
    const size = toInt(pval(q, 'size'), 20);
    const offset = toInt(pval(q, 'offset'), 0);
    const idx = await getIndex();
    const list: any[] = [];
    for (const [aName, art] of idx.artists) {
        for (const al of art.albums.values()) list.push(albumEntryOf(aName, al));
    }
    switch (type) {
        case 'newest':               list.sort((a, b) => (b.year || 0) - (a.year || 0)); break;
        case 'alphabeticalByArtist': list.sort((a, b) => String(a.artist).localeCompare(String(b.artist))); break;
        case 'byYear':               list.sort((a, b) => (a.year || 0) - (b.year || 0)); break;
        case 'random':               list.sort(() => Math.random() - 0.5); break;
        default:                     list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    }
    const byGenre = pval(q, 'genre');
    const filtered = byGenre ? list.filter(a => (a.genre || 'Unknown') === byGenre) : list;
    return { albumList2: { album: filtered.slice(offset, offset + size) } };
}
async function handleGetAlbumList2(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    kickTagScan();
    try { return respond(req, await albumListData(req)); }
    catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleGetAlbumList(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    kickTagScan();
    try {
        const data = await albumListData(req);
        data.albumList = data.albumList2; delete data.albumList2;
        return respond(req, data);
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleGetRandomSongs(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    try {
        const size = toInt(pval(getParams(req), 'size'), 10);
        const songs = await getAllSongs();
        const shuffled = [...songs].sort(() => Math.random() - 0.5).slice(0, size);
        return respond(req, { randomSongs: { song: shuffled.map(s => songEntry(s)) } });
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleGetSongsByGenre(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const missing = requireParam(req, ['genre']);
    if (missing) return respondError(req, ErrorCode.MISSING_PARAM, `Missing parameter: ${missing}`);
    kickTagScan();
    try {
        const genreParam = String(pval(getParams(req), 'genre'));
        const count = toInt(pval(getParams(req), 'count'), 20);
        const offset = toInt(pval(getParams(req), 'offset'), 0);
        const songs = (await getAllSongs()).filter(s => (s.genre || 'Unknown') === genreParam);
        return respond(req, { songsByGenre: { song: songs.slice(offset, offset + count).map(s => songEntry(s)) } });
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}

// ---------- 收藏 ----------
async function handleStar(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    try {
        const q = getParams(req);
        const st = await readJSON<any>('starred', { song: [], album: [], artist: [] });
        const now = new Date().toISOString();
        for (const id of pvals(q, 'id')) if (!st.song.find((x: any) => x.id === id)) st.song.push({ id, starred: now });
        for (const id of pvals(q, 'albumId')) if (!st.album.find((x: any) => x.id === id)) st.album.push({ id, starred: now });
        for (const id of pvals(q, 'artistId')) if (!st.artist.find((x: any) => x.id === id)) st.artist.push({ id, starred: now });
        await writeJSON('starred', st);
        return respond(req, {});
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleUnstar(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    try {
        const q = getParams(req);
        const st = await readJSON<any>('starred', { song: [], album: [], artist: [] });
        const remove = (arr: Array<{ id: string }>, ids: string[]) => arr.filter(x => !ids.includes(x.id));
        st.song = remove(st.song, pvals(q, 'id'));
        st.album = remove(st.album, pvals(q, 'albumId'));
        st.artist = remove(st.artist, pvals(q, 'artistId'));
        await writeJSON('starred', st);
        return respond(req, {});
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function starred2Data(req: HTTPRequest): Promise<any> {
    const st = await readJSON<any>('starred', { song: [], album: [], artist: [] });
    const idx = await getIndex();
    const songList: any[] = [];
    for (const item of st.song) {
        const s = await findSongById(item.id);
        if (s) songList.push({ ...songEntry(s), starred: item.starred });
    }
    const albumList: any[] = [];
    for (const item of st.album) {
        const hash = String(item.id).startsWith('alb-') ? String(item.id).slice(4) : String(item.id);
        const al = idx.albumByHash.get(hash);
        if (al) albumList.push({ ...albumEntryOf(al.artist, al), starred: item.starred });
    }
    const artistList: any[] = [];
    for (const item of st.artist) {
        const hash = String(item.id).startsWith('art-') ? String(item.id).slice(4) : String(item.id);
        const aName = idx.artistByHash.get(hash);
        if (aName) {
            const art = idx.artists.get(aName)!;
            const first = [...art.albums.values()][0];
            artistList.push({ id: `art-${hash}`, name: aName, albumCount: art.albums.size, starred: item.starred,
                              coverArt: first && first.songs.length ? String(first.songs[0].id) : undefined });
        }
    }
    return { starred2: { artist: artistList, album: albumList, song: songList } };
}
async function handleGetStarred2(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    try { return respond(req, await starred2Data(req)); }
    catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleGetStarred(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    try {
        const data = await starred2Data(req);
        data.starred = data.starred2; delete data.starred2;
        return respond(req, data);
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}

// ---------- 信息类 ----------
async function handleGetArtistInfo2(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    return respond(req, { artistInfo2: { biography: '', musicBrainzId: '', lastFmUrl: '', similarArtist: [] } });
}
async function handleGetArtistInfo(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    return respond(req, { artistInfo: { biography: '', musicBrainzId: '', lastFmUrl: '', similarArtist: [] } });
}
async function handleGetSimilarSongs2(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    return respond(req, { similarSongs2: { song: [] } });
}
async function handleGetSimilarSongs(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    return respond(req, { similarSongs: { song: [] } });
}
async function handleGetTopSongs(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    try {
        const artist = String(pval(getParams(req), 'artist') || '');
        const count = toInt(pval(getParams(req), 'count'), 20);
        const songs = (await getAllSongs()).filter(s => s.artist === artist);
        return respond(req, { topSongs: { song: songs.slice(0, count).map(s => songEntry(s)) } });
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleGetAlbumInfo2(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    return respond(req, { albumInfo: { notes: '', musicBrainzId: '' } });
}

// ---------- 播放列表（bridge + 30s 缓存） ----------
const _plCache = new Map<string, { ts: number; data: any }>();
const PL_TTL = 30000;
async function handleGetPlaylists(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    try {
        const pls = unwrapList(await songloft.playlists.list());
        return respond(req, {
            playlists: { playlist: pls.map((p: any) => ({
                id: String(pick(p, ['id', 'playlist_id', 'playlistId']) ?? ''),
                name: pick(p, ['name', 'playlist_name', 'title']) || 'Untitled',
                songCount: toInt(pick(p, ['song_count', 'songCount', 'count']), 0),
                duration: 0, public: false, owner: auth.userId,
                created: String(pick(p, ['created_at', 'createdAt', 'create_time']) || '2000-01-01T00:00:00.000Z'),
                changed: String(pick(p, ['updated_at', 'updatedAt', 'created_at', 'createdAt']) || '2000-01-01T00:00:00.000Z'),
            })) },
        });
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function playlistData(id: number, userId: string): Promise<any> {
    const key = String(id);
    const cached = _plCache.get(key);
    if (cached && Date.now() - cached.ts < PL_TTL) return cached.data;
    const pl: any = await songloft.playlists.getById(id);
    if (!pl) throw new Error('Playlist not found');
    const songs = unwrapList(await songloft.playlists.getSongs(id)).map(normalizeSong).filter(Boolean);
    const data = {
        playlist: {
            id: key,
            name: pick(pl, ['name', 'playlist_name', 'title']) || 'Playlist',
            songCount: songs.length,
            duration: songs.reduce((a: number, s: any) => a + (s.duration || 0), 0),
            public: false, owner: userId,
            created: String(pick(pl, ['created_at', 'createdAt']) || '2000-01-01T00:00:00.000Z'),
            changed: String(pick(pl, ['updated_at', 'updatedAt', 'created_at', 'createdAt']) || '2000-01-01T00:00:00.000Z'),
            entry: songs.map(s => songEntry(s)),
        },
    };
    _plCache.set(key, { ts: Date.now(), data });
    return data;
}
async function handleGetPlaylist(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const missing = requireParam(req, ['id']);
    if (missing) return respondError(req, ErrorCode.MISSING_PARAM, `Missing parameter: ${missing}`);
    try {
        const id = toInt(pval(getParams(req), 'id'), -1);
        return respond(req, await playlistData(id, auth.userId));
    } catch (e: any) {
        if (String(e?.message || e).includes('not found')) return respondError(req, ErrorCode.NOT_FOUND, 'Playlist not found');
        return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown');
    }
}
async function handleCreatePlaylist(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    try {
        const q = getParams(req);
        const name = pval(q, 'name');
        if (!name) return respondError(req, ErrorCode.MISSING_PARAM, 'Missing parameter: name');
        const songIds = pvals(q, 'songId').map(x => toInt(x, -1)).filter(x => x > 0);
        let pl: any;
        try { pl = await songloft.playlists.create({ name, songIds }); }
        catch { pl = await songloft.playlists.create(name); }
        _plCache.clear();
        return respond(req, {
            playlist: {
                id: String(pick(pl, ['id', 'playlist_id']) ?? ''),
                name: pick(pl, ['name']) || name,
                songCount: toInt(pick(pl, ['song_count', 'songCount']), songIds.length),
                duration: 0, public: false, owner: auth.userId,
                created: new Date().toISOString(), changed: new Date().toISOString(),
            },
        });
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleUpdatePlaylist(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const missing = requireParam(req, ['playlistId']);
    if (missing) return respondError(req, ErrorCode.MISSING_PARAM, `Missing parameter: ${missing}`);
    try {
        const q = getParams(req);
        const plId = toInt(pval(q, 'playlistId'), -1);
        const addIds = pvals(q, 'songIdToAdd').map(x => toInt(x, -1)).filter(x => x > 0);
        if (addIds.length && typeof (songloft.playlists as any).addSongs === 'function') {
            await songloft.playlists.addSongs(plId, addIds);
        }
        const removeIdx = pvals(q, 'songIndexToRemove').map(x => toInt(x, -1)).filter(x => x >= 0);
        if (removeIdx.length && typeof (songloft.playlists as any).removeSongs === 'function') {
            await songloft.playlists.removeSongs(plId, removeIdx);
        }
        const newName = pval(q, 'name');
        if (newName && typeof (songloft.playlists as any).update === 'function') {
            await songloft.playlists.update(plId, { name: newName });
        }
        _plCache.clear();
        return respond(req, {});
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleDeletePlaylist(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const missing = requireParam(req, ['id']);
    if (missing) return respondError(req, ErrorCode.MISSING_PARAM, `Missing parameter: ${missing}`);
    try {
        await songloft.playlists.delete(toInt(pval(getParams(req), 'id'), -1));
        _plCache.clear();
        return respond(req, {});
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}

// ---------- 播放队列 / 书签（KV 本地） ----------
async function handleSavePlayQueue(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    try {
        const q = getParams(req);
        await writeJSON(`playqueue_${auth.userId}`, {
            entryIds: pvals(q, 'id'), current: pval(q, 'current'),
            position: toInt(pval(q, 'position'), 0),
            changed: new Date().toISOString(), changedBy: pval(q, 'c') || 'subsonic-client',
        });
        return respond(req, {});
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleGetPlayQueue(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    try {
        const pq = await readJSON<any>(`playqueue_${auth.userId}`, null);
        if (!pq || !pq.entryIds?.length) return respond(req, {});
        const entries: any[] = [];
        for (const id of pq.entryIds) {
            const s = await findSongById(String(id));
            if (s) entries.push(songEntry(s));
        }
        return respond(req, {
            playQueue: { current: pq.current, position: pq.position || 0, username: auth.userId,
                         changed: pq.changed, changedBy: pq.changedBy, entry: entries },
        });
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleGetBookmarks(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    try {
        const bm = await readJSON<Record<string, any>>('bookmarks', {});
        const list: any[] = [];
        for (const [songId, b] of Object.entries(bm)) {
            const s = await findSongById(songId);
            if (s) list.push({
                position: b.position || 0, username: auth.userId, comment: b.comment || '',
                created: b.created || '2000-01-01T00:00:00.000Z', changed: b.changed || b.created || '2000-01-01T00:00:00.000Z',
                entry: songEntry(s),
            });
        }
        return respond(req, { bookmarks: { bookmark: list } });
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleCreateBookmark(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const missing = requireParam(req, ['id', 'position']);
    if (missing) return respondError(req, ErrorCode.MISSING_PARAM, `Missing parameter: ${missing}`);
    try {
        const q = getParams(req);
        const bm = await readJSON<Record<string, any>>('bookmarks', {});
        bm[String(pval(q, 'id'))] = {
            position: toInt(pval(q, 'position'), 0), comment: pval(q, 'comment') || '',
            created: new Date().toISOString(), changed: new Date().toISOString(),
        };
        await writeJSON('bookmarks', bm);
        return respond(req, {});
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleDeleteBookmark(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const missing = requireParam(req, ['id']);
    if (missing) return respondError(req, ErrorCode.MISSING_PARAM, `Missing parameter: ${missing}`);
    try {
        const bm = await readJSON<Record<string, any>>('bookmarks', {});
        delete bm[String(pval(getParams(req), 'id'))];
        await writeJSON('bookmarks', bm);
        return respond(req, {});
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}

// ============================================================
// 封面 / 头像（★ 全链路 302，杜绝插件二进制 body——修复 1.3.9 getCoverArt 500）
// ============================================================
/** 解析 getCoverArt 的 id（数字 / alb- / art- / art-(数字) 兜底）→ 宿主歌曲 id */
async function resolveCoverSongId(idStr: string): Promise<number | null> {
    if (/^\d+$/.test(idStr)) return parseInt(idStr, 10);
    const idx = await getIndex();
    // ★ 兼容旧版双前缀格式：al-alb-<hash> / al-art-<hash> / ar-alb-... → 剥离 al-/ar- 前缀
    //   循环安全：alb-/art- 开头不剥；剥到空串自动停（while 条件不成立）
    let id = idStr;
    while (/^(al|ar)-/.test(id) && !/^(alb|art)-/.test(id)) id = id.slice(3);
    if (id.startsWith('alb-')) {
        const h = id.slice(4);
        const al = idx.albumByHash.get(h)
                ?? idx.albumByHashName.get(h)
                ?? idx.albumByHashRev.get(h);
        if (al && al.songs.length) return toInt(al.songs[0].id, NaN) || null;
        return null;
    }
    if (id.startsWith('art-')) {
        const aName = idx.artistByHash.get(id.slice(4));
        if (aName) {
            const art = idx.artists.get(aName)!;
            const first = [...art.albums.values()][0];
            if (first && first.songs.length) return toInt(first.songs[0].id, NaN) || null;
        }
        return null;
    }
    return null;   // 含旧缓存里的空 id（如日志中的 id="al-"）→ 404 占位图
}

/** 兜底 302 目标：库内第一首歌的封面（保证客户端拿到有效图片而非 500/破图） */
async function fallbackCoverSongId(): Promise<number | null> {
    const songs = await getAllSongs();
    return songs.length ? toInt(songs[0].id, NaN) || null : null;
}
async function handleGetCoverArt(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const missing = requireParam(req, ['id']);
    if (missing) return respondError(req, ErrorCode.MISSING_PARAM, `Missing parameter: ${missing}`);
    try {
        const q = getParams(req);
        const idStr = String(pval(q, 'id'));
        const size = pval(q, 'size') || undefined;
        // ★ 诊断：打印 id 原始值，确诊 1.3.9 本地缓存 id 的格式
        songloft.log.info(`[coverArt] id="${idStr}" size=${size || '-'} u=${pval(q, 'u') || '-'}`);

        const songId = await resolveCoverSongId(idStr);
        if (songId === null) return respondError(req, ErrorCode.NOT_FOUND, 'No cover available');
        // ★ 唯一出口：302 宿主 cover（size 透传，宿主支持则返回缩略图）
        const url = await hostResUrl(`/api/v1/songs/${songId}/cover`, size ? { size } : undefined);
        if (url) return redirect(url);
        return respondError(req, ErrorCode.NOT_FOUND, 'Cover unavailable');
    } catch (e: any) {
        songloft.log.warn('[coverArt] ' + (e?.message || e));
        return respondError(req, ErrorCode.NOT_FOUND, 'Cover unavailable');
    }
}
async function handleGetAvatar(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const songId = await fallbackCoverSongId();
    if (songId === null) return respondError(req, ErrorCode.NOT_FOUND, 'No avatar');
    const url = await hostResUrl(`/api/v1/songs/${songId}/cover`);
    if (url) return redirect(url);
    return respondError(req, ErrorCode.NOT_FOUND, 'No avatar');
}

// ============================================================
// 播放（★ 302 直连宿主 + format/maxBitRate 透传，改善 2.0 硬解识别）
// ============================================================
function parseRange(header: string, total: number): { start: number; end: number } | null {
    const m = header.match(/bytes=(\d*)-(\d*)/);
    if (!m) return null;
    let start = m[1] ? parseInt(m[1], 10) : 0;
    let end = m[2] ? parseInt(m[2], 10) : total - 1;
    if (isNaN(start)) start = 0;
    if (isNaN(end) || end >= total) end = total - 1;
    if (start > end || start >= total) return null;
    return { start, end };
}
async function handleStream(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const missing = requireParam(req, ['id']);
    if (missing) return respondError(req, ErrorCode.MISSING_PARAM, `Missing parameter: ${missing}`);
    try {
        const q = getParams(req);
        const s = await findSongById(String(pval(q, 'id')));
        if (!s) return respondError(req, ErrorCode.NOT_FOUND, 'Song not found');
        const sid = toInt(s.id, -1);
        // ① 首选：302 宿主 /play（透传 format/maxBitRate——宿主支持转码则改善硬解，不支持则忽略）
        if (await queryAuthOk()) {
            const extra: Record<string, string> = {};
            const fmt = pval(q, 'format');
            const mbr = pval(q, 'maxBitRate');
            if (fmt && fmt !== 'raw') extra.format = fmt;
            if (mbr && mbr !== '0') extra.maxBitRate = mbr;
            const url = await hostResUrl(`/api/v1/songs/${sid}/play`, Object.keys(extra).length ? extra : undefined);
            if (url) return redirect(url);
        }
        // ② 兜底：fs Range 直读
        const ct = s.suffix ? (AUDIO_MIME[String(s.suffix).toLowerCase()] || 'audio/mpeg') : 'audio/mpeg';
        const abs = joinFs(s.realPath || '');
        if (abs) {
            const hdrs: any = (req as any).headers || {};
            const rangeHdr: string | undefined = hdrs['Range'] || hdrs['range'];
            const fs = (songloft as any).fs;
            if (rangeHdr && fs && typeof fs.stat === 'function') {
                let total: number | null = null;
                try { const st = await fs.stat(abs); const n = Number(st?.size ?? st?.length ?? NaN); total = Number.isFinite(n) ? n : null; } catch {}
                if (total !== null && total > 0) {
                    const r = parseRange(rangeHdr, total);
                    if (r) {
                        let slice = await fsReadPartial(abs, r.start, r.end - r.start + 1);
                        if (!slice || !slice.length) {
                            const full = await fsRead(abs);
                            if (full) slice = full.subarray(r.start, r.end + 1);
                        }
                        if (slice && slice.length) {
                            return { statusCode: 206, headers: {
                                'Content-Type': ct, 'Content-Length': String(slice.length),
                                'Content-Range': `bytes ${r.start}-${r.start + slice.length - 1}/${total}`,
                                'Accept-Ranges': 'bytes' }, body: slice } as unknown as HTTPResponse;
                        }
                    }
                }
            }
            const full = await fsRead(abs);
            if (full && full.length) {
                return { statusCode: 200, headers: { 'Content-Type': ct, 'Content-Length': String(full.length), 'Accept-Ranges': 'bytes' }, body: full } as unknown as HTTPResponse;
            }
        }
        // ③ 远程歌曲
        if (s.type === 'remote') {
            try {
                const dl = await (songloft as any).songs?.download?.(sid);
                if (typeof dl === 'string' && /^https?:\/\//.test(dl)) return redirect(dl);
                if (dl && typeof dl === 'object' && typeof dl.url === 'string') return redirect(dl.url);
            } catch (e: any) { songloft.log.warn(`[stream] download: ${e?.message}`); }
        }
        return respondError(req, ErrorCode.NOT_FOUND, 'Stream unavailable');
    } catch (e: any) {
        songloft.log.error('[stream] error', e);
        return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown');
    }
}
async function handleDownload(req: HTTPRequest): Promise<HTTPResponse> { return handleStream(req); }

// ---------- 歌词（getLyrics 支持 id 精确匹配；getLyricsBySongId 按 OpenSubsonic 规范） ----------
async function handleGetLyrics(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const q = getParams(req);
    let artist = pval(q, 'artist') || '';
    let title = pval(q, 'title') || '';
    const idParam = pval(q, 'id');
    let value = '';
    try {
        let hit: any = undefined;
        if (idParam) {
            hit = await findSongById(idParam);          // ★ 1.3.9 带 id：精确匹配优先
            if (hit) { if (!title) title = hit.title || ''; if (!artist) artist = hit.artist || ''; }
        }
        if (!hit) {
            const songs = await getAllSongs();
            hit = songs.find(s =>
                (title ? (s.title || '').toLowerCase() === title.toLowerCase() : false) &&
                (artist ? (s.artist || '').toLowerCase() === artist.toLowerCase() : true))
                || songs.find(s => title && (s.title || '').toLowerCase() === title.toLowerCase());
        }
        if (hit) value = (await getSongLyrics(toInt(hit.id, -1))) || '';
    } catch {}
    return respond(req, { lyrics: { artist, title, value } });
}
async function handleGetLyricsBySongId(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const missing = requireParam(req, ['id']);
    if (missing) return respondError(req, ErrorCode.MISSING_PARAM, `Missing parameter: ${missing}`);
    try {
        const sid = toInt(pval(getParams(req), 'id'), -1);
        const s = await findSongById(String(sid));
        if (s) {
            const raw = await getSongLyrics(sid);
            if (raw) {
                const parsed = parseLrc(raw);
                const lines = parsed.lines.map((l: any) => l.start === null ? { value: l.value } : { start: l.start, value: l.value });
                return respond(req, {
                    lyricsList: { structuredLyrics: [{
                        lang: 'und', synced: parsed.synced, offset: 0,
                        displayArtist: s.artist || '', displayTitle: s.title || '',
                        line: lines,
                    }] },
                });
            }
        }
    } catch {}
    return respond(req, { lyricsList: { structuredLyrics: [] } });
}

// ---------- 搜索 ----------
async function search3Data(req: HTTPRequest): Promise<any> {
    const q = getParams(req);
    const query = String(pval(q, 'query') ?? '').trim();
    const artistCount = toInt(pval(q, 'artistCount'), 100);
    const albumCount = toInt(pval(q, 'albumCount'), 100);
    const songCount = toInt(pval(q, 'songCount'), 500);
    const artistOffset = toInt(pval(q, 'artistOffset'), 0);
    const albumOffset = toInt(pval(q, 'albumOffset'), 0);
    const songOffset = toInt(pval(q, 'songOffset'), 0);
    if (!query || query === '""' || query === "''") {
        const all = await getAllSongs();
        const idx = await getIndex();
        const artistList: any[] = [];
        for (const [name, art] of idx.artists) {
            artistList.push({ id: `art-${songTitleHash(name)}`, name, albumCount: art.albums.size });
        }
        const albumList: any[] = [];
        for (const [aName, art] of idx.artists) {
            for (const al of art.albums.values()) albumList.push(albumEntryOf(aName, al));
        }
        return { searchResult3: {
            artist: artistList.slice(artistOffset, artistOffset + artistCount),
            album:  albumList.slice(albumOffset, albumOffset + albumCount),
            song:   all.slice(songOffset, songOffset + songCount).map(s => songEntry(s)),
        } };
    }
    const needle = query.toLowerCase();
    let matched: any[] = [];
    try { matched = unwrapList(await (songloft as any).songs?.search?.(query)).map(normalizeSong).filter(Boolean); } catch {}
    if (!matched.length) {
        const all = await getAllSongs();
        matched = all.filter(s =>
            (s.title || '').toLowerCase().includes(needle) ||
            (s.artist || '').toLowerCase().includes(needle) ||
            (s.album || '').toLowerCase().includes(needle));
    }
    const artistSet = new Map<string, any>();
    const albumSet = new Map<string, any>();
    for (const s of matched) {
        const aName = s.albumArtist || s.artist;
        if (aName && aName.toLowerCase().includes(needle) && !artistSet.has(aName)) {
            artistSet.set(aName, { id: `art-${songTitleHash(aName)}`, name: aName });
        }
        if (s.album && s.album.toLowerCase().includes(needle)) {
            const key = (aName || '') + '|' + s.album;
            if (!albumSet.has(key)) {
                albumSet.set(key, {
                    id: `alb-${songTitleHash(key)}`, name: s.album, artist: aName,
                    artistId: aName ? `art-${songTitleHash(aName)}` : undefined,
                    songCount: 0, duration: 0, created: '2000-01-01T00:00:00.000Z',
                    year: s.year, genre: s.genre,
                });
            }
            const al = albumSet.get(key)!;
            al.songCount++; al.duration += s.duration || 0;
        }
    }
    return { searchResult3: {
        artist: [...artistSet.values()].slice(artistOffset, artistOffset + artistCount),
        album:  [...albumSet.values()].slice(albumOffset, albumOffset + albumCount),
        song:   matched.slice(songOffset, songOffset + songCount).map(s => songEntry(s)),
    } };
}
async function handleSearch3(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    try { return respond(req, await search3Data(req)); }
    catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}
async function handleSearch2(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    try {
        const data = await search3Data(req);
        data.searchResult2 = data.searchResult3; delete data.searchResult3;
        return respond(req, data);
    } catch (e: any) { return respondError(req, ErrorCode.GENERIC, e?.message || 'unknown'); }
}

// ---------- 标注 / 用户 / 扫描 ----------
async function handleScrobble(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const missing = requireParam(req, ['id']);
    if (missing) return respondError(req, ErrorCode.MISSING_PARAM, `Missing parameter: ${missing}`);
    return respond(req, {});
}
async function handleSetRating(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const missing = requireParam(req, ['id', 'rating']);
    if (missing) return respondError(req, ErrorCode.MISSING_PARAM, `Missing parameter: ${missing}`);
    return respond(req, {});
}
async function userObject(username: string): Promise<any> {
    return {
        username, email: `${username}@songloft.local`,
        scrobblingEnabled: true, adminRole: true, settingsRole: true,
        downloadRole: true, uploadRole: false, playlistRole: true, coverArtRole: true,
        commentRole: true, podcastRole: true, streamRole: true, jukeboxRole: false,
        shareRole: false, videoConversionRole: false, folder: ['1'],
    };
}
async function handleGetUser(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    return respond(req, { user: await userObject(auth.userId) });
}
async function handleGetUsers(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    return respond(req, { users: { user: [await userObject(auth.userId)] } });
}
async function handleGetScanStatus(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    const songs = await getAllSongs();
    return respond(req, { scanStatus: { scanning: _scanRunning, count: songs.length } });
}
async function handleStartScan(req: HTTPRequest): Promise<HTTPResponse> {
    const auth = await authenticate(req);
    if (!auth.ok) return authError(req, auth);
    kickTagScan();
    return respond(req, { scanStatus: { scanning: true, count: _songsCache?.length ?? 0 } });
}

// ---------- 空实现 ----------
function handleEmpty(name: string): (req: HTTPRequest) => Promise<HTTPResponse> {
    return async (req: HTTPRequest) => {
        const auth = await authenticate(req);
        if (!auth.ok) return authError(req, auth);
        const bodies: Record<string, any> = {
            internetRadioStations: { internetRadioStation: [] },
            podcasts: { channel: [] }, newPodcastEpisodes: { episode: [] },
            videos: { video: [] }, shares: { share: [] },
        };
        return respond(req, { [name]: bodies[name] ?? {} });
    };
}

// ============================================================
// 12. 管理与诊断
// ============================================================
async function handleSetupPassword(req: HTTPRequest): Promise<HTTPResponse> {
    const q = getParams(req);
    const pwd = pval(q, 'p');
    if (!pwd) {
        const h: any = (req as any).headers || {};
        const lower: any = {};
        for (const k of Object.keys(h)) lower[k.toLowerCase()] = h[k];
        const hp = lower['x-setup-password'];
        if (typeof hp === 'string' && hp) { await kvSet('subsonic_password', hp); _pwdCache.clear(); return respond(req, { setupPassword: 'ok' }); }
    }
    if (!pwd) return respondError(req, ErrorCode.MISSING_PARAM, 'Missing parameter: p');
    await kvSet('subsonic_password', pwd);
    _pwdCache.clear();
    return respond(req, { setupPassword: 'ok', length: pwd.length });
}
async function handleDiag(req: HTTPRequest): Promise<HTTPResponse> {
    const songs = await getAllSongs();
    const root = await resolveFsRoot();
    await queryAuthOk();
    try {
        const raw = await getSongLyrics(toInt(sample.id, -1));
        out.lyricsProbe = raw ? { ok: true, preview: raw.slice(0, 100) } : { ok: false };
    } catch { out.lyricsProbe = { ok: false }; }

    const out: any = {
        songCount: songs.length,
        dataSource: _dataSource,
        queryAuth: { ok: _queryAuth, probe: _queryAuthProbe,
                     streamMode: _queryAuth ? 'redirect(302宿主直连)' : 'fs(桥内直读)' },
        fs: { root, mode: _fsMode ?? null, probeLog: _fsProbeLog },
        scan: scanStatus(),
        genreHits: songs.filter(s => s.genre).length,
        coverMode: 'redirect(全302，无插件二进制body)',
        lyricsSource: 'host /api/v1/songs/{id}/lyric (404=宿主无词)',
    };
    const sample = songs[0];
    if (sample) {
        out.sampleSong = { id: sample.id, title: sample.title, artist: sample.artist, album: sample.album, genre: sample.genre };
        try { out.lyricsProbe = (await getSongLyrics(toInt(sample.id, -1))) ? { ok: true } : { ok: false }; } catch { out.lyricsProbe = { ok: false }; }
    }
    return jsonResponse({ diag: out });
}

// ═══════════════ §14 管理页后端 API(static/index.html 调用) ═══════════════
// 页面由宿主托管(static/index.html),首页点入自动带宿主 JWT;
// /admin/info 与 /admin/save 未列入 plugin.json 的 publicPaths,
// 由宿主 JWT 中间件统一拦截,插件端无需再做 token 校验。

const SET_KEY_USER = 'subsonic_username';
const SET_KEY_PASS = 'subsonic_password';

// 沿用已有的 kvGet/kvSet 封装;若封装缺失,改用 songloft.storage.get/set
async function getAuthUser(): Promise<string> {
    try { return (await kvGet(SET_KEY_USER)) || 'admin'; } catch { return 'admin'; }
}
async function getAuthPass(): Promise<string> {
    try { return (await kvGet(SET_KEY_PASS)) || ''; } catch { return ''; }
}
async function setAuthConfig(username: string, password: string): Promise<void> {
    await kvSet(SET_KEY_USER, username);
    await kvSet(SET_KEY_PASS, password);
}

function adminJson(obj: any, status = 200): HTTPResponse {
    return {
        statusCode: status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        body: JSON.stringify(obj),
    } as unknown as HTTPResponse;
}

function parseAdminBody(req: HTTPRequest): any {
    const raw: any = (req as any).body;
    if (!raw) return {};
    if (typeof raw === 'string') { try { return JSON.parse(raw); } catch { return {}; } }
    if (typeof raw === 'object' && typeof raw.byteLength === 'number') {
        try { return JSON.parse(new TextDecoder().decode(raw)); } catch { return {}; }
    }
    if (typeof raw === 'object') return raw;
    return {};
}

/** GET /admin/info —— 返回当前配置 + 客户端连接用的 REST 根地址 */
async function handleAdminInfo(): Promise<HTTPResponse> {
    try {
        const user = await getAuthUser();
        const pass = await getAuthPass();
        return adminJson({
            ok: true,
            configured: !!(user && pass),
            username: user || 'admin',
            // 客户端在音流里填的地址(不含密码,密码页面上不回显)
            restUrl: '/api/v1/jsplugin/subsonics/rest',
        });
    } catch (e: any) {
        return adminJson({ ok: false, error: e?.message || '读取配置失败' }, 500);
    }
}

/** POST /admin/save —— 保存用户名/密码 */
async function handleAdminSave(req: HTTPRequest): Promise<HTTPResponse> {
    try {
        const b = parseAdminBody(req);
        const username = String(b.username ?? '').trim();
        const newPassword = String(b.newPassword ?? '');
        if (!username && !newPassword) return adminJson({ ok: false, error: '没有需要修改的内容' });
        if (username.length > 64) return adminJson({ ok: false, error: '用户名过长(≤64)' });
        if (newPassword && newPassword.length < 4) return adminJson({ ok: false, error: '新密码至少 4 位' });

        const cur = await getAuthUser();
        const curPass = await getAuthPass();
        const finalUser = username || cur || 'admin';
        const finalPass = newPassword || curPass;
        if (!finalPass) return adminJson({ ok: false, error: '密码不能为空' });
        await setAuthConfig(finalUser, finalPass);
        songloft.log.info(`[admin] 账号已更新 user=${finalUser} ${newPassword ? '(密码已修改)' : '(密码未变)'}`);
        return adminJson({ ok: true, username: finalUser });
    } catch (e: any) {
        return adminJson({ ok: false, error: e?.message || '保存失败' }, 500);
    }
}

// ============================================================
// 13. 路由注册
// ============================================================
const router = createRouter();
const routes: Array<[string, (req: HTTPRequest) => Promise<HTTPResponse>]> = [
    ['/rest/ping', handlePing],
    ['/rest/getLicense', handleGetLicense],
    ['/rest/getOpenSubsonicExtensions', handleGetOpenSubsonicExtensions],
    ['/rest/getMusicFolders', handleGetMusicFolders],
    ['/rest/getIndexes', handleGetIndexes],
    ['/rest/getMusicDirectory', handleGetMusicDirectory],
    ['/rest/getGenres', handleGetGenres],
    ['/rest/getArtists', handleGetArtists],
    ['/rest/getArtist', handleGetArtist],
    ['/rest/getAlbum', handleGetAlbum],
    ['/rest/getSong', handleGetSong],
    ['/rest/getAlbumList', handleGetAlbumList],
    ['/rest/getAlbumList2', handleGetAlbumList2],
    ['/rest/getRandomSongs', handleGetRandomSongs],
    ['/rest/getSongsByGenre', handleGetSongsByGenre],
    ['/rest/getStarred', handleGetStarred],
    ['/rest/getStarred2', handleGetStarred2],
    ['/rest/search2', handleSearch2],
    ['/rest/search3', handleSearch3],
    ['/rest/getArtistInfo', handleGetArtistInfo],
    ['/rest/getArtistInfo2', handleGetArtistInfo2],
    ['/rest/getSimilarSongs', handleGetSimilarSongs],
    ['/rest/getSimilarSongs2', handleGetSimilarSongs2],
    ['/rest/getTopSongs', handleGetTopSongs],
    ['/rest/getAlbumInfo', handleGetAlbumInfo2],
    ['/rest/getAlbumInfo2', handleGetAlbumInfo2],
    ['/rest/getPlaylists', handleGetPlaylists],
    ['/rest/getPlaylist', handleGetPlaylist],
    ['/rest/createPlaylist', handleCreatePlaylist],
    ['/rest/updatePlaylist', handleUpdatePlaylist],
    ['/rest/deletePlaylist', handleDeletePlaylist],
    ['/rest/getPlayQueue', handleGetPlayQueue],
    ['/rest/savePlayQueue', handleSavePlayQueue],
    ['/rest/getBookmarks', handleGetBookmarks],
    ['/rest/createBookmark', handleCreateBookmark],
    ['/rest/deleteBookmark', handleDeleteBookmark],
    ['/rest/stream', handleStream],
    ['/rest/download', handleDownload],
    ['/rest/getCoverArt', handleGetCoverArt],
    ['/rest/getAvatar', handleGetAvatar],
    ['/rest/getLyrics', handleGetLyrics],
    ['/rest/getLyricsBySongId', handleGetLyricsBySongId],
    ['/rest/scrobble', handleScrobble],
    ['/rest/star', handleStar],
    ['/rest/unstar', handleUnstar],
    ['/rest/setRating', handleSetRating],
    ['/rest/getUser', handleGetUser],
    ['/rest/getUsers', handleGetUsers],
    ['/rest/getScanStatus', handleGetScanStatus],
    ['/rest/startScan', handleStartScan],
    ['/rest/getInternetRadioStations', handleEmpty('internetRadioStations')],
    ['/rest/getPodcasts', handleEmpty('podcasts')],
    ['/rest/getNewPodcastEpisodes', handleEmpty('newPodcastEpisodes')],
    ['/rest/getVideos', handleEmpty('videos')],
    ['/rest/getShares', handleEmpty('shares')],
];
for (const [path, handler] of routes) {
    router.get(path, handler);
    router.post(path, handler);
    router.get(path + '.view', handler);
    router.post(path + '.view', handler);
}
router.get('/rest/_setupPassword', handleSetupPassword);
router.post('/rest/_setupPassword', handleSetupPassword);
router.get('/rest/_diag', handleDiag);

// ============================================================
// 14. 生命周期 + 入口
// ============================================================
function onInit(): void {
    songloft.log.info('Subsonic API Adapter v1.16.1 [全302资源 + 格式协商 + 宿主直连] 已就绪');
    kvGet('subsonic_password').then(v => {
        if (!v) songloft.log.warn('[init] 密码未配置！请访问 /rest/_setupPassword?p=<密码>');
    }).catch(() => {});
    (async () => {
        try { await getAllSongs(true); } catch {}
        try { await resolveFsRoot(); } catch {}
        try { await queryAuthOk(); } catch {}
        kickTagScan();
    })();
}
function onDeinit(): void {
    songloft.log.info('Subsonic API Adapter 已卸载');
}
async function onHTTPRequest(req: HTTPRequest): Promise<HTTPResponse> {
    try {
        const params = getParams(req);
        (req as any).query = params;
        const fmt = pval(params, 'callback') ? 'jsonp' : (pval(params, 'f') || 'xml(默认)');
        songloft.log.info(`[http] ${req.method} ${req.path} params=[${Object.keys(params).join(',')}] fmt=${fmt}`);
        const p = String((req as any).path || '');
        if (p.includes('_setupPassword')) return await handleSetupPassword(req);
        if (p.includes('_diag')) return await handleDiag(req);
	if (p.includes('/admin/info')) return handleAdminInfo();
        if (p.includes('/admin/save')) return handleAdminSave(req);

        const res = await router.handle(req);
        if (!res) return respondError(req, ErrorCode.GENERIC, `Implement method: ${p}`);
        return res;
    } catch (e: any) {
        songloft.log.error('unhandled error', e);
        try {
            return respondError(req, ErrorCode.GENERIC, e?.message || 'internal error');
        } catch {
            return jsonResponse(buildResponse({ error: { code: ErrorCode.GENERIC, message: 'internal error' } }, 'failed'));
        }
    }
}
// @ts-expect-error
globalThis.onInit = onInit;
// @ts-expect-error
globalThis.onDeinit = onDeinit;
// @ts-expect-error
globalThis.onHTTPRequest = onHTTPRequest;
