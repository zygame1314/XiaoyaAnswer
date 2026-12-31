import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(__dirname, '..', '小雅答答答.user.js');
const scriptSource = fs.readFileSync(SCRIPT_PATH, 'utf8');

/**
 * Extracts a balanced-brace block starting at `startIdx` (the index of `{`).
 */
function extractBracedBlock(source, startIdx) {
    assert.equal(source[startIdx], '{', 'Expected opening brace');
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;
    let inLineComment = false;
    let inBlockComment = false;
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
        if (inSingle) {
            if (ch === '\\') { i++; continue; }
            if (ch === "'") inSingle = false;
            continue;
        }
        if (inDouble) {
            if (ch === '\\') { i++; continue; }
            if (ch === '"') inDouble = false;
            continue;
        }
        if (inTemplate) {
            if (ch === '\\') { i++; continue; }
            if (ch === '`') inTemplate = false;
            continue;
        }
        if (ch === '/' && next === '/') { inLineComment = true; i++; continue; }
        if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
        if (ch === "'") { inSingle = true; continue; }
        if (ch === '"') { inDouble = true; continue; }
        if (ch === '`') { inTemplate = true; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) return source.slice(startIdx, i + 1);
        }
    }
    throw new Error('Unbalanced braces');
}

function extractMethodBody(source, signature) {
    const idx = source.indexOf(signature);
    assert.notEqual(idx, -1, `Could not find ${signature}`);
    const openBrace = source.indexOf('{', idx + signature.length - 1);
    return extractBracedBlock(source, openBrace);
}

const uiMonitorBody = extractMethodBody(scriptSource, '_setupUIMonitor: function ()');
const detectPageChangeBody = extractMethodBody(scriptSource, 'function detectPageChange()');
const runtimeRunBody = extractMethodBody(scriptSource, 'run: function ()');

test('Regression: detectPageChange must not use MutationObserver or setInterval', () => {
    assert.equal(detectPageChangeBody.includes('MutationObserver'), false, 'detectPageChange must not register a MutationObserver');
    assert.equal(detectPageChangeBody.includes('setInterval'), false, 'detectPageChange must not use polling via setInterval');
    assert.ok(detectPageChangeBody.includes('pushState'), 'detectPageChange must hook history.pushState');
    assert.ok(detectPageChangeBody.includes('replaceState'), 'detectPageChange must hook history.replaceState');
    assert.ok(detectPageChangeBody.includes('popstate'), 'detectPageChange must listen to popstate');
    assert.ok(detectPageChangeBody.includes('hashchange'), 'detectPageChange must listen to hashchange');
});

test('Regression: _setupUIMonitor must observe document.body with subtree: false and guard textContent reads', () => {
    assert.equal(uiMonitorBody.includes('subtree: true'), false, '_setupUIMonitor must not observe subtree: true');
    assert.ok(uiMonitorBody.includes('subtree: false'), '_setupUIMonitor must observe document.body with subtree: false');
    assert.ok(uiMonitorBody.includes('data-xiaoya-ui'), '_setupUIMonitor must skip script-owned data-xiaoya-ui roots');
    assert.ok(uiMonitorBody.includes('div[style*="z-index"]'), '_setupUIMonitor must filter candidates by div[style*="z-index"]');
    const zIndexCheckIdx = uiMonitorBody.indexOf('div[style*="z-index"]');
    const textContentIdx = uiMonitorBody.indexOf('textContent');
    assert.ok(zIndexCheckIdx > -1 && textContentIdx > zIndexCheckIdx, 'textContent must only be read after matching div[style*="z-index"]');
});

test('Regression: all document.body.appendChild mounts mark roots with data-xiaoya-ui="true"', () => {
    const lines = scriptSource.split('\n');
    const appendLines = [];
    for (let i = 0; i < lines.length; i++) {
        const match = lines[i].match(/document\.body\.appendChild\(([^)]+)\)/);
        if (match) {
            appendLines.push({ lineNumber: i + 1, target: match[1].trim() });
        }
    }
    assert.ok(appendLines.length > 0, 'Expected document.body.appendChild calls');
    for (const { lineNumber, target } of appendLines) {
        const windowStart = Math.max(0, lineNumber - 6);
        const context = lines.slice(windowStart, lineNumber).join('\n');
        assert.ok(
            context.includes(`${target}.setAttribute('data-xiaoya-ui', 'true')`),
            `Expected ${target}.setAttribute('data-xiaoya-ui', 'true') before document.body.appendChild(${target}) at line ${lineNumber}`
        );
    }
});

