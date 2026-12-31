import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(__dirname, '..', '小雅答答答.user.js');
const scriptSource = fs.readFileSync(SCRIPT_PATH, 'utf8');

function extractBracedBlock(source, startIdx) {
    assert.equal(source[startIdx], '{', 'Expected opening brace');
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;
    let inLineComment = false;
    let inBlockComment = false;
    let inRegex = false;
    let inRegexClass = false;
    let lastNonWs = '';
    for (let i = startIdx; i < source.length; i++) {
        const ch = source[i];
        const next = source[i + 1];
        if (inLineComment) {
            if (ch === '\n') inLineComment = false;
            continue;
        }
        if (inBlockComment) {
            if (ch === '*' && next === '/') {
                inBlockComment = false;
                i++;
            }
            continue;
        }
        if (inRegex) {
            if (ch === '\\') { i++; continue; }
            if (ch === '[') { inRegexClass = true; continue; }
            if (ch === ']') { inRegexClass = false; continue; }
            if (ch === '/' && !inRegexClass) { inRegex = false; lastNonWs = '/'; }
            continue;
        }
        if (inSingle) {
            if (ch === '\\') { i++; continue; }
            if (ch === "'") { inSingle = false; lastNonWs = "'"; }
            continue;
        }
        if (inDouble) {
            if (ch === '\\') { i++; continue; }
            if (ch === '"') { inDouble = false; lastNonWs = '"'; }
            continue;
        }
        if (inTemplate) {
            if (ch === '\\') { i++; continue; }
            if (ch === '`') { inTemplate = false; lastNonWs = '`'; }
            continue;
        }
        if (ch === '/' && next === '/') { inLineComment = true; i++; continue; }
        if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
        if (ch === '/' && '(=,[!&|?:;{}'.includes(lastNonWs)) { inRegex = true; continue; }
        if (ch === "'") { inSingle = true; continue; }
        if (ch === '"') { inDouble = true; continue; }
        if (ch === '`') { inTemplate = true; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) return source.slice(startIdx, i + 1);
        }
        if (!/\s/.test(ch)) lastNonWs = ch;
    }
    throw new Error('Unbalanced braces');
}

function extractBody(source, signature) {
    const idx = source.indexOf(signature);
    assert.notEqual(idx, -1, `Could not find ${signature}`);
    const openBrace = source.indexOf('{', idx + signature.length - 1);
    return extractBracedBlock(source, openBrace);
}

const isPrivateOrLoopbackIpv4Body = extractBody(scriptSource, 'function isPrivateOrLoopbackIpv4(octets)');
const parseIpv6GroupsBody = extractBody(scriptSource, 'function parseIpv6Groups(rawIpv6)');
const isPrivateOrLoopbackIpv6Body = extractBody(scriptSource, 'function isPrivateOrLoopbackIpv6(rawIpv6)');
const validateSafeExternalUrlBody = extractBody(scriptSource, 'function validateSafeExternalUrl(rawUrl, allowedHostSuffixes = null)');
const getAllowedMediaHostSuffixesBody = extractBody(scriptSource, 'function getAllowedMediaHostSuffixes()');
const gmFetchBody = extractBody(scriptSource, 'function gmFetch(url, onProgress)');
const attachVideoSttBody = extractBody(scriptSource, 'function attachVideoSttButtonListeners(container)');
const webDavClassBody = extractBody(scriptSource, 'class WebDavClient');
const fetchModelsDevApiBody = extractBody(scriptSource, 'async function fetchModelsDevApi()');

const URL_HELPERS_SRC = `
function isPrivateOrLoopbackIpv4(octets) ${isPrivateOrLoopbackIpv4Body}
function parseIpv6Groups(rawIpv6) ${parseIpv6GroupsBody}
function isPrivateOrLoopbackIpv6(rawIpv6) ${isPrivateOrLoopbackIpv6Body}
function validateSafeExternalUrl(rawUrl, allowedHostSuffixes = null) ${validateSafeExternalUrlBody}
function getAllowedMediaHostSuffixes() ${getAllowedMediaHostSuffixesBody}
`;

function createSandbox(overrides = {}) {
    const context = {
        URL,
        Array,
        Object,
        Number,
        String,
        Error,
        Promise,
        Date,
        JSON,
        btoa,
        console,
        window: {
            location: {
                hostname: 'course.ai-augmented.com',
                origin: 'https://course.ai-augmented.com'
            }
        },
        ...overrides
    };
    return vm.createContext(context);
}

