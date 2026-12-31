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

function extractLocalQrEncoderSrc() {
    const sig = 'const LocalQrEncoder = (() => {';
    const idx = scriptSource.indexOf(sig);
    assert.notEqual(idx, -1, 'Could not find LocalQrEncoder definition');
    const openBrace = scriptSource.indexOf('{', idx);
    const body = extractBracedBlock(scriptSource, openBrace);
    return `(() => ${body})()`;
}

function extractQuarkSearchManagerSrc() {
    const sig = 'const QuarkSearchManager = {';
    const idx = scriptSource.indexOf(sig);
    assert.notEqual(idx, -1, 'Could not find QuarkSearchManager definition');
    const openBrace = scriptSource.indexOf('{', idx);
    return extractBracedBlock(scriptSource, openBrace);
}

/**
 * Independent ISO/IEC 18004 QR matrix decoder (Level M, Byte mode) to verify
 * format bits, version bits, unmasking, de-interleaving, Reed-Solomon syndromes,
 * and exact UTF-8 payload round-trip.
 */
function decodeQrMatrixLevelM(qr) {
    const { size, modules } = qr;
    const version = (size - 17) / 4;
    assert.equal(Number.isInteger(version) && version >= 1 && version <= 40, true, 'Invalid QR matrix size');

    // 1. Read and verify both format info copies
    let fmt1 = 0;
    for (let i = 0; i <= 5; i++) fmt1 |= (modules[i][8] ? 1 : 0) << i;
    fmt1 |= (modules[7][8] ? 1 : 0) << 6;
    fmt1 |= (modules[8][8] ? 1 : 0) << 7;
    fmt1 |= (modules[8][7] ? 1 : 0) << 8;
    for (let i = 9; i < 15; i++) fmt1 |= (modules[8][14 - i] ? 1 : 0) << i;

    let fmt2 = 0;
    for (let i = 0; i < 8; i++) fmt2 |= (modules[8][size - 1 - i] ? 1 : 0) << i;
    for (let i = 8; i < 15; i++) fmt2 |= (modules[size - 15 + i][8] ? 1 : 0) << i;
    assert.equal(fmt1, fmt2, 'Format info copies must match');
    assert.equal(modules[size - 8][8], true, 'Dark module must be set');

    const unmaskedFmt = fmt1 ^ 0x5412;
    const fmtData = unmaskedFmt >>> 10;
    let fmtRem = fmtData;
    for (let i = 0; i < 10; i++) fmtRem = (fmtRem << 1) ^ ((fmtRem >>> 9) * 0x537);
    assert.equal(unmaskedFmt, (fmtData << 10) | fmtRem, 'Format info BCH check failed');

    const eclBits = fmtData >>> 3;
    const mask = fmtData & 7;
    assert.equal(eclBits, 0, 'Expected EC Level M (format bits 00)');

    // 2. Verify version info for versions >= 7
    if (version >= 7) {
        let v1 = 0;
        let v2 = 0;
        for (let i = 0; i < 18; i++) {
            const a = size - 11 + (i % 3);
            const b = Math.floor(i / 3);
            if (modules[b][a]) v1 |= 1 << i;
            if (modules[a][b]) v2 |= 1 << i;
        }
        assert.equal(v1, v2, 'Version info copies must match');
        let vRem = version;
        for (let i = 0; i < 12; i++) vRem = (vRem << 1) ^ ((vRem >>> 11) * 0x1F25);
        assert.equal(v1, (version << 12) | vRem, 'Version info BCH check failed');
    }

    // 3. Mark function modules
    const isFunction = Array.from({ length: size }, () => new Array(size).fill(false));
    const markRect = (x0, y0, w, h) => {
        for (let y = Math.max(0, y0); y < Math.min(size, y0 + h); y++) {
            for (let x = Math.max(0, x0); x < Math.min(size, x0 + w); x++) {
                isFunction[y][x] = true;
            }
        }
    };
    markRect(0, 0, 9, 9);
    markRect(size - 8, 0, 8, 9);
    markRect(0, size - 8, 9, 8);
    for (let i = 0; i < size; i++) {
        isFunction[6][i] = true;
        isFunction[i][6] = true;
    }
    if (version >= 2) {
        const numAlign = Math.floor(version / 7) + 2;
        const step = (version === 32) ? 26 : Math.ceil((version * 4 + 4) / (numAlign * 2 - 2)) * 2;
        const alignPos = [6];
        for (let pos = version * 4 + 10; alignPos.length < numAlign; pos -= step) alignPos.splice(1, 0, pos);
        for (let i = 0; i < alignPos.length; i++) {
            for (let j = 0; j < alignPos.length; j++) {
                if ((i === 0 && j === 0) || (i === 0 && j === alignPos.length - 1) || (i === alignPos.length - 1 && j === 0)) continue;
                markRect(alignPos[i] - 2, alignPos[j] - 2, 5, 5);
            }
        }
    }
    if (version >= 7) {
        markRect(size - 11, 0, 3, 6);
        markRect(0, size - 11, 6, 3);
    }

    // 4. Read and unmask codeword bits in zigzag order
    const maskBit = (x, y) => {
        switch (mask) {
            case 0: return (x + y) % 2 === 0;
            case 1: return y % 2 === 0;
            case 2: return x % 3 === 0;
            case 3: return (x + y) % 3 === 0;
            case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
            case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
            case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
            case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
            default: return false;
        }
    };

    const rawBits = [];
    for (let right = size - 1; right >= 1; right -= 2) {
        if (right === 6) right = 5;
        for (let vert = 0; vert < size; vert++) {
            for (let j = 0; j < 2; j++) {
                const x = right - j;
                const upward = ((right + 1) & 2) === 0;
                const y = upward ? size - 1 - vert : vert;
                if (!isFunction[y][x]) {
                    const bit = modules[y][x] !== maskBit(x, y) ? 1 : 0;
                    rawBits.push(bit);
                }
            }
        }
    }

    const totalCodewords = Math.floor(rawBits.length / 8);
    const codewords = [];
    for (let i = 0; i < totalCodewords; i++) {
        let byte = 0;
        for (let b = 0; b < 8; b++) byte = (byte << 1) | rawBits[i * 8 + b];
        codewords.push(byte);
    }

    // 5. De-interleave blocks and verify Reed-Solomon syndromes === 0 for every block
    const ECC_M = [
        -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
        26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28
    ];
    const BLOCKS_M = [
        -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
        17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49
    ];
    const numBlocks = BLOCKS_M[version];
    const eccLen = ECC_M[version];
    const numShortBlocks = numBlocks - (totalCodewords % numBlocks);
    const shortBlockLen = Math.floor(totalCodewords / numBlocks);
    const shortDataLen = shortBlockLen - eccLen;

    const dataBlocks = Array.from({ length: numBlocks }, () => []);
    const eccBlocks = Array.from({ length: numBlocks }, () => []);
    let idx = 0;
    for (let i = 0; i < shortDataLen; i++) {
        for (let b = 0; b < numBlocks; b++) dataBlocks[b].push(codewords[idx++]);
    }
    for (let b = numShortBlocks; b < numBlocks; b++) dataBlocks[b].push(codewords[idx++]);
    for (let i = 0; i < eccLen; i++) {
        for (let b = 0; b < numBlocks; b++) eccBlocks[b].push(codewords[idx++]);
    }

    const gfMul = (a, b) => {
        let p = 0;
        for (let i = 0; i < 8; i++) {
            if (b & 1) p ^= a;
            const hi = a & 0x80;
            a = (a << 1) & 0xFF;
            if (hi) a ^= 0x1D;
            b >>>= 1;
        }
        return p;
    };

    for (let b = 0; b < numBlocks; b++) {
        const block = dataBlocks[b].concat(eccBlocks[b]);
        let root = 1;
        for (let s = 0; s < eccLen; s++) {
            let val = 0;
            for (const cw of block) val = gfMul(val, root) ^ cw;
            assert.equal(val, 0, `Reed-Solomon syndrome ${s} non-zero in block ${b}`);
            root = gfMul(root, 2);
        }
    }

    // 6. Decode Byte mode payload
    const dataBytes = dataBlocks.flat();
    const dataBits = [];
    for (const byte of dataBytes) {
        for (let i = 7; i >= 0; i--) dataBits.push((byte >>> i) & 1);
    }
    let pos = 0;
    const readBits = (n) => {
        let v = 0;
        for (let i = 0; i < n; i++) v = (v << 1) | dataBits[pos++];
        return v;
    };
    const mode = readBits(4);
    assert.equal(mode, 0x4, 'Expected Byte mode (0100)');
    const len = readBits(version <= 9 ? 8 : 16);
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = readBits(8);
    return new TextDecoder().decode(out);
}

