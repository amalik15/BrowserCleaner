// Popup. ext, PLATFORM, GROUPS, describeSettings etc. come from platform.js and settings.js.
const statusEl = document.getElementById('complete');
const announceEl = document.getElementById('announce');
const scopeEl = document.getElementById('scope');
const cleanButton = document.getElementById('clearButton');
const siteButton = document.getElementById('siteButton');
const settingsButton = document.getElementById('settingsButton');
const passwordsButton = document.getElementById('passwordsButton');

// How long a "Click again to ..." prompt waits for the second click.
const CONFIRM_MS = 4000;
// A second click sooner than this is a double-click or a held key, not a confirmation.
const MIN_CONFIRM_DELAY_MS = 500;

let nothingSelected = false;
let activeTab = null;
let armedButton = null;
let armedAt = 0;
let armTimer = null;
let focusBeforeBusy = null;
const idleText = new Map();

// Show the date too when the result is from an earlier day.
const timeOf = (ms) => {
    const when = new Date(ms);
    const time = when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return when.toDateString() === new Date().toDateString()
        ? time
        : `${when.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
};

function disarm() {
    clearTimeout(armTimer);
    if (armedButton) armedButton.textContent = idleText.get(armedButton);
    armedButton = null;
    announceEl.textContent = '';
}

// First click only arms the button: cleaning can't be undone.
const confirmThen = (button, armedText, action) => async () => {
    if (armedButton !== button) {
        disarm();
        armedButton = button;
        armedAt = Date.now();
        idleText.set(button, button.textContent);
        button.textContent = armedText();
        // Clear the previous result so only the confirmation prompt is showing.
        statusEl.textContent = '';
        // Screen readers don't reliably announce a focused button's new label.
        announceEl.textContent = button.textContent;
        armTimer = setTimeout(disarm, CONFIRM_MS);
        return;
    }
    // Only timing is checked. event.detail can't be used: the OS double-click
    // interval (often a second or more on macOS) makes a deliberate "click
    // again" count as a double-click.
    if (Date.now() - armedAt < MIN_CONFIRM_DELAY_MS) return;
    disarm();
    await action();
};

const render = (status) => {
    const state = status && status.state;
    const site = status && status.site;
    const busy = state === 'cleaning';

    const focused = document.activeElement;
    if (busy && (focused === cleanButton || focused === siteButton) && !focused.disabled) focusBeforeBusy = focused;
    cleanButton.disabled = busy || nothingSelected;
    siteButton.disabled = busy;
    // Disabling the focused button drops keyboard focus; put it back afterwards.
    if (!busy && focusBeforeBusy && !focusBeforeBusy.disabled) {
        const lost = !document.activeElement || document.activeElement === document.body;
        if (lost) focusBeforeBusy.focus();
        focusBeforeBusy = null;
    }

    if (busy) {
        disarm();
        statusEl.textContent = site ? `Clearing ${site}...` : 'Cleaning...';
    } else if (state === 'done') {
        const when = status.at ? ` at ${timeOf(status.at)}` : '';
        const note = status.note ? ` ${status.note}` : '';
        statusEl.textContent = `${site ? `Cleared ${site}` : 'Cleaned'}${when}.${note}`;
    } else if (state === 'error') {
        statusEl.textContent = `Error: ${status.message || 'unknown error'}`;
    } else {
        statusEl.textContent = '';
    }
    // The result is on screen, so the toolbar badge has done its job, and the
    // next popup doesn't need to show it again.
    if (state === 'done' || state === 'error') {
        ext.action.setBadgeText({ text: '' });
        if (status.at) ext.storage.session.set({ seenAt: status.at }).catch(() => {});
    }
};

// Shows a running clean, or a result not yet seen (one that finished while the
// popup was closed). A result already seen in an earlier popup isn't repeated.
// "seen" is a separate key so the popup never rewrites the worker's status.
const showStoredStatus = async () => {
    const { status, seenAt } = await ext.storage.session.get(['status', 'seenAt']);
    const alreadySeen = status && status.state !== 'cleaning' && status.at && status.at === seenAt;
    render(alreadySeen ? null : status);
};

const send = async (message, site) => {
    render({ state: 'cleaning', site });
    try {
        const response = await ext.runtime.sendMessage(message);
        if (response && response.busy) {
            // Another clean (from startup or another window) got there first.
            await showStoredStatus();
            if (!statusEl.textContent) statusEl.textContent = 'Another clean is already running.';
        } else if (!response || !response.started) {
            render({ state: 'error', message: site ? `${site} can't be cleared.` : "Couldn't start cleaning." });
        }
    } catch (err) {
        render({ state: 'error', message: err && err.message ? err.message : String(err) });
    }
};

const hostOf = (url) => {
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.host : null;
    } catch {
        return null;
    }
};

cleanButton.addEventListener('click', confirmThen(cleanButton,
    () => 'Click again to confirm',
    () => send({ type: 'clean' }, null)));

siteButton.addEventListener('click', confirmThen(siteButton,
    () => `Click again to clear ${hostOf(activeTab.url)}`,
    () => send({ type: 'cleanSite', url: activeTab.url, tabId: activeTab.id }, hostOf(activeTab.url))));

settingsButton.addEventListener('click', () => ext.runtime.openOptionsPage());

// Extensions can't delete passwords on newer Chrome, but they can open
// Chrome's own Delete browsing data page, where the user can tick Passwords.
passwordsButton.addEventListener('click', () => {
    ext.tabs.create({ url: PLATFORM.passwordsSettingsUrl });
});

const init = async () => {
    const settings = await loadSettings();
    const description = describeSettings(settings);
    scopeEl.textContent = description || 'Nothing is selected to clear. Choose what to clear in Settings.';
    nothingSelected = !description;
    passwordsButton.hidden = !(passwordsBlocked() && PLATFORM.passwordsSettingsUrl && settings.groups.passwords);

    // activeTab lets the popup read the current tab's address. Websites only,
    // and not private windows: the browser would clear the site's data in the
    // regular profile instead.
    const [tab] = await ext.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    if (tab && !tab.incognito && hostOf(tab.url)) {
        activeTab = tab;
        siteButton.hidden = false;
        siteButton.title = `Clears cookies, site data and cache for ${hostOf(tab.url)}, then reloads the page. Cookies are cleared for the whole domain.`;
    }

    // The service worker owns the status; follow it so a reopened popup shows
    // a clean that is still running or one that finished while it was closed.
    ext.storage.onChanged.addListener((changes, area) => {
        if (area === 'session' && changes.status) render(changes.status.newValue);
    });
    await showStoredStatus();

    // Wake the worker: if Chrome stopped it mid-clean, it now marks that clean
    // as interrupted, and the change above updates this popup.
    ext.runtime.sendMessage({ type: 'status' }).catch(() => {});
};

init();
