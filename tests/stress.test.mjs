// Stress tests for Browser Cleaner. Runs the built extension (dist/chrome and
// dist/firefox) in separate VM contexts that share a fake browser (storage,
// messaging, badge, tabs).
// Run with: npm test   (builds first; VERBOSE=1 npm test lists every check)
//
// The fake follows the real browsers where it matters for these scripts:
// - a message to a stopped service worker starts it again;
// - origin-filtered requests that include other data types are rejected;
// - a tab's URL is unreadable once the user navigates away (activeTab);
// - disabling the focused button drops keyboard focus to <body>;
// - Firefox rejects what its source rejects: unknown data types and options,
//   protectedWeb, and `since` with localStorage.
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = {};
for (const browser of ['chrome', 'firefox']) {
    const read = (f) => fs.readFileSync(path.join(root, 'dist', browser, f), 'utf8');
    FILES[browser] = {
        PLATFORM: read('platform.js'), SETTINGS: read('settings.js'), BG: read('background.js'),
        POPUP: read('BrowserCleaner.js'), OPTIONS: read('options.js'),
        manifest: JSON.parse(read('manifest.json'))
    };
}

const flush = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); };
const UA = (v) => `Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`;
const FIREFOX_UA = (v) => `Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:${v}.0) Gecko/20100101 Firefox/${v}.0`;
// Firefox's browsingData schema: DataTypeSet and RemovalOptions properties.
const FIREFOX_TYPES = ['cache', 'cookies', 'downloads', 'formData', 'history', 'indexedDB', 'localStorage',
    'serverBoundCertificates', 'passwords', 'pluginData', 'serviceWorkers'];
const FIREFOX_OPTIONS = ['since', 'hostnames', 'cookieStoreId', 'originTypes'];
const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
const DAY = 86400000;
const ALL_TYPES = ['appcache', 'cache', 'cacheStorage', 'cookies', 'downloads', 'fileSystems', 'formData', 'history',
    'indexedDB', 'localStorage', 'passwords', 'pluginData', 'serviceWorkers', 'webSQL'];
const FILTERABLE = ['cookies', 'localStorage', 'indexedDB', 'fileSystems', 'cacheStorage', 'serviceWorkers', 'webSQL', 'cache'];
const NON_FILTERABLE_ERROR = "At least one data type doesn't support filtering by origin.";
const POLICY_ERROR = 'Browsing history and downloads are not permitted to be removed.';
const listenerErrors = [];
const GROUP_IDS = ['history', 'downloads', 'cookies', 'cache', 'formData', 'passwords'];
const NONE = { history: false, downloads: false, cookies: false, cache: false, formData: false, passwords: false };

let fail = 0;
let count = 0;
const check = (name, cond, extra = '') => {
    count++;
    if (!cond) fail++;
    if (!cond || process.env.VERBOSE) console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ' + extra}`);
};
const section = (name) => { if (process.env.VERBOSE) console.log(`\n# ${name}`); };

// ---------- fakes ----------

function fakeTimers() {
    let id = 0;
    const timers = new Map();
    return {
        timers,
        api: {
            setTimeout: (f, ms) => { timers.set(++id, { f, ms, interval: false }); return id; },
            setInterval: (f, ms) => { timers.set(++id, { f, ms, interval: true }); return id; },
            clearTimeout: (i) => timers.delete(i),
            clearInterval: (i) => timers.delete(i)
        },
        fire(pred = () => true) {
            for (const [i, t] of [...timers]) {
                if (pred(t)) { if (!t.interval) timers.delete(i); t.f(); }
            }
        }
    };
}

// Date whose now() the test can move forward.
function fakeClock() {
    const clock = { offset: 0 };
    clock.Date = class extends Date {
        constructor(...args) { super(...(args.length ? args : [Date.now() + clock.offset])); }
        static now() { return Date.now() + clock.offset; }
    };
    return clock;
}

function fakeDocument(ids, hiddenIds = []) {
    const listeners = {};
    const document = {
        body: { tagName: 'BODY' },
        activeElement: null,
        visibilityState: 'visible',
        getElementById: (id) => els[id],
        createElement: (tag) => new El(tag),
        createTextNode: (text) => ({ textContent: text }),
        addEventListener: (e, f) => { (listeners[e] ||= []).push(f); },
        fire: (e) => (listeners[e] || []).forEach((f) => f())
    };
    class El {
        constructor(tag, id = '') {
            Object.assign(this, { tagName: tag, id, children: [], textContent: '', value: '', checked: false,
                hidden: false, title: '', className: '', type: '', handlers: {}, _disabled: false });
        }
        get disabled() { return this._disabled; }
        set disabled(v) {
            this._disabled = Boolean(v);
            if (v && document.activeElement === this) document.activeElement = document.body;
        }
        focus() { if (!this._disabled) document.activeElement = this; }
        addEventListener(e, f) { (this.handlers[e] ||= []).push(f); }
        appendChild(c) { this.children.push(c); return c; }
        async fire(e, event = { detail: 1 }) { await Promise.all((this.handlers[e] || []).map((f) => f(event))); }
    }
    const els = {};
    for (const id of ids) els[id] = new El('x', id);
    for (const id of hiddenIds) els[id].hidden = true;
    document.activeElement = document.body;
    return { els, document };
}