test('Regression: startup initialization order in RuntimePatcher.run and detectPageChange() is preserved', () => {
    const workersIdx = runtimeRunBody.indexOf('this._clearStaleWorkers()');
    const lifecycleIdx = runtimeRunBody.indexOf('this._manageWorkerLifecycle()');
    const uiMonitorIdx = runtimeRunBody.indexOf('this._setupUIMonitor()');
    const netIdx = runtimeRunBody.indexOf('this._initNetworkInterceptor()');
    assert.ok(workersIdx < lifecycleIdx && lifecycleIdx < uiMonitorIdx && uiMonitorIdx < netIdx, 'RuntimePatcher.run order must be preserved');
    assert.ok(scriptSource.includes('RuntimePatcher.run();'), 'RuntimePatcher.run() must be invoked on startup');
    assert.ok(scriptSource.includes('detectPageChange();'), 'detectPageChange() must be invoked on startup');
});

test('Functional: detectPageChange hooks History API with native masking, idempotency, and event listeners', () => {
    const createHarness = ({ useUnsafeWindow = true, autoContributeEnabled = true } = {}) => {
        let currentHref = 'https://www.ai-augmented.com/course/100';
        const listeners = new Map();
        const historyObj = {
            pushState(_state, _title, url) {
                currentHref = new URL(url, currentHref).href;
                return 'pushed';
            },
            replaceState(_state, _title, url) {
                currentHref = new URL(url, currentHref).href;
                return 'replaced';
            }
        };
        const pageWin = {
            location: {
                get href() { return currentHref; },
                set href(v) { currentHref = v; }
            },
            history: historyObj,
            addEventListener(type, fn) {
                if (!listeners.has(type)) listeners.set(type, []);
                listeners.get(type).push(fn);
            },
            dispatchEvent(type) {
                for (const fn of (listeners.get(type) || [])) fn();
            }
        };

        let observerCount = 0;
        let checkAutoCalls = 0;
        let scheduleCalls = 0;
        const scheduledTimers = [];
        const clearedTimers = [];

        const sandbox = {
            console,
            Symbol,
            Object,
            location: pageWin.location,
            window: useUnsafeWindow ? { location: pageWin.location, history: {} } : pageWin,
            unsafeWindow: useUnsafeWindow ? pageWin : undefined,
            document: {},
            MutationObserver: class {
                constructor() { observerCount++; }
                observe() {}
            },
            isProcessing: true,
            debounceTimer: 999,
            autoContributeEnabled,
            checkAndExecuteAuto() { checkAutoCalls++; },
            backgroundTaskManager: {
                schedule() { scheduleCalls++; }
            },
            setTimeout(fn, delay) {
                const id = scheduledTimers.length + 1;
                scheduledTimers.push({ id, fn, delay });
                return id;
            },
            clearTimeout(id) {
                clearedTimers.push(id);
            }
        };

        vm.runInNewContext(`function detectPageChange() ${detectPageChangeBody}; this.detectPageChange = detectPageChange;`, sandbox);
        return {
            sandbox,
            pageWin,
            historyObj,
            listeners,
            setHref(url) { currentHref = url; },
            getStats: () => ({ observerCount, checkAutoCalls, scheduleCalls, scheduledTimers, clearedTimers })
        };
    };

    const h = createHarness({ useUnsafeWindow: true, autoContributeEnabled: true });
    h.sandbox.detectPageChange();

    // Initial startup calls & zero MutationObservers
    assert.equal(h.getStats().observerCount, 0);
    assert.equal(h.getStats().checkAutoCalls, 1);
    assert.equal(h.getStats().scheduleCalls, 1);

    // Native toString masking
    assert.equal(h.historyObj.pushState.toString(), 'function pushState() { [native code] }');
    assert.equal(h.historyObj.replaceState.toString(), 'function replaceState() { [native code] }');

    // Idempotency: calling detectPageChange() again must not double-wrap or add duplicate listeners
    const wrappedPush = h.historyObj.pushState;
    const wrappedReplace = h.historyObj.replaceState;
    h.sandbox.detectPageChange();
    assert.equal(h.historyObj.pushState, wrappedPush, 'pushState must not be wrapped twice');
    assert.equal(h.historyObj.replaceState, wrappedReplace, 'replaceState must not be wrapped twice');
    assert.equal(h.listeners.get('popstate').length, 1, 'popstate listener must not be duplicated');
    assert.equal(h.listeners.get('hashchange').length, 1, 'hashchange listener must not be duplicated');

    // pushState with new URL
    h.sandbox.isProcessing = true;
    h.sandbox.debounceTimer = 42;
    const pushRes = h.historyObj.pushState({}, '', '/course/200');
    assert.equal(pushRes, 'pushed');
    assert.equal(h.sandbox.isProcessing, false);
    assert.equal(h.sandbox.debounceTimer, null);
    assert.deepEqual(h.getStats().clearedTimers, [42]);
    assert.equal(h.getStats().scheduledTimers.length, 1);
    assert.equal(h.getStats().scheduledTimers[0].delay, 1000);
    assert.equal(h.getStats().scheduleCalls, 3); // 2 initial + 1 pushState
    h.getStats().scheduledTimers[0].fn();
    assert.equal(h.getStats().checkAutoCalls, 3);

    // pushState with SAME URL should be a no-op
    h.historyObj.pushState({}, '', '/course/200');
    assert.equal(h.getStats().scheduledTimers.length, 1);

    // replaceState with new URL
    const replaceRes = h.historyObj.replaceState({}, '', '/course/300');
    assert.equal(replaceRes, 'replaced');
    assert.equal(h.getStats().scheduledTimers.length, 2);

    // popstate with new URL
    h.setHref('https://www.ai-augmented.com/course/400');
    h.pageWin.dispatchEvent('popstate');
    assert.equal(h.getStats().scheduledTimers.length, 3);

    // hashchange with new URL
    h.setHref('https://www.ai-augmented.com/course/400#section2');
    h.pageWin.dispatchEvent('hashchange');
    assert.equal(h.getStats().scheduledTimers.length, 4);

    // Fallback to window.history when unsafeWindow is unavailable & autoContributeEnabled = false
    const hFallback = createHarness({ useUnsafeWindow: false, autoContributeEnabled: false });
    hFallback.sandbox.detectPageChange();
    assert.equal(hFallback.getStats().scheduleCalls, 0);
    assert.equal(hFallback.historyObj.pushState.toString(), 'function pushState() { [native code] }');
    hFallback.historyObj.pushState({}, '', '/course/500');
    assert.equal(hFallback.getStats().scheduledTimers.length, 1);
    assert.equal(hFallback.getStats().scheduleCalls, 0);
});