test('Regression: userscript must never reference api.qrserver.com', () => {
    assert.equal(/api\.qrserver\.com/i.test(scriptSource), false, 'Found forbidden api.qrserver.com reference');
    assert.equal(/create-qr-code/i.test(scriptSource), false, 'Found forbidden create-qr-code reference');
});

test('LocalQrEncoder: encodes and round-trip decodes short, medium, and Quark login URLs accurately', () => {
    const encoderSrc = extractLocalQrEncoderSrc();
    const LocalQrEncoder = vm.runInNewContext(encoderSrc, { TextEncoder, Uint8Array });

    const ucParams = 'uc_param_str=utkpddprfrlo&uc_biz_str=OPT%3ABACK_BTN_STYLE%400%7COPT%3ASAREA%400%7COPT%3AIMMERSIVE%401%7COPT%3AW_PAGE_REFRESH%401';
    const quarkUrl = `https://vt.quark.cn/blm/qk-souti-759/login??${ucParams}&token=INERT_QUARK_QR_TOKEN_MARKER_1234567890`;

    const samples = [
        'https://quark.cn',
        'https://vt.quark.cn/test?token=' + 'A'.repeat(100),
        quarkUrl,
        'https://example.com/utf8?q=小雅答答答'
    ];

    for (const sample of samples) {
        const qr = LocalQrEncoder.encode(sample);
        assert.equal(qr.modules.length, qr.size);
        const decoded = decodeQrMatrixLevelM(qr);
        assert.equal(decoded, sample, `Decoded QR payload must match input for: ${sample}`);
    }

    assert.throws(() => LocalQrEncoder.encode(''), /二维码内容为空/);
    assert.throws(() => LocalQrEncoder.encode('x'.repeat(3000)), /超出最大容量/);
});