function makeBrowser({ removeImpl = async () => {}, chromeMajor = 158, platform = 'chrome', firefoxVersion = 145,
    tab = { id: 7, url: 'https://mail.google.com/inbox', incognito: false } } = {}) {
    const F = FILES[platform];
    const userAgent = platform === 'chrome' ? UA(chromeMajor) : FIREFOX_UA(firefoxVersion);
    // Chrome code must use `chrome`, Firefox code `browser`: expose only that one.
    const apiGlobal = (api) => (platform === 'chrome' ? { chrome: api } : { browser: api });
    const stores = { session: {}, local: {} };
    const changeListeners = new Set();
    const messageListeners = new Set();
    const startupListeners = new Set();
    const b = { stores, badge: { text: '', color: null }, removeCalls: [], tabs: [], reloads: [], chromeMajor,
        tab, platformInfoCalls: 0, optionsOpened: 0, workerStarts: 0, workerBroken: false };

    const area = (name) => ({
        get: async (k) => Object.fromEntries((Array.isArray(k) ? k : [k]).map((key) => [key, structuredClone(stores[name][key])])),
        set: async (obj) => {
            const changes = {};
            for (const [k, v] of Object.entries(obj)) {
                changes[k] = { oldValue: stores[name][k], newValue: structuredClone(v) };
                stores[name][k] = structuredClone(v);
            }
            // Like Chrome: a throwing listener doesn't affect the caller or other listeners.
            for (const { f } of [...changeListeners]) {
                try { f(structuredClone(changes), name); } catch (err) { listenerErrors.push(err); }
            }
        }
    });

    b.chromeFor = (owner) => ({
        runtime: {
            id: EXT_ID,
            getPlatformInfo: async () => { b.platformInfoCalls++; return { os: 'mac' }; },
            onMessage: { addListener: (f) => messageListeners.add({ f, owner }) },
            onStartup: { addListener: (f) => startupListeners.add({ f, owner }) },
            openOptionsPage: async () => { b.optionsOpened++; },
            sendMessage: (msg) => new Promise((resolve, reject) => {
                if (b.workerBroken) return reject(new Error('Could not establish connection. Receiving end does not exist.'));
                // Like Chrome: a message to a stopped worker starts it first.
                if (b.workerDead) b.startWorker();
                let settled = false;
                let keptOpen = false;
                const respond = (r) => { if (!settled) { settled = true; resolve(r); } };
                for (const { f } of messageListeners) {
                    if (f(structuredClone(msg), { id: EXT_ID }, respond) === true) keptOpen = true;
                }
                if (!settled && !keptOpen) reject(new Error('The message port closed before a response was received.'));
            })
        },
        storage: {
            session: area('session'),
            local: area('local'),
            onChanged: { addListener: (f) => changeListeners.add({ f, owner }) }
        },
        action: {
            setBadgeText: async ({ text }) => { b.badge.text = text; },
            setBadgeBackgroundColor: async ({ color }) => { b.badge.color = color; }
        },
        browsingData: {
            remove: async (opts, types) => {
                b.removeCalls.push({ opts: structuredClone(opts), types: structuredClone(types) });
                if (platform === 'firefox') {
                    // Firefox's schema and ext-browsingData.js.
                    const badType = Object.keys(types).find((t) => !FIREFOX_TYPES.includes(t));
                    if (badType) throw new Error(`Type error for parameter dataToRemove (Unexpected property "${badType}")`);
                    const badOption = Object.keys(opts).find((o) => !FIREFOX_OPTIONS.includes(o));
                    if (badOption) throw new Error(`Type error for parameter options (Unexpected property "${badOption}")`);
                    if (opts.originTypes && (opts.originTypes.protectedWeb || opts.originTypes.extension)) {
                        throw new Error('Firefox does not support protectedWeb or extension as originTypes.');
                    }
                    if (types.localStorage && 'since' in opts) throw new Error("Firefox does not support clearing localStorage with 'since'.");
                    return removeImpl(types, b.removeCalls.length, opts);
                }
                // Real Chrome: origin filters only work with cookies, storage and cache.
                if ((opts.origins || opts.excludeOrigins) && Object.keys(types).some((t) => !FILTERABLE.includes(t)
                    && !['appcache', 'pluginData', 'passwords'].includes(t))) {
                    throw new Error(NON_FILTERABLE_ERROR);
                }
                if (opts.origins && opts.excludeOrigins) throw new Error("Don't set both 'origins' and 'excludeOrigins' at the same time.");
                return removeImpl(types, b.removeCalls.length, opts);
            }
        },
        tabs: {
            create: ({ url }) => b.tabs.push(url),
            query: async () => (b.tab ? [structuredClone(b.tab)] : []),
            get: async (id) => {
                if (!b.tab || b.tab.id !== id) throw new Error(`No tab with id: ${id}.`);
                return structuredClone(b.tab);
            },
            reload: async (id) => { b.reloads.push(id); }
        }
    });

    b.deliverForeign = (msg) => { for (const { f } of messageListeners) f(msg, { id: 'someone-else' }, () => {}); };
    b.send = (msg) => b.chromeFor({}).runtime.sendMessage(msg);
    b.setSettings = (s) => b.chromeFor({}).storage.local.set({ settings: s });
    // The user navigates the tab elsewhere: activeTab access, and so the URL, is gone.
    b.navigateAway = () => { b.tab = { id: b.tab.id, incognito: false }; };

    b.startWorker = () => {
        const timers = fakeTimers();
        const owner = {};
        const ctx = { ...apiGlobal(b.chromeFor(owner)), console: { error() {} }, URL, Date, navigator: { userAgent }, ...timers.api };
        const bg = F.manifest.background;
        if (bg.service_worker) {
            // Chrome: a service worker that loads the shared files itself.
            ctx.importScripts = (...files) => { for (const f of files) vm.runInContext(F[{ 'platform.js': 'PLATFORM', 'settings.js': 'SETTINGS' }[f]], ctx); };
            vm.createContext(ctx);
            vm.runInContext(F.BG, ctx);
        } else {
            // Firefox: a background page running the manifest's scripts in order.
            vm.createContext(ctx);
            for (const f of bg.scripts) vm.runInContext(F[{ 'platform.js': 'PLATFORM', 'settings.js': 'SETTINGS', 'background.js': 'BG' }[f]], ctx);
        }
        b.worker = { owner, timers };
        b.workerDead = false;
        b.workerStarts++;
        return b.worker;
    };
    b.killWorker = () => {
        for (const set of [messageListeners, changeListeners, startupListeners]) {
            for (const l of [...set]) if (l.owner === b.worker.owner) set.delete(l);
        }
        b.workerDead = true;
    };
    b.browserStarted = async () => { for (const { f } of startupListeners) await f(); };

    const page = (script, ids, hiddenIds) => {
        const { els, document } = fakeDocument(ids, hiddenIds);
        const timers = fakeTimers();
        const clock = fakeClock();
        const owner = {};
        const pageListeners = {};
        const ctx = { document, navigator: { userAgent }, ...apiGlobal(b.chromeFor(owner)),
            console: { error() {} }, URL, Date: clock.Date, ...timers.api,
            window: { addEventListener: (e, f) => { (pageListeners[e] ||= []).push(f); } } };
        vm.createContext(ctx);
        vm.runInContext(F.PLATFORM, ctx);
        vm.runInContext(F.SETTINGS, ctx);
        vm.runInContext(script, ctx);
        return {
            els, timers, ctx, document,
            advance: (ms) => { clock.offset += ms; },
            click: async (id, event) => { if (!els[id].disabled && !els[id].hidden) await els[id].fire('click', event); },
            hide: async () => { (pageListeners.pagehide || []).forEach((f) => f()); await flush(); },
            close: () => { for (const l of [...changeListeners]) if (l.owner === owner) changeListeners.delete(l); }
        };
    };
    b.openPopup = async () => {
        const p = page(F.POPUP, ['complete', 'announce', 'scope', 'clearButton', 'siteButton', 'settingsButton', 'passwordsButton'],
            ['siteButton', 'passwordsButton']);
        p.els.clearButton.textContent = 'Clean';
        p.els.siteButton.textContent = 'This site only';
        await flush();
        return p;
    };
    b.openOptions = async ({ wait = true } = {}) => {
        const p = page(F.OPTIONS, ['range', 'rangeNote', 'groups', 'appsOption', 'includeApps', 'keepSection', 'keepSites', 'keepError',
            'cleanOnStartup', 'startupHint', 'saved']);
        if (wait) await flush();
        return p;
    };
    return b;
}

const deferred = () => { let resolve; const p = new Promise((a) => { resolve = a; }); return { p, resolve }; };
const settingsCtx = (platform = 'chrome', userAgent = UA(158)) => {
    const ctx = { URL, Date, navigator: { userAgent } };
    vm.createContext(ctx);
    vm.runInContext(FILES[platform].PLATFORM, ctx);
    vm.runInContext(FILES[platform].SETTINGS, ctx);
    return ctx;
};
const run = (ctx, code) => vm.runInContext(code, ctx);
// A deliberate confirmation: second click well after the first. Real browsers
// usually report it as part of a double-click (detail 2), so the fake does too.
const confirmClick = async (p, id) => { await p.click(id, { detail: 1 }); p.advance(800); await p.click(id, { detail: 2 }); await flush(); };