test('Functional: _setupUIMonitor scopes to direct body children, skips data-xiaoya-ui, and removes intrusive modals', () => {
    const modalSignature = decodeURIComponent(escape(Buffer.from('5qGI5rWL5Yiw5q2j5Zyo5L2/55So5by655S15bel5YW3', 'base64').toString('binary')));
    const observedCalls = [];
    let observerCallback = null;
    const warnings = [];

    const makeElement = ({ tag = 'DIV', style = '', attrs = {}, text = '', children = [] } = {}) => {
        let removed = false;
        let textReads = 0;
        return {
            nodeType: 1,
            tagName: tag,
            children,
            get removed() { return removed; },
            get textReads() { return textReads; },
            get textContent() {
                textReads++;
                return text;
            },
            getAttribute(name) {
                return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
            },
            matches(selector) {
                if (selector === 'div[style*="z-index"]') {
                    return tag === 'DIV' && style.includes('z-index');
                }
                return false;
            },
            remove() {
                removed = true;
            }
        };
    };

    const sandbox = {
        Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
        document: { body: {} },
        console: { warn: (...args) => warnings.push(args.join(' ')) },
        atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        decodeURIComponent,
        escape,
        setTimeout,
        MutationObserver: class {
            constructor(cb) { observerCallback = cb; }
            observe(target, opts) { observedCalls.push({ target, opts }); }
        }
    };

    const runner = vm.runInNewContext(`({
        _decode: (str) => decodeURIComponent(escape(atob(str))),
        _setupUIMonitor: function () ${uiMonitorBody}
    })`, sandbox);

    runner._setupUIMonitor();

    // Verify observer target and options
    assert.equal(observedCalls.length, 1);
    assert.equal(observedCalls[0].target, sandbox.document.body);
    assert.deepEqual({ ...observedCalls[0].opts }, { childList: true, subtree: false });

    // 1. Direct intrusive modal -> removed and warning logged
    const directModal = makeElement({ style: 'position: fixed; z-index: 9999;', text: `警告：${modalSignature}` });
    observerCallback([{ addedNodes: [directModal] }]);
    assert.equal(directModal.removed, true);
    assert.equal(directModal.textReads, 1);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes('侵入式 UI 弹窗'));

    // 2. Wrapper portal containing mask + intrusive dialog -> dialog removed
    const mask = makeElement({ style: 'z-index: 9998;', text: '' });
    const dialog = makeElement({ style: 'z-index: 9999;', text: modalSignature });
    const portal = makeElement({ style: '', text: modalSignature, children: [mask, dialog] });
    observerCallback([{ addedNodes: [portal] }]);
    assert.equal(portal.textReads, 0, 'Wrapper without z-index must not have textContent read');
    assert.equal(dialog.removed, true);
    assert.equal(warnings.length, 2);

    // 3. Script-owned UI container -> skipped with zero textContent reads even if it has z-index and signature
    const xiaoyaModal = makeElement({
        style: 'z-index: 10000;',
        attrs: { 'data-xiaoya-ui': 'true' },
        text: modalSignature
    });
    observerCallback([{ addedNodes: [xiaoyaModal] }]);
    assert.equal(xiaoyaModal.removed, false);
    assert.equal(xiaoyaModal.textReads, 0, 'Script-owned UI root must never have textContent read');

    // 4. Regular non-z-index element and text node -> zero textContent reads
    const regularDiv = makeElement({ style: 'display: block;', text: 'normal content' });
    const textNode = { nodeType: 3 };
    observerCallback([{ addedNodes: [regularDiv, textNode] }]);
    assert.equal(regularDiv.removed, false);
    assert.equal(regularDiv.textReads, 0);
});
