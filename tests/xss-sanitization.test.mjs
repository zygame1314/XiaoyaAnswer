import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(__dirname, '..', '小雅答答答.user.js');
const scriptSource = fs.readFileSync(SCRIPT_PATH, 'utf8');

const XSS_SPAN_MARKER = '<span data-xss-marker="1">test</span>';
const XSS_BOLD_MARKER = '<b data-xss-marker="1">marker</b>';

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

const escapeHtmlBody = extractBody(scriptSource, "function escapeHtml(str = '')");
const escapeHtmlAttrBody = extractBody(scriptSource, "function escapeHtmlAttr(str = '')");
const sanitizeUrlBody = extractBody(scriptSource, "function sanitizeUrl(url, allowedProtocols = ['http:', 'https:'])");
const convertEntityToHtmlBody = extractBody(scriptSource, 'function convertEntityToHtml(entity, rawText)');
const katexOptionsObj = extractBody(scriptSource, 'const KATEX_RENDER_OPTIONS = {');
const renderRichContentBody = extractBody(scriptSource, 'const renderRichContent = (content) =>');
const showNotificationBody = extractBody(scriptSource, 'function showNotification(message, options = {})');
const checkUsageBody = extractBody(scriptSource, 'async function checkUsage()');
const onFinalizeType6Body = extractBody(scriptSource, 'else if ([6].includes(questionTypeNum) && targetElement)');
const programmingTestCaseBody = extractBody(scriptSource, 'testCases.forEach((tc, i) =>');
const metaItemsLoopBody = extractBody(scriptSource, 'metaItems.forEach(item =>');
const runConnectionTestBody = extractBody(scriptSource, 'const runConnectionTest = async () =>');

const SHARED_HELPERS_SRC = `
function escapeHtml(str = '') ${escapeHtmlBody}
function escapeHtmlAttr(str = '') ${escapeHtmlAttrBody}
function sanitizeUrl(url, allowedProtocols = ['http:', 'https:']) ${sanitizeUrlBody}
function convertEntityToHtml(entity, rawText) ${convertEntityToHtmlBody}
`;

function assertNoUnescapedXssMarker(html, context) {
    assert.equal(
        /<[a-z][^>]*\bdata-xss-marker\b/i.test(html),
        false,
        `${context}: found unescaped [data-xss-marker] element in HTML: ${html}`
    );
}

test('KaTeX options: KATEX_RENDER_OPTIONS and renderRichContent must set trust: false and never trust: true', () => {
    const katexOptions = vm.runInNewContext(`(${katexOptionsObj})`);
    assert.equal(katexOptions.trust, false, 'KATEX_RENDER_OPTIONS.trust must be false');
    assert.equal(/trust\s*:\s*true/.test(renderRichContentBody), false, 'renderRichContent must not set trust: true');
    assert.ok(/trust\s*:\s*false/.test(renderRichContentBody), 'renderRichContent must explicitly set trust: false');
    assert.equal(/trust\s*:\s*true/.test(scriptSource), false, 'No trust: true should remain anywhere in the userscript');
});