// ---------- settings.js ----------
section('settings.js');
{
    const s = settingsCtx();
    const parse = (t) => run(s, `parseSite(${JSON.stringify(t)})`);
    const cases = [
        ['mail.google.com', 'mail.google.com'], ['https://Mail.Google.com/inbox?x=1', 'mail.google.com'],
        ['  github.com  ', 'github.com'], ['http://localhost:3000/', 'localhost:3000'], ['localhost', 'localhost'],
        ['example.com:8443', 'example.com:8443'], ['https://example.com:443', 'example.com'], ['http://example.com:80', 'example.com'],
        ['ftp://example.com', null], ['chrome://settings', null], ['javascript:alert(1)', null], ['foo', null], ['', null],
        ['   ', null], ['http://', null], ['https://[::1]:8080', '[::1]:8080'], ['a b.com', null],
        ['xn--bcher-kva.example', 'xn--bcher-kva.example'], ['bücher.example', 'xn--bcher-kva.example'],
        ['5', null], ['0x7f', null], ['https://5', null], ['1.2.3', null], ['0x7f.1', null], ['0127.0.0.1', null],
        ['127.0.0.1', '127.0.0.1'], ['127.0.0.1:8080', '127.0.0.1:8080'], ['localhost:8080', 'localhost:8080'],
        ['user@evil.com', 'evil.com'], ['*.google.com', null], ['.com', null], ['.', null], ['..', null],
        ['a..b.com', null], ['-a.com', null], ['a-.com', null], ['%2e.com', null], ['github.com.', 'github.com'],
        ['exa_mple.com', 'exa_mple.com'], ['my-site.co.uk', 'my-site.co.uk'], ['com', null]
    ];
    for (const [input, want] of cases) check(`parseSite(${JSON.stringify(input)}) -> ${want}`, parse(input) === want, String(parse(input)));
    check('parseSite(non-string) -> null', run(s, 'parseSite(5)') === null && run(s, 'parseSite(null)') === null);

    const norm = (v) => JSON.parse(JSON.stringify(run(s, `normalizeSettings(${JSON.stringify(v)})`)));
    const defaults = norm(undefined);
    check('defaults: all time, everything, no apps, no keep-list, no startup',
        defaults.range === 'all' && Object.values(defaults.groups).every((x) => x === true) && Object.keys(defaults.groups).length === 6
        && defaults.includeApps === false && defaults.keepSites.length === 0 && defaults.cleanOnStartup === false);
    for (const garbage of [null, 42, 'x', [], { range: 'forever', groups: 'all', includeApps: 'yes', keepSites: 'a.com', cleanOnStartup: 1 }]) {
        check(`garbage settings ${JSON.stringify(garbage)} -> defaults`, JSON.stringify(norm(garbage)) === JSON.stringify(defaults));
    }
    const mixed = norm({ range: 'week', groups: { history: false, bogus: false }, keepSites: ['GitHub.com', 'github.com', 'nope', 5, 'https://a.org/x', '*.x.com'] });
    check('partial settings keep valid values', mixed.range === 'week' && mixed.groups.history === false && mixed.groups.cookies === true && !('bogus' in mixed.groups));
    check('keep-list normalized, deduped, invalid dropped', JSON.stringify(mixed.keepSites) === JSON.stringify(['github.com', 'a.org']), JSON.stringify(mixed.keepSites));

    const build = (settings, site, now = 1e12) => JSON.parse(JSON.stringify(run(s, `buildRequests(normalizeSettings(${JSON.stringify(settings)}), ${JSON.stringify(site)}, ${now})`)));
    let r = build({}, null);
    check('default: one request with all 14 types, all time',
        r.length === 1 && ALL_TYPES.every((t) => r[0].dataToRemove[t]) && Object.keys(r[0].dataToRemove).length === 14 && !('since' in r[0].options)
        && r[0].options.originTypes.protectedWeb === false && !('origins' in r[0].options) && !('excludeOrigins' in r[0].options));
    r = build({ range: 'week' }, null);
    check('range: last 7 days', r[0].options.since === 1e12 - 7 * DAY);
    r = build({ range: 'hour' }, null);
    check('range: last hour', r[0].options.since === 1e12 - 3600000);
    r = build({ groups: { ...NONE, history: true } }, null);
    check('only history selected', r.length === 1 && JSON.stringify(Object.keys(r[0].dataToRemove)) === '["history"]');
    check('nothing selected -> no requests', build({ groups: NONE }, null).length === 0);
    check('installed apps option', build({ includeApps: true }, null)[0].options.originTypes.protectedWeb === true);
    r = build({ keepSites: ['mail.google.com'] }, null);
    const filtered = r.find((q) => q.options.excludeOrigins);
    const rest = r.find((q) => !q.options.excludeOrigins);
    check('keep-list: filtered request excludes both schemes',
        JSON.stringify(filtered.options.excludeOrigins) === JSON.stringify(['https://mail.google.com', 'http://mail.google.com']));
    check('keep-list: filtered request has cookies, storage, WebSQL and cache only',
        Object.keys(filtered.dataToRemove).sort().join() === [...FILTERABLE].sort().join());
    check('keep-list: history, passwords etc. in a separate unfiltered request',
        ['history', 'downloads', 'formData', 'passwords', 'appcache', 'pluginData'].every((t) => rest.dataToRemove[t]) && !rest.options.excludeOrigins);
    r = build({ keepSites: ['a.com'], groups: { ...NONE, history: true } }, null);
    check('keep-list with no site data selected -> no filtered request', r.length === 1 && !r[0].options.excludeOrigins);
    r = build({ range: 'day' }, 'https://mail.google.com');
    check('site only: both schemes, all time, site-data types, apps included',
        r.length === 1 && JSON.stringify(r[0].options.origins) === '["https://mail.google.com","http://mail.google.com"]' && !('since' in r[0].options)
        && r[0].options.originTypes.protectedWeb === true && Object.keys(r[0].dataToRemove).sort().join() === [...FILTERABLE].sort().join());
    r = build({}, 'http://localhost:8080');
    check('site only keeps the port', JSON.stringify(r[0].options.origins) === '["https://localhost:8080","http://localhost:8080"]');

    const old = settingsCtx('chrome', UA(120));
    const describe = (settings, blocked) => run(blocked ? s : old, `describeSettings(normalizeSettings(${JSON.stringify(settings)}))`);
    check('description: everything, Chrome 158', describe({}, true) === 'Deletes all browsing history, download history, cookies and site data, cached images and files and autofill form data.');
    check('description: passwords on old Chrome', /and saved passwords\.$/.test(describe({}, false)));
    check('description: keep-list only mentioned with cookies', /Keeps 1 site signed in\.$/.test(describe({ keepSites: ['a.com'] }, true))
        && !/Keeps/.test(describe({ keepSites: ['a.com'], groups: { ...NONE, cache: true } }, true)));
    check('description: nothing -> null', describe({ groups: NONE }, true) === null && describe({ groups: { ...NONE, passwords: true } }, true) === null);

    // Fuzz: every selected type requested exactly once, and no request that
    // Chrome would reject (filters with other types, or both filters).
    const groupTypes = JSON.parse(JSON.stringify(run(s, 'PLATFORM.groupTypes')));
    const ranges = ['hour', 'day', 'week', 'month', 'all'];
    let fuzzOk = true;
    let fuzzMsg = '';
    let seed = 12345;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let i = 0; i < 3000 && fuzzOk; i++) {
        const groups = Object.fromEntries(Object.keys(groupTypes).map((g) => [g, rand() < 0.5]));
        const settings = { range: ranges[Math.floor(rand() * 5)], groups, includeApps: rand() < 0.5,
            keepSites: rand() < 0.5 ? ['a.com', 'b.org'].slice(0, 1 + Math.floor(rand() * 2)) : [] };
        const site = rand() < 0.2 ? 'https://x.example' : null;
        const reqs = build(settings, site);
        const want = site ? FILTERABLE : Object.entries(groups).filter(([, on]) => on).flatMap(([g]) => groupTypes[g]);
        const got = reqs.flatMap((q) => Object.keys(q.dataToRemove));
        for (const q of reqs) {
            const types = Object.keys(q.dataToRemove);
            if (!types.length) { fuzzOk = false; fuzzMsg = 'empty request'; }
            if ((q.options.origins || q.options.excludeOrigins) && !types.every((t) => FILTERABLE.includes(t))) { fuzzOk = false; fuzzMsg = `mixed filter ${JSON.stringify(q)}`; }
            if (q.options.origins && q.options.excludeOrigins) { fuzzOk = false; fuzzMsg = 'origins + excludeOrigins'; }
        }
        if (got.length !== new Set(got).size || got.sort().join() !== [...want].sort().join()) { fuzzOk = false; fuzzMsg = `types ${got} vs ${want}`; }
    }
    check('fuzz 3000 random settings: valid, complete, no duplicate requests', fuzzOk, fuzzMsg);
}