test('Userscript metadata: removes @connect * and declares explicit connect allowlist', () => {
    const headerMatch = scriptSource.match(/\/\/ ==UserScript==[\s\S]*?\/\/ ==\/UserScript==/);
    assert.ok(headerMatch, 'Missing UserScript metadata header');
    const header = headerMatch[0];

    assert.equal(/\/\/\s*@connect\s+\*/.test(header), false, 'Metadata must not declare @connect *');

    const connectHosts = Array.from(header.matchAll(/\/\/\s*@connect\s+(\S+)/g), m => m[1]);
    assert.deepEqual(connectHosts, [
        'ai-augmented.com',
        'aliyuncs.com',
        'api.open.uc.cn',
        'page-souti.myquark.cn',
        'models.dev'
    ]);
});

test('Media URL cache: video_urls_* and audio_url_* are stored in MEDIA_URL_CACHE, not sessionStorage', () => {
    assert.ok(scriptSource.includes('const MEDIA_URL_CACHE = new Map();'), 'Expected MEDIA_URL_CACHE Map declaration');
    assert.equal(/sessionStorage\.(getItem|setItem)\([^)]*(video_urls_|audio_url_)/.test(scriptSource), false, 'Must not read/write video_urls_ or audio_url_ via sessionStorage');
    assert.equal(scriptSource.includes('_elementToImageBase64'), false, 'Unused _elementToImageBase64 method should be removed');
});

test('validateSafeExternalUrl: rejects non-HTTPS, loopback, private IP, local/internal, and non-allowlisted hosts', () => {
    const ctx = createSandbox();
    vm.runInContext(URL_HELPERS_SRC, ctx);
    const { validateSafeExternalUrl, getAllowedMediaHostSuffixes } = ctx;

    const disallowedUrls = [
        '',
        '   ',
        'not-a-url',
        '/relative/path.mp4',
        'http://www.ai-augmented.com/video.mp4',
        'http://127.0.0.1:8080/inert-marker.bin',
        'file:///etc/passwd',
        'javascript:alert(1)',
        'data:text/plain;base64,SGVsbG8=',
        'https://localhost/video.mp4',
        'https://sub.localhost/video.mp4',
        'https://localhost./video.mp4',
        'https://printer.local/video.mp4',
        'https://metadata.internal/latest',
        'https://127.0.0.1/video.mp4',
        'https://127.255.255.254/video.mp4',
        'https://10.0.0.1/video.mp4',
        'https://172.16.0.1/video.mp4',
        'https://172.31.255.255/video.mp4',
        'https://192.168.1.1/video.mp4',
        'https://169.254.169.254/latest/meta-data/',
        'https://0.0.0.0/video.mp4',
        'https://[::1]/video.mp4',
        'https://[0:0:0:0:0:0:0:1]/video.mp4',
        'https://[::]/video.mp4',
        'https://[fc00::1]/video.mp4',
        'https://[fd12:3456:789a::1]/video.mp4',
        'https://[fe80::1]/video.mp4',
        'https://[::ffff:127.0.0.1]/video.mp4',
        'https://[::ffff:10.0.0.1]/video.mp4',
        'https://[::ffff:192.168.1.10]/video.mp4',
    ];

    for (const badUrl of disallowedUrls) {
        assert.throws(
            () => validateSafeExternalUrl(badUrl),
            `Expected validateSafeExternalUrl to reject: ${badUrl}`
        );
    }

    const allowlist = getAllowedMediaHostSuffixes();
    const disallowedByAllowlist = [
        'https://evil.example.com/video.mp4',
        'https://evil-ai-augmented.com/video.mp4',
        'https://ai-augmented.com.evil.com/video.mp4',
        'https://evil-aliyuncs.com/video.mp4',
        'https://aliyuncs.com.attacker.net/video.mp4',
    ];
    for (const badUrl of disallowedByAllowlist) {
        assert.throws(
            () => validateSafeExternalUrl(badUrl, allowlist),
            `Expected allowlist to reject: ${badUrl}`
        );
    }

    const allowedUrls = [
        'https://course.ai-augmented.com/api/media/123.mp4',
        'https://www.ai-augmented.com/media/audio.mp3',
        'https://ai-augmented.com/media/audio.mp3',
        'https://vod.cn-shanghai.aliyuncs.com/clip.mp4?Signature=abc',
        'https://oss-cn-hangzhou.aliyuncs.com/bucket/audio.wav',
    ];
    for (const goodUrl of allowedUrls) {
        assert.equal(validateSafeExternalUrl(goodUrl, allowlist), new URL(goodUrl).href);
    }
});

