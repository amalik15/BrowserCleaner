// Runs cleanups in the background script so they keep going, and their result
// is still reported, if the popup closes mid-clean.
// Chrome runs this as a service worker and loads the shared files here;
// Firefox runs it as a background page that lists them in the manifest.
if (typeof importScripts === 'function') importScripts('platform.js', 'settings.js');

// Calling an extension API resets the idle timer (Chrome 110+; Firefox's
// background pages behave the same), so a long clean isn't cut off.
const KEEPALIVE_MS = 20000;

const NOTHING_SELECTED = 'Nothing is selected to clear. Choose what to clear in Settings.';
const INTERRUPTED = 'The last clean was interrupted. Run it again to be sure everything was cleared.';
const HISTORY_BLOCKED_NOTE = "History and downloads weren't cleared: your administrator doesn't allow it.";

// Types an administrator can stop extensions from deleting.
const POLICY_BLOCKABLE = ['history', 'downloads'];

let current = null;

const setStatus = (status) => ext.storage.session.set({ status });

const setBadge = async (text, color) => {
    if (color) await ext.action.setBadgeBackgroundColor({ color });
    await ext.action.setBadgeText({ text });
};

const without = (dataToRemove, types) =>
    Object.fromEntries(Object.entries(dataToRemove).filter(([type]) => !types.includes(type)));

// Runs one remove call. Returns a note for the user if part of it was skipped.
const runRequest = async ({ options, dataToRemove }) => {
    let types = dataToRemove;
    let note = null;
    // At most one retry per reason, so this always ends.
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            await ext.browsingData.remove(options, types);
            return note;
        } catch (err) {
            const message = String(err && err.message);
            let next = null;
            if (/unexpected property/i.test(message)) {
                // A future Chrome dropped a legacy key from its schema. The call is
                // rejected before anything is deleted; retry without legacy keys.
                next = without(types, LEGACY);
            } else if (/not permitted to be removed/i.test(message)) {
                // An administrator policy forbids deleting history and downloads.
                // Chrome rejects the whole call; clear everything else.
                next = without(types, POLICY_BLOCKABLE);
                note = HISTORY_BLOCKED_NOTE;
            }
            if (!next || Object.keys(next).length === Object.keys(types).length) throw err;
            if (!Object.keys(next).length) return note;
            types = next;
        }
    }
    return note;
};

// Reloads the tab only if it's still on the site that was cleared. activeTab
// access ends when the user navigates away, so the URL is then unreadable.
const reloadIfStillOn = async (tabId, origin) => {
    try {
        const tab = await ext.tabs.get(tabId);
        if (tab && tab.url && new URL(tab.url).origin === origin) await ext.tabs.reload(tabId);
    } catch {
        // The tab was closed meanwhile; nothing to reload.
    }
};

// job: { site: null } for a full clean, or { site: { origin, host, tabId } }.
// Returns false if another clean is already running.
const run = (job) => {
    if (current) return false;
    const site = job.site ? job.site.host : null;
    current = (async () => {
        const keepAlive = setInterval(() => ext.runtime.getPlatformInfo(), KEEPALIVE_MS);
        try {
            await setStatus({ state: 'cleaning', site, at: Date.now() });
            const settings = await loadSettings();
            const requests = buildRequests(settings, job.site && job.site.origin);
            if (!requests.length) throw new Error(NOTHING_SELECTED);

            await setBadge('…', '#5f6368');
            const notes = [];
            for (const request of requests) {
                const note = await runRequest(request);
                if (note && !notes.includes(note)) notes.push(note);
            }

            // Badge before status: an open popup clears the badge when it sees the status.
            await setBadge('✓', '#188038');
            await setStatus({ state: 'done', site, note: notes.join(' ') || null, at: Date.now() });

            if (job.site && job.site.tabId != null) await reloadIfStillOn(job.site.tabId, job.site.origin);
        } catch (err) {
            console.error('BrowserCleaner failed:', err);
            const message = err && err.message ? err.message : String(err);
            await setBadge('!', '#d93025').catch(() => {});
            await setStatus({ state: 'error', site, message, at: Date.now() }).catch(() => {});
        } finally {
            clearInterval(keepAlive);
            current = null;
        }
    })();
    return true;
};

// Builds a site job from the tab URL the popup sent; null if it isn't a website.
const siteJob = (url, tabId) => {
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        return { site: { origin: parsed.origin, host: parsed.host, tabId: Number.isInteger(tabId) ? tabId : null } };
    } catch {
        return null;
    }
};

// A stored "cleaning" status with no clean running in this worker means Chrome
// stopped the previous worker mid-clean; its result was never recorded.
const recoverInterrupted = async () => {
    const { status } = await ext.storage.session.get('status');
    if (status && status.state === 'cleaning' && !current) {
        await setBadge('!', '#d93025');
        await setStatus({ state: 'error', site: status.site || null, message: INTERRUPTED, at: Date.now() });
    }
};

ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== ext.runtime.id || !message) return;
    if (message.type === 'clean') {
        sendResponse(run({ site: null }) ? { started: true } : { started: false, busy: true });
    } else if (message.type === 'cleanSite') {
        const job = siteJob(message.url, message.tabId);
        if (!job) sendResponse({ started: false });
        else sendResponse(run(job) ? { started: true } : { started: false, busy: true });
    } else if (message.type === 'status') {
        // Sent by the popup when it opens. This also wakes a stopped worker, so
        // a clean interrupted by Chrome can't leave the popup stuck on "Cleaning...".
        recoverInterrupted()
            .catch(() => {})
            .then(() => sendResponse({ running: Boolean(current) }));
        return true;
    }
});

ext.runtime.onStartup.addListener(async () => {
    const settings = await loadSettings();
    if (settings.cleanOnStartup) run({ site: null });
});

recoverInterrupted().catch(() => {});