// ---------- popup + service worker ----------
section('clean everything');
{
    const b = makeBrowser(); b.startWorker(); const p = await b.openPopup();
    check('scope text by default', p.els.scope.textContent === 'Deletes all browsing history, download history, cookies and site data, cached images and files and autofill form data.', p.els.scope.textContent);
    await p.click('clearButton'); await flush();
    check('first click only asks for confirmation', b.removeCalls.length === 0 && p.els.clearButton.textContent === 'Click again to confirm');
    check('confirmation prompt announced to screen readers', p.els.announce.textContent === 'Click again to confirm');
    p.timers.fire((t) => t.ms === 4000); await flush();
    check('confirmation expires and resets', p.els.clearButton.textContent === 'Clean' && p.els.announce.textContent === '');
    await p.click('clearButton'); p.advance(800); await flush();
    check('click after expiry asks again', b.removeCalls.length === 0);
    await p.click('clearButton'); await flush();
    check('second click cleans', b.removeCalls.length === 1);
    check('popup shows Cleaned at <time>', /^Cleaned at .+\.$/.test(p.els.complete.textContent), p.els.complete.textContent);
    check('button re-enabled and reset', !p.els.clearButton.disabled && p.els.clearButton.textContent === 'Clean');
    check('badge cleared while popup is open', b.badge.text === '');
    check('all 14 types, web data only', ALL_TYPES.every((t) => b.removeCalls[0].types[t]) && b.removeCalls[0].opts.originTypes.protectedWeb === false);
    check('no tab reload for a full clean', b.reloads.length === 0);
}

section('confirmation can not be bypassed');
{
    const b = makeBrowser(); b.startWorker(); const p = await b.openPopup();
    await p.click('clearButton'); await p.click('clearButton'); await flush();
    check('double-click does not clean', b.removeCalls.length === 0 && p.els.clearButton.textContent === 'Click again to confirm');
    for (let i = 0; i < 20; i++) { p.advance(20); await p.click('clearButton'); }
    await flush();
    check('held Enter (20 repeats over 400ms) does not clean', b.removeCalls.length === 0);
    // A real browser reports a deliberate second click as detail 2 when it
    // falls inside the OS double-click interval; it must still confirm.
    p.advance(200); await p.click('clearButton', { detail: 2 }); await flush();
    check('confirming click inside the OS double-click interval still cleans', b.removeCalls.length === 1);
    check('popup shows the result', /^Cleaned at /.test(p.els.complete.textContent), p.els.complete.textContent);
}

section('focus');
{
    const d = deferred();
    const b = makeBrowser({ removeImpl: () => d.p }); b.startWorker(); const p = await b.openPopup();
    p.els.clearButton.focus();
    await confirmClick(p, 'clearButton');
    check('focus drops while the button is disabled', p.document.activeElement === p.document.body);
    d.resolve(); await flush();
    check('focus returns to Clean afterwards', p.document.activeElement === p.els.clearButton);
}

section('settings drive the clean');
{
    const b = makeBrowser(); b.startWorker();
    await b.setSettings({ range: 'week', keepSites: ['mail.google.com', 'github.com'], includeApps: true });
    const p = await b.openPopup();
    check('scope text: range and keep-list', /from the last 7 days\. Keeps 2 sites signed in\.$/.test(p.els.scope.textContent), p.els.scope.textContent);
    const before = Date.now();
    await confirmClick(p, 'clearButton');
    check('two requests, neither rejected by Chrome', b.removeCalls.length === 2 && b.stores.session.status.state === 'done', JSON.stringify(b.stores.session.status));
    const f = b.removeCalls.find((c) => c.opts.excludeOrigins);
    check('keep-list sent as excludeOrigins', f && f.opts.excludeOrigins.includes('https://github.com'));
    check('range applied to every request', b.removeCalls.every((c) => Math.abs(c.opts.since - (before - 7 * DAY)) < 5000));
    check('installed apps option applied', b.removeCalls.every((c) => c.opts.originTypes.protectedWeb === true));
}
{
    const b = makeBrowser(); b.startWorker();
    await b.setSettings({ groups: NONE });
    const p = await b.openPopup();
    check('nothing selected: Clean disabled with a pointer to Settings', p.els.clearButton.disabled && /Choose what to clear in Settings/.test(p.els.scope.textContent));
    await b.send({ type: 'clean' }); await flush();
    check('nothing selected: direct request reports an error, deletes nothing', b.removeCalls.length === 0 && b.stores.session.status.state === 'error');
    check('nothing selected: button stays disabled after the error', p.els.clearButton.disabled);
}
{
    const b = makeBrowser({ chromeMajor: 158 }); b.startWorker();
    await b.setSettings({ groups: { ...NONE, passwords: true } });
    const p = await b.openPopup();
    check('only passwords on Chrome 158: Clean disabled, link shown', p.els.clearButton.disabled && !p.els.passwordsButton.hidden);
}

section('administrator blocks deleting history');
{
    const b = makeBrowser({ removeImpl: async (types) => { if (types.history || types.downloads) throw new Error(POLICY_ERROR); } });
    b.startWorker(); const p = await b.openPopup();
    await confirmClick(p, 'clearButton');
    const last = b.removeCalls[b.removeCalls.length - 1];
    check('policy: retried without history and downloads', b.removeCalls.length === 2 && !last.types.history && !last.types.downloads && last.types.cookies);
    check('policy: reported as done, with a note', /^Cleaned at .*History and downloads weren't cleared: your administrator doesn't allow it\.$/.test(p.els.complete.textContent), p.els.complete.textContent);
}
{
    const b = makeBrowser({ removeImpl: async (types) => { if (types.history || types.downloads) throw new Error(POLICY_ERROR); } });
    b.startWorker(); await b.setSettings({ keepSites: ['a.com'] });
    await b.send({ type: 'clean' }); await flush();
    check('policy + keep-list: site data cleared, the rest retried', b.stores.session.status.state === 'done' && b.removeCalls.length === 3 && b.stores.session.status.note);
}
{
    const b = makeBrowser({ removeImpl: async (types) => { if (types.history || types.downloads) throw new Error(POLICY_ERROR); } });
    b.startWorker(); await b.setSettings({ groups: { ...NONE, history: true, downloads: true } });
    await b.send({ type: 'clean' }); await flush();
    check('policy + only history selected: nothing else to send, note shown', b.removeCalls.length === 1 && b.stores.session.status.state === 'done' && b.stores.session.status.note);
}
{
    let n = 0;
    const b = makeBrowser({ removeImpl: async () => { n++; throw new Error(POLICY_ERROR); } }); b.startWorker();
    await b.send({ type: 'clean' }); await flush();
    check('policy error that persists: gives up with an error, no endless retries', n <= 2 && b.stores.session.status.state === 'error');
}