test('LocalQrEncoder.createSvgElement: renders crisp local SVG with quiet zone and 200x200 sizing', () => {
    const encoderSrc = extractLocalQrEncoderSrc();
    const createMockEl = (tag) => ({
        tagName: tag.toUpperCase(),
        attrs: {},
        children: [],
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return this.attrs[k] ?? null; },
        appendChild(child) { this.children.push(child); return child; }
    });
    const LocalQrEncoder = vm.runInNewContext(encoderSrc, {
        TextEncoder,
        Uint8Array,
        document: {
            createElementNS(_ns, tag) { return createMockEl(tag); }
        }
    });

    const svg = LocalQrEncoder.createSvgElement('https://vt.quark.cn/blm/qk-souti-759/login??token=TEST', 200);
    assert.equal(svg.tagName, 'SVG');
    assert.equal(svg.getAttribute('width'), '200');
    assert.equal(svg.getAttribute('height'), '200');
    assert.equal(svg.getAttribute('role'), 'img');
    assert.equal(svg.children.length, 2);
    assert.equal(svg.children[0].tagName, 'RECT');
    assert.equal(svg.children[1].tagName, 'PATH');
    assert.ok(svg.children[1].getAttribute('d').length > 50, 'SVG path should contain QR module data');
});

test('QuarkSearchManager._initiateLoginFlow: handles local QR generation failure cleanly without external fallback', async () => {
    const managerSrc = extractQuarkSearchManagerSrc();
    const elementsById = new Map();
    const makeEl = (tag = 'div') => {
        const el = {
            tagName: tag.toUpperCase(),
            style: { cssText: '' },
            children: [],
            textContent: '',
            _innerHTML: '',
            attrs: {},
            setAttribute(k, v) { this.attrs[k] = String(v); },
            appendChild(child) { this.children.push(child); return child; },
            removeChild(child) {
                const idx = this.children.indexOf(child);
                if (idx >= 0) this.children.splice(idx, 1);
            },
            contains(child) { return this.children.includes(child); },
            get innerHTML() { return this._innerHTML; },
            set innerHTML(val) {
                this._innerHTML = String(val);
                if (this._innerHTML.includes('id="quark-qrcode-container"')) {
                    elementsById.set('quark-qrcode-container', makeEl('div'));
                }
                if (this._innerHTML.includes('id="quark-status-text"')) {
                    elementsById.set('quark-status-text', makeEl('p'));
                }
            }
        };
        return el;
    };

    const body = makeEl('body');
    const requestedUrls = [];
    const sandbox = {
        validateSafeExternalUrl: (url) => url,
        console: { error() {}, log() {} },
        crypto: { randomUUID: () => '11111111-2222-3333-4444-555555555555' },
        setInterval: () => 1,
        clearInterval: () => {},
        document: {
            body,
            createElement: (tag) => makeEl(tag),
            getElementById: (id) => elementsById.get(id) || null
        },
        GM_xmlhttpRequest: (details) => {
            requestedUrls.push(details.url);
            details.onload({
                status: 200,
                responseText: JSON.stringify({
                    status: 2000000,
                    data: { members: { token: 'INERT_QUARK_QR_TOKEN_MARKER' } }
                })
            });
        },
        LocalQrEncoder: {
            createSvgElement() {
                throw new Error('simulated encoder failure');
            }
        }
    };

    const QuarkSearchManager = vm.runInNewContext(`(${managerSrc})`, sandbox);
    await assert.rejects(
        () => QuarkSearchManager._initiateLoginFlow(),
        /本地二维码生成失败: simulated encoder failure/
    );

    const statusEl = elementsById.get('quark-status-text');
    assert.equal(statusEl.textContent, '二维码生成失败，请刷新页面后重试。');
    assert.deepEqual(requestedUrls, ['https://api.open.uc.cn/cas/ajax/getTokenForQrcodeLogin']);
    const qrContainer = elementsById.get('quark-qrcode-container');
    assert.equal(qrContainer.innerHTML.includes('qrserver'), false);
});