test('convertEntityToHtml & sanitizeUrl: reject javascript:/data: URIs and allow http:/https:/mailto:', () => {
    const sandbox = {
        URL,
        window: { location: { origin: 'https://www.ai-augmented.com' } }
    };
    vm.runInNewContext(
        `${SHARED_HELPERS_SRC} this.sanitizeUrl = sanitizeUrl; this.convertEntityToHtml = convertEntityToHtml;`,
        sandbox
    );

    // Reject javascript: in LINK
    const jsLinkHtml = sandbox.convertEntityToHtml(
        { type: 'LINK', data: { url: 'javascript:void(0)' } },
        'Click me'
    );
    assert.equal(/<a\b/i.test(jsLinkHtml), false, 'javascript: LINK must not emit an <a> element');
    assert.equal(/href\s*=\s*["']\s*javascript:/i.test(jsLinkHtml), false, 'Must not emit a[href^="javascript:"]');
    assert.equal(jsLinkHtml, 'Click me');

    // Reject mixed-case / whitespace javascript: and data: in HYPERLINK
    const dataLinkHtml = sandbox.convertEntityToHtml(
        { type: 'HYPERLINK', data: { href: '  data:text/html,<script>alert(1)</script>' } },
        XSS_SPAN_MARKER
    );
    assert.equal(/<a\b/i.test(dataLinkHtml), false, 'data: HYPERLINK must not emit an <a> element');
    assertNoUnescapedXssMarker(dataLinkHtml, 'convertEntityToHtml rejected link');

    // Allow https:, http:, mailto:, and relative URLs on LINK
    const httpsLinkHtml = sandbox.convertEntityToHtml(
        { type: 'LINK', data: { url: 'https://example.com/docs?a=1&b=2' } },
        'Docs'
    );
    assert.ok(httpsLinkHtml.includes('<a href="https://example.com/docs?a=1&amp;b=2"'), 'https: link should be preserved');
    assert.ok(httpsLinkHtml.includes('>Docs</a>'));

    const mailtoLinkHtml = sandbox.convertEntityToHtml(
        { type: 'LINK', data: { url: 'mailto:support@example.com' } },
        'Email'
    );
    assert.ok(mailtoLinkHtml.includes('<a href="mailto:support@example.com"'), 'mailto: link should be preserved');

    // Reject non-http(s) in IMAGE (including mailto: and javascript: and data:)
    const jsImgHtml = sandbox.convertEntityToHtml(
        { type: 'IMAGE', data: { src: 'javascript:alert(1)', alt: XSS_BOLD_MARKER } },
        ''
    );
    assert.equal(/<img\b/i.test(jsImgHtml), false, 'javascript: IMAGE must not emit an <img> element');
    assertNoUnescapedXssMarker(jsImgHtml, 'convertEntityToHtml rejected image');

    const mailtoImgHtml = sandbox.convertEntityToHtml(
        { type: 'IMG', data: { src: 'mailto:test@example.com', alt: 'bad' } },
        ''
    );
    assert.equal(/<img\b/i.test(mailtoImgHtml), false, 'mailto: IMAGE must not emit an <img> element');

    const httpsImgHtml = sandbox.convertEntityToHtml(
        { type: 'IMAGE', data: { src: 'https://cdn.example.com/pic.png', alt: 'Diagram' } },
        ''
    );
    assert.ok(httpsImgHtml.includes('<img src="https://cdn.example.com/pic.png"'), 'https: image should be preserved');
});

test('renderRichContent: escapes untrusted HTML markers while preserving markdown and KaTeX options', () => {
    let capturedMathOptions = null;
    let tempDivInnerHtml = '';
    const sandbox = {
        window: {
            renderMathInElement(el, opts) {
                capturedMathOptions = opts;
                tempDivInnerHtml = el.innerHTML;
            }
        },
        document: {
            createElement() {
                return { innerHTML: '' };
            }
        }
    };
    vm.runInNewContext(
        `${SHARED_HELPERS_SRC} const renderRichContent = (content) => ${renderRichContentBody}; this.renderRichContent = renderRichContent;`,
        sandbox
    );

    const input = [
        `### Heading ${XSS_SPAN_MARKER}`,
        `---`,
        `**Bold ${XSS_BOLD_MARKER}** and $\\frac{1}{2}$`,
        `- Item ${XSS_SPAN_MARKER}`,
        `Paragraph with \\boxed{42} and ${XSS_BOLD_MARKER}`
    ].join('\n');

    const html = sandbox.renderRichContent(input);
    assertNoUnescapedXssMarker(html, 'renderRichContent');
    assertNoUnescapedXssMarker(tempDivInnerHtml, 'renderRichContent tempDiv');
    assert.ok(html.includes('<h3>Heading &lt;span data-xss-marker=&quot;1&quot;&gt;test&lt;/span&gt;</h3>'));
    assert.ok(html.includes('<hr>'));
    assert.ok(html.includes('<strong>Bold &lt;b data-xss-marker=&quot;1&quot;&gt;marker&lt;/b&gt;</strong>'));
    assert.ok(html.includes('<ul><li>Item &lt;span data-xss-marker=&quot;1&quot;&gt;test&lt;/span&gt;</li>'));
    assert.ok(html.includes('</ul>'));
    assert.ok(html.includes('$\\boxed{42}$'));
    assert.equal(capturedMathOptions.trust, false, 'renderRichContent must pass trust: false to KaTeX');
});

test('onFinalizeTarget (type 6): escapes HTML markers while preserving <br> line breaks', () => {
    const targetElement = {
        innerHTML: '',
        events: [],
        dispatchEvent(ev) { this.events.push(ev); }
    };
    let updatedContent = null;
    const sandbox = {
        Event: class { constructor(type, opts) { this.type = type; this.opts = opts; } },
        questionTypeNum: 6,
        targetElement,
        question: { id: 'q6' },
        answer: `Line 1 ${XSS_SPAN_MARKER}\nLine 2 ${XSS_BOLD_MARKER}`,
        updateAnswerWithContent(_q, html) { updatedContent = html; }
    };
    vm.runInNewContext(`${SHARED_HELPERS_SRC} if (false) {} ${onFinalizeType6Body}`, sandbox);

    assertNoUnescapedXssMarker(targetElement.innerHTML, 'onFinalizeTarget type 6');
    assert.equal(
        targetElement.innerHTML,
        'Line 1 &lt;span data-xss-marker=&quot;1&quot;&gt;test&lt;/span&gt;<br>Line 2 &lt;b data-xss-marker=&quot;1&quot;&gt;marker&lt;/b&gt;'
    );
    assert.equal(updatedContent, targetElement.innerHTML);
    assert.equal(targetElement.events.length, 1);
});

test('showAnswerEditor programming test cases: escapes tc.in and tc.out', () => {
    const appended = [];
    const sandbox = {
        document: {
            createElement(tag) {
                return { tag, style: {}, innerHTML: '' };
            }
        },
        testCasesBlock: {
            appendChild(node) { appended.push(node); }
        },
        testCases: [
            { in: `vector<int> ${XSS_SPAN_MARKER}`, out: XSS_BOLD_MARKER }
        ]
    };
    vm.runInNewContext(`${SHARED_HELPERS_SRC} testCases.forEach((tc, i) => ${programmingTestCaseBody});`, sandbox);

    assert.equal(appended.length, 1);
    assertNoUnescapedXssMarker(appended[0].innerHTML, 'showAnswerEditor test cases');
    assert.ok(appended[0].innerHTML.includes('输入: vector&lt;int&gt; &lt;span data-xss-marker=&quot;1&quot;&gt;test&lt;/span&gt;'));
    assert.ok(appended[0].innerHTML.includes('输出: &lt;b data-xss-marker=&quot;1&quot;&gt;marker&lt;/b&gt;'));
});

test('displayQuarkResults metaTag: escapes metadata label and value', () => {
    const appended = [];
    const sandbox = {
        document: {
            createElement(tag) {
                return { tag, style: {}, innerHTML: '' };
            }
        },
        metaInfoBar: {
            appendChild(node) { appended.push(node); }
        },
        metaItems: [
            { label: '科目', value: XSS_SPAN_MARKER, icon: '📚', color: '#8b5cf6' },
            { label: '题型', value: XSS_BOLD_MARKER, icon: '📝', color: '#10b981' }
        ]
    };
    vm.runInNewContext(`${SHARED_HELPERS_SRC} metaItems.forEach(item => ${metaItemsLoopBody});`, sandbox);

    assert.equal(appended.length, 2);
    for (const node of appended) {
        assertNoUnescapedXssMarker(node.innerHTML, 'metaTag');
    }
    assert.ok(appended[0].innerHTML.includes('&lt;span data-xss-marker=&quot;1&quot;&gt;test&lt;/span&gt;'));
    assert.ok(appended[1].innerHTML.includes('&lt;b data-xss-marker=&quot;1&quot;&gt;marker&lt;/b&gt;'));
});

test('showNotification: uses textContent for both new and ID-updated notifications without innerHTML writes', () => {
    const innerHtmlWrites = [];
    const makeNode = (tag) => {
        let _innerHTML = '';
        let _textContent = '';
        return {
            tag,
            className: '',
            dataset: {},
            style: {},
            children: [],
            get innerHTML() { return _innerHTML; },
            set innerHTML(v) {
                _innerHTML = v;
                if (this.className === 'message-container') innerHtmlWrites.push(v);
            },
            get textContent() { return _textContent; },
            set textContent(v) { _textContent = v; },
            appendChild(child) { this.children.push(child); },
            prepend(child) { this.children.unshift(child); },
            querySelector(sel) {
                if (sel === '.message-container') return this.children.find(c => c.className === 'message-container') || null;
                if (sel === '.notification-icon') return this.children.find(c => c.className === 'notification-icon') || null;
                const idMatch = sel.match(/^\[data-notification-id="([^"]+)"\]$/);
                if (idMatch) return this.children.find(c => c.dataset.notificationId === idMatch[1]) || null;
                return null;
            },
            querySelectorAll(sel) {
                if (sel === '.message-container') {
                    return this.children.map(n => n.querySelector('.message-container')).filter(Boolean);
                }
                return [];
            },
            addEventListener() {}
        };
    };

    const container = makeNode('div');
    const sandbox = {
        document: { createElement: makeNode },
        getNotificationContainer: () => container,
        NotificationAnimator: { applyAnimation() {} },
        hideNotification() {},
        requestAnimationFrame() {},
        setTimeout: () => 1,
        clearTimeout() {}
    };
    vm.runInNewContext(`${SHARED_HELPERS_SRC} function showNotification(message, options = {}) ${showNotificationBody} this.showNotification = showNotification;`, sandbox);

    // Initial notification with ID and XSS marker
    sandbox.showNotification(XSS_SPAN_MARKER, { id: 'status-1', type: 'info', duration: 0 });
    // Update existing notification by ID with XSS marker
    sandbox.showNotification(XSS_BOLD_MARKER, { id: 'status-1', type: 'error', duration: 0 });

    assert.equal(innerHtmlWrites.length, 0, 'showNotification must never assign untrusted message to messageContainer.innerHTML');
    const existing = container.querySelector('[data-notification-id="status-1"]');
    assert.equal(existing.querySelector('.message-container').textContent, XSS_BOLD_MARKER);
});

test('checkUsage: escapes error.message in both identity mismatch and generic error branches', async () => {
    for (const errObj of [
        Object.assign(new Error(XSS_SPAN_MARKER), { isIdentityMismatch: true }),
        new Error(XSS_BOLD_MARKER)
    ]) {
        const contentArea = { innerHTML: '' };
        const sandbox = {
            console: { warn() {}, error() {} },
            checkAccountConsistency: async () => true,
            showUsagePanel: () => ({ contentArea, closeModal() {} }),
            authedFetch: async () => { throw errObj; },
            populateUsagePanel() {},
            promptActivationCode() {},
            setTimeout
        };
        vm.runInNewContext(`${SHARED_HELPERS_SRC} async function checkUsage() ${checkUsageBody} this.checkUsage = checkUsage;`, sandbox);
        await sandbox.checkUsage();
        assertNoUnescapedXssMarker(contentArea.innerHTML, 'checkUsage');
        assert.ok(contentArea.innerHTML.includes('&lt;'), 'Expected escaped error message in contentArea.innerHTML');
    }
});

test('WebDAV profile rendering: escapes profile names in dropdown, selected trigger, and selection modal', () => {
    const webDavBody = extractBody(scriptSource, 'function createWebDavManager()');
    const dropdownItems = [];
    const modalInfos = [];

    const refreshProfilesBody = extractBody(webDavBody, 'const refreshProfiles = () =>');
    const triggerTextEl = { innerHTML: '' };
    const profileSelectTrigger = {
        querySelector(sel) {
            if (sel === '.profile-select-text') return triggerTextEl;
            return { style: {} };
        }
    };
    const profileDropdown = {
        innerHTML: '',
        style: {},
        appendChild(node) { dropdownItems.push(node); }
    };

    const sandbox = {
        document: {
            createElement(tag) {
                return { tag, style: {}, innerHTML: '', querySelector: () => ({ style: {} }) };
            }
        },
        ProfileHelper: {
            getProfiles: () => [{ name: XSS_SPAN_MARKER, timestamp: 1700000000000 }]
        },
        profileDropdown,
        profileSelectTrigger,
        selectedProfileName: '',
        showConfirmNotification: async () => false,
        showNotification() {}
    };
    vm.runInNewContext(`${SHARED_HELPERS_SRC} const refreshProfiles = () => ${refreshProfilesBody}; refreshProfiles();`, sandbox);

    assert.equal(dropdownItems.length, 1);
    assertNoUnescapedXssMarker(dropdownItems[0].innerHTML, 'WebDAV refreshProfiles dropdown item');

    // Simulate clicking the profile item (not the delete button)
    dropdownItems[0].onclick({ target: { closest: () => null } });
    assertNoUnescapedXssMarker(triggerTextEl.innerHTML, 'WebDAV selected profile trigger');
    assert.ok(triggerTextEl.innerHTML.includes('&lt;span data-xss-marker=&quot;1&quot;&gt;test&lt;/span&gt;'));

    // Test showSelectionModal item rendering
    const selectionItemsLoop = extractBody(webDavBody, 'items.forEach(item =>');
    const modalSandbox = {
        document: {
            createElement(tag) {
                const node = {
                    tag,
                    style: {},
                    innerHTML: '',
                    append(...args) {
                        for (const a of args) {
                            if (a && a.tag === 'div') modalInfos.push(a);
                        }
                    }
                };
                return node;
            }
        },
        listContainer: { appendChild() {} },
        checkboxes: [],
        items: [{ name: XSS_BOLD_MARKER, timestamp: 1700000000000 }]
    };
    vm.runInNewContext(`${SHARED_HELPERS_SRC} items.forEach(item => ${selectionItemsLoop});`, modalSandbox);
    assert.equal(modalInfos.length, 1);
    assertNoUnescapedXssMarker(modalInfos[0].innerHTML, 'WebDAV selection modal item');
});

test('runConnectionTest: escapes HTTP error response details and network error messages', async () => {
    const runScenario = async (fetchImpl) => {
        const quickTestResult = { className: '', textContent: '', innerHTML: '' };
        const quickTestBtn = { disabled: false, innerHTML: 'Test' };
        const sandbox = {
            Date,
            JSON,
            AbortSignal: { timeout: () => undefined },
            getFormConfig: () => ({
                provider: 'openai',
                endpoint: 'https://api.example.com/v1/chat/completions',
                apiKey: 'sk-test',
                model: 'gpt-4o-mini',
                disableCorrection: true
            }),
            quickTestResult,
            quickTestBtn,
            fetch: fetchImpl
        };
        vm.runInNewContext(
            `${SHARED_HELPERS_SRC} const runConnectionTest = async () => ${runConnectionTestBody}; this.runConnectionTest = runConnectionTest;`,
            sandbox
        );
        await sandbox.runConnectionTest();
        return quickTestResult.innerHTML;
    };

    // HTTP 400 error with XSS payload in JSON body
    const httpErrHtml = await runScenario(async () => ({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        json: async () => ({ error: { message: XSS_SPAN_MARKER } })
    }));
    assertNoUnescapedXssMarker(httpErrHtml, 'runConnectionTest HTTP error');
    assert.ok(httpErrHtml.includes('&lt;span data-xss-marker=&quot;1&quot;&gt;test&lt;/span&gt;'));

    // Network error with XSS payload in err.message
    const netErrHtml = await runScenario(async () => {
        throw new Error(XSS_BOLD_MARKER);
    });
    assertNoUnescapedXssMarker(netErrHtml, 'runConnectionTest network error');
    assert.ok(netErrHtml.includes('&lt;b data-xss-marker=&quot;1&quot;&gt;marker&lt;/b&gt;'));
});