section('this site only');
{
    const b = makeBrowser(); b.startWorker(); const p = await b.openPopup();
    check('site link shown on a website', !p.els.siteButton.hidden && /mail\.google\.com/.test(p.els.siteButton.title));
    await p.click('siteButton'); await flush();
    check('site link asks for confirmation naming the site', p.els.siteButton.textContent === 'Click again to clear mail.google.com' && b.removeCalls.length === 0);
    await p.click('clearButton'); await flush();
    check('arming Clean disarms the site link', p.els.siteButton.textContent === 'This site only' && p.els.clearButton.textContent === 'Click again to confirm');
    await p.click('siteButton'); await flush();
    check('arming the site link disarms Clean', p.els.clearButton.textContent === 'Clean' && b.removeCalls.length === 0);
    p.advance(800); await p.click('siteButton'); await flush();
    const c = b.removeCalls[0];
    check('site clean: both schemes, site-data types', b.removeCalls.length === 1
        && JSON.stringify(c.opts.origins) === '["https://mail.google.com","http://mail.google.com"]' && Object.keys(c.types).every((t) => FILTERABLE.includes(t)));
    check('site clean reloads the tab', JSON.stringify(b.reloads) === '[7]');
    check('popup shows Cleared <site>', /^Cleared mail\.google\.com at /.test(p.els.complete.textContent), p.els.complete.textContent);
}
for (const [label, tab] of [['chrome:// page', { id: 1, url: 'chrome://newtab/' }], ['no tab access', { id: 1 }],
    ['file:// page', { id: 1, url: 'file:///Users/x/a.html' }], ['no tab', null],
    ['incognito tab', { id: 1, url: 'https://a.example/', incognito: true }]]) {
    const b = makeBrowser({ tab }); b.startWorker(); const p = await b.openPopup();
    check(`site link hidden on ${label}`, p.els.siteButton.hidden);
}
{
    const d = deferred();
    const b = makeBrowser({ removeImpl: () => d.p }); b.startWorker(); const p = await b.openPopup();
    await confirmClick(p, 'siteButton');
    b.navigateAway(); d.resolve(); await flush();
    check('no reload if the user navigated away during the clean', b.reloads.length === 0 && b.stores.session.status.state === 'done');
}
{
    const d = deferred();
    const b = makeBrowser({ removeImpl: () => d.p }); b.startWorker(); const p = await b.openPopup();
    await confirmClick(p, 'siteButton');
    b.tab = { id: 7, url: 'https://other.example/' }; d.resolve(); await flush();
    check('no reload if the tab is now on another site', b.reloads.length === 0);
}
{
    const d = deferred();
    const b = makeBrowser({ removeImpl: () => d.p }); b.startWorker(); const p = await b.openPopup();
    await confirmClick(p, 'siteButton');
    b.tab = null; d.resolve(); await flush();
    check('tab closed during the clean: no reload, still done', b.reloads.length === 0 && b.stores.session.status.state === 'done');
}
{
    const b = makeBrowser(); b.startWorker(); await flush();
    for (const url of ['javascript:alert(1)', 'chrome://settings', 'not a url', undefined, 'file:///etc/passwd']) {
        const r = await b.send({ type: 'cleanSite', url, tabId: 1 });
        check(`cleanSite refuses ${url}`, r.started === false);
    }
    check('refused site requests delete nothing', b.removeCalls.length === 0);
}
{
    const b = makeBrowser(); b.startWorker(); await flush();
    await b.send({ type: 'cleanSite', url: 'https://a.example/x', tabId: 'bad' }); await flush();
    check('non-integer tabId: cleans but does not reload', b.removeCalls.length === 1 && b.reloads.length === 0);
}
{
    const b = makeBrowser({ removeImpl: async () => { throw new Error('boom'); } }); b.startWorker(); await flush();
    await b.send({ type: 'cleanSite', url: 'https://mail.google.com/x', tabId: 7 }); await flush();
    check('failed site clean: no reload, error status', b.reloads.length === 0 && b.stores.session.status.state === 'error');
}

section('popup closed mid-clean');
{
    const d = deferred();
    const b = makeBrowser({ removeImpl: () => d.p }); const w = b.startWorker(); let p = await b.openPopup();
    await confirmClick(p, 'clearButton');
    check('badge shows progress', b.badge.text === '…');
    check('buttons disabled while cleaning', p.els.clearButton.disabled && p.els.siteButton.disabled && p.els.complete.textContent === 'Cleaning...');
    p.close();
    w.timers.fire((t) => t.interval); w.timers.fire((t) => t.interval); await flush();
    check('keepalive pings while cleaning', b.platformInfoCalls === 2);
    p = await b.openPopup();
    check('reopened popup shows clean still running', p.els.complete.textContent === 'Cleaning...' && p.els.clearButton.disabled);
    p.close();
    d.resolve(); await flush();
    check('badge shows success after popup closed', b.badge.text === '✓' && b.badge.color === '#188038');
    check('keepalive stopped after clean', [...w.timers.timers.values()].every((t) => !t.interval));
    p = await b.openPopup();
    check('next popup shows result and clears badge', /^Cleaned at /.test(p.els.complete.textContent) && b.badge.text === '');
}

section('concurrency');
{
    const d = deferred();
    const b = makeBrowser({ removeImpl: () => d.p }); b.startWorker(); await flush();
    const responses = await Promise.all(Array.from({ length: 50 }, (_, i) =>
        b.send({ type: i % 2 ? 'clean' : 'cleanSite', url: 'https://a.example', tabId: 1 })));
    await flush();
    check('50 mixed requests at once -> 1 clean', b.removeCalls.length === 1);
    check('the other 49 are told a clean is already running', responses.filter((r) => r.started).length === 1 && responses.filter((r) => r.busy).length === 49);
    d.resolve(); await flush();
    await b.send({ type: 'clean' }); await flush();
    check('a new clean can start after the first finishes', b.removeCalls.length === 2);
}
{
    const d = deferred();
    const b = makeBrowser({ removeImpl: () => d.p }); b.startWorker(); const p = await b.openPopup();
    await p.click('clearButton'); await flush();
    await b.send({ type: 'clean' }); await flush();
    check('a clean started elsewhere disarms and disables this popup', p.els.clearButton.textContent === 'Clean' && p.els.clearButton.disabled);
    d.resolve(); await flush();
}

section('errors');
{
    const b = makeBrowser({ removeImpl: async () => { throw new Error('boom'); } }); b.startWorker(); const p = await b.openPopup();
    await confirmClick(p, 'clearButton');
    check('error shown in popup', p.els.complete.textContent === 'Error: boom');
    check('button usable after error', !p.els.clearButton.disabled);
    check('no retry on unrelated error', b.removeCalls.length === 1);
}
{
    const b = makeBrowser({ removeImpl: async (t, n) => { if (n === 1) throw new Error('first failed'); } }); b.startWorker();
    await b.setSettings({ keepSites: ['a.com'] });
    await b.send({ type: 'clean' }); await flush();
    check('first of two requests fails -> stop, report error', b.removeCalls.length === 1 && b.stores.session.status.message === 'first failed');
}
{
    const b = makeBrowser({ removeImpl: async () => { throw 'weird'; } }); b.startWorker(); await flush();
    await b.send({ type: 'clean' }); await flush();
    check('error badge when popup closed', b.badge.text === '!' && b.badge.color === '#d93025');
    const p = await b.openPopup();
    check('non-Error rejection shown on reopen', p.els.complete.textContent === 'Error: weird' && b.badge.text === '');
}
{
    const b = makeBrowser({ removeImpl: async (types) => {
        if (['webSQL', 'passwords', 'appcache', 'pluginData'].some((t) => t in types)) throw new Error("Error at parameter 'dataToRemove': Unexpected property: 'webSQL'.");
    } }); b.startWorker();
    await b.setSettings({ keepSites: ['a.com'] });
    await b.send({ type: 'clean' }); await flush();
    const legacyFree = b.removeCalls.filter((c) => !['appcache', 'webSQL', 'pluginData', 'passwords'].some((t) => t in c.types));
    check('future Chrome rejects legacy keys -> retried without them', b.stores.session.status.state === 'done' && legacyFree.length === 2, JSON.stringify(b.stores.session.status));
    check('retry keeps the same options', legacyFree.some((c) => c.opts.excludeOrigins) && legacyFree.some((c) => !c.opts.excludeOrigins));
}
{
    const b = makeBrowser({ removeImpl: async (types) => { if ('passwords' in types) throw new Error('Unexpected property: passwords'); } }); b.startWorker();
    await b.setSettings({ groups: { ...NONE, passwords: true } });
    await b.send({ type: 'clean' }); await flush();
    check('only legacy types and all rejected -> no empty request sent', b.removeCalls.length === 1 && b.stores.session.status.state === 'done');
}