test('gmFetch: rejects disallowed URLs before calling GM_xmlhttpRequest and sets anonymous: true for allowed URLs', async () => {
    const calls = [];
    const ctx = createSandbox({
        GM_xmlhttpRequest(opts) {
            calls.push(opts);
            opts.onload({ status: 200, response: new ArrayBuffer(4) });
        }
    });
    vm.runInContext(`${URL_HELPERS_SRC}\nfunction gmFetch(url, onProgress) ${gmFetchBody}`, ctx);

    await assert.rejects(
        () => ctx.gmFetch('http://127.0.0.1:9999/inert-marker.bin'),
        /不允许的协议|禁止访问/
    );
    await assert.rejects(
        () => ctx.gmFetch('https://127.0.0.1/inert-marker.bin'),
        /禁止访问/
    );
    await assert.rejects(
        () => ctx.gmFetch('https://attacker.example.com/payload.mp4'),
        /允许列表/
    );
    assert.equal(calls.length, 0, 'GM_xmlhttpRequest must not be called for rejected URLs');

    const buf = await ctx.gmFetch('https://vod.cn-shanghai.aliyuncs.com/course/clip.mp4');
    assert.equal(buf.byteLength, 4);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].anonymous, true, 'gmFetch must pass anonymous: true');
    assert.equal(calls[0].url, 'https://vod.cn-shanghai.aliyuncs.com/course/clip.mp4');
});

test('attachVideoSttButtonListeners: re-validates button.dataset.videoUrl before calling extractAndEncodeAudio', async () => {
    const notifications = [];
    let extractCalled = false;
    const button = {
        id: 'video-stt-btn-vid999',
        dataset: { videoUrl: 'http://127.0.0.1:9999/inert-marker.bin' },
        disabled: false,
        innerHTML: '',
        querySelector: () => ({ textContent: '' }),
        onclick: null
    };
    const container = {
        querySelectorAll: () => [button],
        querySelector: () => ({ innerHTML: '', appendChild() {}, style: {} })
    };
    const ctx = createSandbox({
        localStorage: { getItem: () => JSON.stringify({ sttEnabled: true }) },
        showNotification: (msg, opts) => notifications.push({ msg, opts }),
        extractAndEncodeAudio: async () => {
            extractCalled = true;
            return new Blob([]);
        },
        callSttApi: async () => 'ok'
    });
    vm.runInContext(`${URL_HELPERS_SRC}\nfunction attachVideoSttButtonListeners(container) ${attachVideoSttBody}`, ctx);

    ctx.attachVideoSttButtonListeners(container);
    assert.equal(typeof button.onclick, 'function');
    await button.onclick();

    assert.equal(extractCalled, false, 'extractAndEncodeAudio must not be called for tampered dataset.videoUrl');
    assert.equal(button.disabled, false, 'button should be re-enabled after rejection');
    assert.ok(notifications.some(n => n.opts?.type === 'error'), 'Expected error notification');
});

test('WebDavClient.request: validates https non-private URLs, allows custom domains, and sets anonymous: true', async () => {
    const calls = [];
    const ctx = createSandbox({
        GM_xmlhttpRequest(opts) {
            calls.push(opts);
            opts.onload({ status: 200, statusText: 'OK', responseText: '{}' });
        }
    });
    vm.runInContext(`${URL_HELPERS_SRC}\nclass WebDavClient ${webDavClassBody}\nglobalThis.WebDavClient = WebDavClient;`, ctx);

    const badHttpClient = new ctx.WebDavClient('http://dav.example.com/dav', 'u', 'p');
    await assert.rejects(() => badHttpClient.request('GET', 'test.json'), /仅允许 https:/);

    const badPrivateClient = new ctx.WebDavClient('https://192.168.1.50/dav', 'u', 'p');
    await assert.rejects(() => badPrivateClient.request('GET', 'test.json'), /私有 IPv4/);

    assert.equal(calls.length, 0);

    const goodClient = new ctx.WebDavClient('https://dav.jianguoyun.com/dav', 'user', 'pass');
    const res = await goodClient.request('GET', 'XiaoyaBackup/xiaoya_ai_profiles.json');
    assert.equal(res.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].anonymous, true, 'WebDavClient.request must pass anonymous: true');
    assert.equal(calls[0].headers.Authorization, 'Basic ' + btoa('user:pass'));
});

test('fetchModelsDevApi: passes anonymous: true to GM_xmlhttpRequest', async () => {
    const calls = [];
    const ctx = createSandbox({
        modelsDevCache: null,
        localStorage: {
            getItem: () => null,
            setItem: () => {}
        },
        GM_xmlhttpRequest(opts) {
            calls.push(opts);
            opts.onload({ status: 200, responseText: JSON.stringify({ openai: {} }) });
        }
    });
    vm.runInContext(`let modelsDevCache = null;\nasync function fetchModelsDevApi() ${fetchModelsDevApiBody}`, ctx);

    const data = await ctx.fetchModelsDevApi();
    assert.deepEqual(data, { openai: {} });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://models.dev/api.json');
    assert.equal(calls[0].anonymous, true, 'fetchModelsDevApi must pass anonymous: true');
});