section('worker lifecycle');
{
    const b = makeBrowser({ removeImpl: () => new Promise(() => {}) }); b.startWorker(); let p = await b.openPopup();
    await confirmClick(p, 'siteButton');
    p.close(); b.killWorker();
    // No manual restart: opening the popup must wake the worker by itself.
    p = await b.openPopup();
    check('opening the popup restarts a stopped worker', b.workerStarts === 2);
    check('popup shows the interrupted clean instead of hanging', /^Error: The last clean was interrupted/.test(p.els.complete.textContent), p.els.complete.textContent);
    check('buttons usable after interruption', !p.els.clearButton.disabled && !p.els.siteButton.disabled);
    check('badge shows the error', b.badge.text === '');
}
{
    const d = deferred();
    const b = makeBrowser({ removeImpl: () => d.p }); b.startWorker(); let p = await b.openPopup();
    await confirmClick(p, 'clearButton'); p.close();
    p = await b.openPopup();
    check('popup ping does not flag a clean that is really running', p.els.complete.textContent === 'Cleaning...' && b.workerStarts === 1);
    d.resolve(); await flush();
}
{
    const b = makeBrowser(); b.startWorker(); b.killWorker(); b.workerBroken = true; const p = await b.openPopup();
    await confirmClick(p, 'clearButton');
    check('broken worker reported in popup', /^Error: Could not establish connection/.test(p.els.complete.textContent) && !p.els.clearButton.disabled);
}
{
    const b = makeBrowser(); b.startWorker(); await flush();
    await b.browserStarted(); await flush();
    check('startup: no clean when the option is off', b.removeCalls.length === 0);
    await b.setSettings({ cleanOnStartup: true, range: 'day' });
    await b.browserStarted(); await flush();
    check('startup: cleans when the option is on, using settings', b.removeCalls.length === 1 && b.removeCalls[0].opts.since > 0);
}

section('messages');
{
    const b = makeBrowser(); b.startWorker(); await flush();
    b.deliverForeign({ type: 'clean' });
    b.deliverForeign({ type: 'cleanSite', url: 'https://a.example' });
    for (const m of [{ type: 'nope' }, null, 'clean', 42]) await b.send(m).catch(() => {});
    await flush();
    check('foreign and malformed messages ignored', b.removeCalls.length === 0);
    const r = await b.send({ type: 'status' });
    check('status message answers', r && r.running === false);
}

section('old results are cleared');
{
    const b = makeBrowser(); b.startWorker(); let p = await b.openPopup();
    await confirmClick(p, 'clearButton');
    check('result shown after a clean', /^Cleaned at /.test(p.els.complete.textContent));
    await p.click('clearButton'); await flush();
    check('arming again clears the old result', p.els.complete.textContent === '' && p.els.clearButton.textContent === 'Click again to confirm');
    p.timers.fire((t) => t.ms === 4000); await flush();
    check('result stays cleared after the prompt expires', p.els.complete.textContent === '');
    p.close();
    p = await b.openPopup();
    check('reopening after seeing the result: popup is blank', p.els.complete.textContent === '' && !p.els.clearButton.disabled);
}
{
    const b = makeBrowser(); b.startWorker(); let p = await b.openPopup();
    await confirmClick(p, 'siteButton');
    p.close();
    p = await b.openPopup();
    check('site-clean result not repeated either', p.els.complete.textContent === '');
}
{
    const d = deferred();
    const b = makeBrowser({ removeImpl: () => d.p }); b.startWorker(); let p = await b.openPopup();
    await confirmClick(p, 'clearButton'); p.close();
    p = await b.openPopup();
    check('running clean is shown every time', p.els.complete.textContent === 'Cleaning...');
    p.close();
    d.resolve(); await flush();
    p = await b.openPopup();
    check('result that finished while closed is shown once', /^Cleaned at /.test(p.els.complete.textContent));
    p.close();
    p = await b.openPopup();
    check('...and not on the next open', p.els.complete.textContent === '');
    p.close();
    await b.send({ type: 'clean' }); await flush();
    p = await b.openPopup();
    check('a newer clean is shown again', /^Cleaned at /.test(p.els.complete.textContent));
}
{
    const b = makeBrowser({ removeImpl: async () => { throw new Error('boom'); } }); b.startWorker(); let p = await b.openPopup();
    await confirmClick(p, 'clearButton');
    check('error shown', p.els.complete.textContent === 'Error: boom');
    p.close();
    p = await b.openPopup();
    check('seen error not repeated', p.els.complete.textContent === '');
}
{
    const b = makeBrowser({ removeImpl: () => new Promise(() => {}) }); b.startWorker(); let p = await b.openPopup();
    await confirmClick(p, 'clearButton'); p.close(); b.killWorker();
    p = await b.openPopup();
    check('interrupted clean reported', /^Error: The last clean was interrupted/.test(p.els.complete.textContent));
    p.close();
    p = await b.openPopup();
    check('interrupted message shown only once', p.els.complete.textContent === '');
}
{
    const b = makeBrowser({ platform: 'firefox' }); b.startWorker(); let p = await b.openPopup();
    await confirmClick(p, 'clearButton'); p.close();
    p = await b.openPopup();
    check('firefox: seen result not repeated', p.els.complete.textContent === '');
}

section('popup details');
for (const [v, shown] of [[158, true], [144, true], [143, false], [110, false]]) {
    const b = makeBrowser({ chromeMajor: v }); b.startWorker(); const p = await b.openPopup();
    check(`passwords link ${shown ? 'shown' : 'hidden'} on Chrome ${v}`, p.els.passwordsButton.hidden === !shown);
    check(`scope text ${shown ? 'omits' : 'mentions'} passwords on Chrome ${v}`, /saved passwords/.test(p.els.scope.textContent) === !shown, p.els.scope.textContent);
    if (shown) { await p.click('passwordsButton'); check(`opens delete-data page on Chrome ${v}`, b.tabs[0] === 'chrome://settings/clearBrowserData'); }
}
{
    const b = makeBrowser(); b.startWorker();
    await b.setSettings({ groups: { ...NONE, history: true, cookies: true } });
    const p = await b.openPopup();
    check('passwords link hidden when passwords not selected', p.els.passwordsButton.hidden);
    await p.click('settingsButton');
    check('Settings link opens the settings page', b.optionsOpened === 1);
}
{
    const b = makeBrowser(); b.startWorker();
    await b.chromeFor({}).storage.session.set({ status: { state: 'done', at: Date.now() - 3 * DAY } });
    const p = await b.openPopup();
    check('old result includes the date', /^Cleaned at [A-Za-z]{3} \d{1,2}, /.test(p.els.complete.textContent), p.els.complete.textContent);
}
{
    const b = makeBrowser(); b.startWorker(); const p = await b.openPopup();
    check('fresh popup: no status, buttons enabled', p.els.complete.textContent === '' && !p.els.clearButton.disabled);
}

// ---------- settings page ----------
section('settings page');
{
    const b = makeBrowser({ chromeMajor: 158 }); const o = await b.openOptions();
    const box = (id) => o.els.groups.children.find((l) => l.children[0].id === `group-${id}`).children[0];
    check('5 time ranges, default All time', o.els.range.children.length === 5 && o.els.range.value === 'all');
    check('6 data groups, all ticked by default', o.els.groups.children.length === 6 && o.els.groups.children.every((l) => l.children[0].checked));
    const pw = o.els.groups.children.find((l) => l.children[0].id === 'group-passwords');
    check('passwords note on Chrome 158', pw.children.some((c) => /no longer lets extensions/.test(c.textContent || '')));
    check('startup hint empty while the option is off', o.els.startupHint.textContent === '');

    o.els.range.value = 'month';
    box('history').checked = false;
    o.els.includeApps.checked = true;
    o.els.cleanOnStartup.checked = true;
    await o.els.cleanOnStartup.fire('change'); await flush();
    check('startup hint says what will be deleted', /^Each time Chrome starts: Deletes download history, .* from the last 4 weeks\.$/.test(o.els.startupHint.textContent), o.els.startupHint.textContent);

    o.els.keepSites.value = 'Mail.Google.com\n\nhttps://github.com/me\nnot a site\nchrome://x\n*.x.com\ngithub.com';
    await o.els.keepSites.fire('change'); await flush();
    const saved = b.stores.local.settings;
    check('settings saved', saved.range === 'month' && saved.groups.history === false && saved.includeApps === true && saved.cleanOnStartup === true);
    check('keep-list saved normalized and deduped', JSON.stringify(saved.keepSites) === '["mail.google.com","github.com"]', JSON.stringify(saved.keepSites));
    check('invalid sites reported', o.els.keepError.textContent === 'Not saved, not a website address: not a site, chrome://x, *.x.com', o.els.keepError.textContent);
    check('"Saved" shown then cleared', o.els.saved.textContent === 'Saved' && (o.timers.fire((t) => t.ms === 1500), o.els.saved.textContent === ''));

    const o2 = await b.openOptions();
    check('reopened settings show saved values', o2.els.range.value === 'month' && o2.els.keepSites.value === 'mail.google.com\ngithub.com'
        && o2.els.cleanOnStartup.checked && !o2.els.groups.children.find((l) => l.children[0].id === 'group-history').children[0].checked);
    o2.els.keepSites.value = 'github.com';
    await o2.els.keepSites.fire('change'); await flush();
    check('fixing the keep-list clears the error', o2.els.keepError.textContent === '' && JSON.stringify(b.stores.local.settings.keepSites) === '["github.com"]');
}
{
    const b = makeBrowser(); const o = await b.openOptions();
    o.els.keepSites.value = 'mail.google.com';
    await o.els.keepSites.fire('input'); await flush();
    check('typing alone does not save instantly', !b.stores.local.settings);
    o.timers.fire((t) => t.ms === 400); await flush();
    check('typing saves after a short pause, no blur needed', JSON.stringify(b.stores.local.settings.keepSites) === '["mail.google.com"]');
}
{
    const b = makeBrowser(); const o = await b.openOptions();
    o.els.keepSites.value = 'github.com';
    await o.els.keepSites.fire('input');
    await o.hide();
    check('closing the page right after typing still saves', JSON.stringify(b.stores.local.settings.keepSites) === '["github.com"]');
}
{
    const b = makeBrowser(); const o = await b.openOptions();
    o.els.keepSites.value = 'a.com';
    await o.els.keepSites.fire('input');
    o.document.visibilityState = 'hidden'; o.document.fire('visibilitychange'); await flush();
    check('hiding the page right after typing still saves', JSON.stringify(b.stores.local.settings.keepSites) === '["a.com"]');
}
{
    const b = makeBrowser(); await b.setSettings({ keepSites: ['keep.me'], range: 'week' });
    // Closed before the saved settings finished loading: must not save a blank form.
    const o = await b.openOptions({ wait: false });
    o.document.visibilityState = 'hidden'; o.document.fire('visibilitychange');
    await o.hide();
    check('closing before settings load does not wipe them', JSON.stringify(b.stores.local.settings) === JSON.stringify({ keepSites: ['keep.me'], range: 'week' }));
    check('the page still loads the saved values', o.els.keepSites.value === 'keep.me' && o.els.range.value === 'week');
}
{
    const b = makeBrowser({ chromeMajor: 120 }); const o = await b.openOptions();
    const pw = o.els.groups.children.find((l) => l.children[0].id === 'group-passwords');
    check('no passwords note on Chrome 120', pw.children.length === 2);
}

// ---------- Firefox ----------
section('firefox: settings.js');
{
    const s = settingsCtx('firefox', FIREFOX_UA(145));
    const build = (settings, site, now = 1e12) => JSON.parse(JSON.stringify(run(s, `buildRequests(normalizeSettings(${JSON.stringify(settings)}), ${JSON.stringify(site)}, ${now})`)));
    const ffTypes = ['history', 'downloads', 'cookies', 'localStorage', 'indexedDB', 'serviceWorkers', 'cache', 'formData', 'passwords'];
    let r = build({}, null);
    check('firefox default: one request, only Firefox data types, no since, no originTypes',
        r.length === 1 && Object.keys(r[0].dataToRemove).sort().join() === [...ffTypes].sort().join()
        && Object.keys(r[0].options).length === 0);
    r = build({ includeApps: true, keepSites: ['mail.google.com'] }, null);
    check('firefox: installed-apps and keep-list settings are not sent', r.length === 1 && Object.keys(r[0].options).length === 0);
    r = build({ range: 'week' }, null);
    check('firefox ranged clean: since set, localStorage/indexedDB/serviceWorkers skipped, cookies and cache kept',
        r.length === 1 && r[0].options.since === 1e12 - 7 * DAY && !r[0].dataToRemove.localStorage && !r[0].dataToRemove.indexedDB
        && !r[0].dataToRemove.serviceWorkers && r[0].dataToRemove.cookies && r[0].dataToRemove.cache);
    r = build({ range: 'hour', groups: { ...NONE, cookies: true } }, null);
    check('firefox ranged, cookies group only: just cookies', r.length === 1 && Object.keys(r[0].dataToRemove).join() === 'cookies');
    r = build({}, 'https://mail.google.com');
    check('firefox site only: hostnames, site types, nothing else',
        r.length === 1 && JSON.stringify(r[0].options) === '{"hostnames":["mail.google.com"]}'
        && Object.keys(r[0].dataToRemove).sort().join() === ['cache', 'cookies', 'indexedDB', 'localStorage', 'serviceWorkers'].join());
    r = build({}, 'http://localhost:8080');
    check('firefox site only: hostname without port', JSON.stringify(r[0].options.hostnames) === '["localhost"]');
    const describe = (settings) => run(s, `describeSettings(normalizeSettings(${JSON.stringify(settings)}))`);
    check('firefox description includes passwords', /and saved passwords\.$/.test(describe({})));
    check('firefox description never mentions the keep-list', !/Keeps/.test(describe({ keepSites: ['a.com'] })));
    check('firefox: passwords never blocked', run(s, 'passwordsBlocked()') === false);

    // Fuzz: no request Firefox's schema or implementation would reject.
    const ranges = ['hour', 'day', 'week', 'month', 'all'];
    let ok = true;
    let msg = '';
    let seed = 777;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let i = 0; i < 3000 && ok; i++) {
        const groups = Object.fromEntries(GROUP_IDS.map((g) => [g, rand() < 0.5]));
        const settings = { range: ranges[Math.floor(rand() * 5)], groups, includeApps: rand() < 0.5, keepSites: rand() < 0.5 ? ['a.com'] : [] };
        for (const q of build(settings, rand() < 0.2 ? 'https://x.example:8443' : null)) {
            const types = Object.keys(q.dataToRemove);
            if (!types.length) { ok = false; msg = 'empty request'; }
            if (types.some((t) => !FIREFOX_TYPES.includes(t))) { ok = false; msg = `type ${types}`; }
            if (Object.keys(q.options).some((o) => !FIREFOX_OPTIONS.includes(o))) { ok = false; msg = `option ${JSON.stringify(q.options)}`; }
            if (q.options.originTypes) { ok = false; msg = 'originTypes sent'; }
            if (q.dataToRemove.localStorage && 'since' in q.options) { ok = false; msg = 'localStorage with since'; }
        }
    }
    check('firefox fuzz 3000 random settings: nothing Firefox would reject', ok, msg);
}

section('firefox: popup and background page');
{
    const b = makeBrowser({ platform: 'firefox' }); b.startWorker(); const p = await b.openPopup();
    check('firefox scope text includes passwords', /and saved passwords\.$/.test(p.els.scope.textContent), p.els.scope.textContent);
    check('firefox: no passwords-settings link', p.els.passwordsButton.hidden);
    await confirmClick(p, 'clearButton');
    check('firefox full clean succeeds', b.removeCalls.length === 1 && /^Cleaned at /.test(p.els.complete.textContent), p.els.complete.textContent);
    check('firefox badge cleared while popup open', b.badge.text === '');
}
{
    const b = makeBrowser({ platform: 'firefox' }); b.startWorker();
    await b.setSettings({ range: 'day', includeApps: true, keepSites: ['mail.google.com'], cleanOnStartup: true });
    await b.browserStarted(); await flush();
    check('firefox: settings carried over from Chrome-style storage still clean without errors',
        b.removeCalls.length === 1 && b.stores.session.status.state === 'done', JSON.stringify(b.stores.session.status));
}
{
    const b = makeBrowser({ platform: 'firefox' }); b.startWorker(); const p = await b.openPopup();
    check('firefox site link shown', !p.els.siteButton.hidden);
    await confirmClick(p, 'siteButton');
    check('firefox site clean uses hostnames and reloads',
        JSON.stringify(b.removeCalls[0].opts) === '{"hostnames":["mail.google.com"]}' && JSON.stringify(b.reloads) === '[7]'
        && /^Cleared mail\.google\.com at /.test(p.els.complete.textContent));
}
{
    const b = makeBrowser({ platform: 'firefox', tab: { id: 2, url: 'https://a.example/', incognito: true } }); b.startWorker();
    const p = await b.openPopup();
    check('firefox: site link hidden in private windows', p.els.siteButton.hidden);
}
{
    const b = makeBrowser({ platform: 'firefox', removeImpl: () => new Promise(() => {}) }); b.startWorker(); let p = await b.openPopup();
    await confirmClick(p, 'clearButton'); p.close(); b.killWorker();
    p = await b.openPopup();
    check('firefox: unloaded background page restarted, interrupted clean reported',
        b.workerStarts === 2 && /^Error: The last clean was interrupted/.test(p.els.complete.textContent));
}

section('firefox: settings page');
{
    const b = makeBrowser({ platform: 'firefox' }); const o = await b.openOptions();
    check('firefox: installed-apps option hidden', o.els.appsOption.hidden);
    check('firefox: keep-list hidden', o.els.keepSection.hidden);
    check('firefox: time-range note shown', !o.els.rangeNote.hidden && /Firefox can only clear site data for All time/.test(o.els.rangeNote.textContent));
    const pw = o.els.groups.children.find((l) => l.children[0].id === 'group-passwords');
    check('firefox: no passwords note', pw.children.length === 2);
    o.els.range.value = 'week';
    await o.els.range.fire('change'); await flush();
    check('firefox settings save', b.stores.local.settings.range === 'week');
}
{
    const b = makeBrowser(); const o = await b.openOptions();
    check('chrome: installed-apps option, keep-list shown; no range note', !o.els.appsOption.hidden && !o.els.keepSection.hidden && o.els.rangeNote.hidden);
}

section('manifests');
{
    const c = FILES.chrome.manifest;
    const f = FILES.firefox.manifest;
    check('chrome manifest: service worker, no Firefox settings', c.background.service_worker === 'background.js' && !c.browser_specific_settings);
    check('firefox manifest: background scripts in load order, no service worker',
        JSON.stringify(f.background.scripts) === '["platform.js","settings.js","background.js"]' && !f.background.service_worker);
    check('firefox manifest: extension id and no-data-collection declaration',
        /^(\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}|[a-zA-Z0-9-._]+@[a-zA-Z0-9-._]+)$/i.test(f.browser_specific_settings.gecko.id)
        && JSON.stringify(f.browser_specific_settings.gecko.data_collection_permissions) === '{"required":["none"]}');
    const shared = ['manifest_version', 'name', 'description', 'version', 'permissions', 'icons', 'action', 'options_ui', 'commands'];
    const diff = shared.filter((k) => JSON.stringify(c[k]) !== JSON.stringify(f[k]));
    check('chrome and firefox manifests agree on shared keys (version, name, permissions...)', diff.length === 0, diff.join(', '));
}

section('version bump');
{
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const m = FILES.chrome.manifest.version.split('.');
    const want = `${[...m, '0', '0'].slice(0, 3).join('.')}${m.length === 4 ? `+${m[3]}` : ''}`;
    check('package.json version matches the manifests', pkg.version === want, `${pkg.version} vs ${want}`);

    // Run the bump script on a scratch copy of the project.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bump-'));
    for (const f of ['platform', 'scripts', 'package.json']) fs.cpSync(path.join(root, f), path.join(scratch, f), { recursive: true });
    const bump = (v) => spawnSync(process.execPath, [path.join(scratch, 'scripts', 'bump.mjs'), ...(v ? [v] : [])], { encoding: 'utf8' });
    const versions = () => [...['chrome', 'firefox'].map((b) => JSON.parse(fs.readFileSync(path.join(scratch, 'platform', b, 'manifest.json'), 'utf8')).version),
        JSON.parse(fs.readFileSync(path.join(scratch, 'package.json'), 'utf8')).version];
    const before = versions();
    for (const bad of ['', 'abc', '1.01', '1.2.3.4.5', '70000', '0.1', before[0]]) {
        const r = bump(bad);
        check(`bump rejects ${JSON.stringify(bad)}`, r.status !== 0 && JSON.stringify(versions()) === JSON.stringify(before), r.stdout + r.stderr);
    }
    const target = `${Number(before[0].split('.')[0]) + 1}.1`;
    const r = bump(target);
    check(`bump to ${target} updates both manifests and package.json`, r.status === 0
        && JSON.stringify(versions()) === JSON.stringify([target, target, `${target}.0`]), JSON.stringify(versions()));
    const original = fs.readFileSync(path.join(root, 'platform', 'firefox', 'manifest.json'), 'utf8');
    const bumped = fs.readFileSync(path.join(scratch, 'platform', 'firefox', 'manifest.json'), 'utf8');
    check('bump changes only the version line', original.split('\n').filter((l, i) => l !== bumped.split('\n')[i]).length === 1);
    fs.rmSync(scratch, { recursive: true, force: true });
}

check('no storage listener ever threw', listenerErrors.length === 0, listenerErrors.map(String).join('; '));

console.log(fail ? `\n${fail} of ${count} checks FAILED` : `\nall ${count} checks passed`);
process.exit(fail ? 1 : 0);
