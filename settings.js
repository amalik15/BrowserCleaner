// Settings and cleanup rules shared by the popup, the settings page and the
// service worker.

const RANGES = [
    { id: 'hour', label: 'Last hour', ms: 60 * 60 * 1000 },
    { id: 'day', label: 'Last 24 hours', ms: 24 * 60 * 60 * 1000 },
    { id: 'week', label: 'Last 7 days', ms: 7 * 24 * 60 * 60 * 1000 },
    { id: 'month', label: 'Last 4 weeks', ms: 28 * 24 * 60 * 60 * 1000 },
    { id: 'all', label: 'All time', ms: 0 }
];

// What the user picks from, grouped the way Chrome's own dialog groups it.
const GROUPS = [
    { id: 'history', label: 'Browsing history', types: ['history'] },
    { id: 'downloads', label: 'Download history', types: ['downloads'] },
    {
        id: 'cookies',
        label: 'Cookies and site data',
        types: ['cookies', 'localStorage', 'indexedDB', 'fileSystems', 'cacheStorage',
            'serviceWorkers', 'appcache', 'webSQL', 'pluginData']
    },
    { id: 'cache', label: 'Cached images and files', types: ['cache'] },
    { id: 'formData', label: 'Autofill form data', types: ['formData'] },
    { id: 'passwords', label: 'Saved passwords', types: ['passwords'] }
];

// Types Chrome can limit to, or exclude, specific sites. Mixing any other
// type into a site-filtered request makes Chrome reject the whole request.
// (WebSQL is filterable too; it's also deprecated, so newer Chrome ignores it.)
const SITE_FILTERABLE = ['cookies', 'localStorage', 'indexedDB', 'fileSystems',
    'cacheStorage', 'serviceWorkers', 'webSQL', 'cache'];

// Deprecated types: still accepted, still honored by older Chrome (passwords
// works before Chrome 144), ignored by newer Chrome.
const LEGACY = ['appcache', 'webSQL', 'pluginData', 'passwords'];

// Chrome 144+ no longer lets extensions delete saved passwords.
const PASSWORDS_BLOCKED_SINCE = 144;

const DEFAULT_SETTINGS = {
    range: 'all',
    groups: Object.fromEntries(GROUPS.map((g) => [g.id, true])),
    includeApps: false,
    keepSites: [],
    cleanOnStartup: false
};

// "mail.google.com" or "https://mail.google.com/inbox" -> "mail.google.com".
// Returns null for anything that isn't a website address, including wildcards
// ("*.google.com"), empty labels ("a..b.com") and IP shorthand that the URL
// parser would silently rewrite ("5" -> 0.0.0.5, "1.2.3" -> 1.2.0.3).
const HOST_LABEL = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const parseSite = (text) => {
    if (typeof text !== 'string') return null;
    const trimmed = text.trim();
    if (!trimmed) return null;
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
    let url;
    try {
        url = new URL(hasScheme ? trimmed : `https://${trimmed}`);
    } catch {
        return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;

    const host = url.hostname.replace(/\.$/, '');
    const withPort = (name) => (url.port ? `${name}:${url.port}` : name);
    if (/^\[[0-9a-f:.]+\]$/.test(host) || host === 'localhost') return withPort(host);

    if (IPV4.test(host)) {
        // Only accept an IP address typed out in full.
        const typed = (hasScheme ? trimmed.replace(/^[^:]+:\/\//, '') : trimmed)
            .split(/[/?#]/)[0].replace(/^[^@]*@/, '').replace(/:\d+$/, '').replace(/\.$/, '');
        return typed === host ? withPort(host) : null;
    }

    const labels = host.split('.');
    if (labels.length < 2 || !labels.every((label) => HOST_LABEL.test(label))) return null;
    return withPort(host);
};

// Fills in defaults and drops anything malformed, so stored data from an older
// version, or edited by hand, can't break a clean.
const normalizeSettings = (stored) => {
    const s = stored && typeof stored === 'object' ? stored : {};
    const groups = s.groups && typeof s.groups === 'object' ? s.groups : {};
    const keepSites = Array.isArray(s.keepSites) ? s.keepSites.map(parseSite).filter(Boolean) : [];
    return {
        range: RANGES.some((r) => r.id === s.range) ? s.range : DEFAULT_SETTINGS.range,
        groups: Object.fromEntries(GROUPS.map((g) => [
            g.id, typeof groups[g.id] === 'boolean' ? groups[g.id] : true
        ])),
        includeApps: s.includeApps === true,
        keepSites: [...new Set(keepSites)],
        cleanOnStartup: s.cleanOnStartup === true
    };
};

const loadSettings = async () => {
    const { settings } = await chrome.storage.local.get('settings');
    return normalizeSettings(settings);
};

const saveSettings = (settings) =>
    chrome.storage.local.set({ settings: normalizeSettings(settings) });

const bothSchemes = (host) => [`https://${host}`, `http://${host}`];

const typeSet = (types) => Object.fromEntries(types.map((t) => [t, true]));

// Turns settings into the chrome.browsingData.remove calls to make.
// With a site origin, clears only that site's cookies, storage and cache.
const buildRequests = (settings, siteOrigin, now = Date.now()) => {
    if (siteOrigin) {
        return [{
            options: {
                since: 0,
                // The user picked this site, so clear it even if it's an installed app.
                originTypes: { unprotectedWeb: true, protectedWeb: true },
                origins: bothSchemes(new URL(siteOrigin).host)
            },
            dataToRemove: typeSet(SITE_FILTERABLE)
        }];
    }

    const range = RANGES.find((r) => r.id === settings.range);
    const base = {
        since: range && range.ms ? now - range.ms : 0,
        originTypes: { unprotectedWeb: true, protectedWeb: settings.includeApps }
    };
    const types = GROUPS.filter((g) => settings.groups[g.id]).flatMap((g) => g.types);
    if (!types.length) return [];

    const keep = settings.keepSites.flatMap(bothSchemes);
    if (!keep.length) return [{ options: base, dataToRemove: typeSet(types) }];

    // The keep-list only applies to cookies, storage and cache; everything else
    // goes in a second, unfiltered request.
    const filtered = types.filter((t) => SITE_FILTERABLE.includes(t));
    const rest = types.filter((t) => !SITE_FILTERABLE.includes(t));
    const requests = [];
    if (filtered.length) {
        requests.push({ options: { ...base, excludeOrigins: keep }, dataToRemove: typeSet(filtered) });
    }
    if (rest.length) {
        requests.push({ options: base, dataToRemove: typeSet(rest) });
    }
    return requests;
};

const listOf = (items) =>
    items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

// What will actually be deleted: selected groups, minus passwords where Chrome blocks them.
const effectiveGroups = (settings, passwordsBlocked) =>
    GROUPS.filter((g) => settings.groups[g.id] && !(g.id === 'passwords' && passwordsBlocked));

// One sentence saying what a clean deletes, or null if nothing is selected.
const describeSettings = (settings, passwordsBlocked) => {
    const labels = effectiveGroups(settings, passwordsBlocked).map((g) => g.label.toLowerCase());
    if (!labels.length) return null;
    const range = RANGES.find((r) => r.id === settings.range);
    let text = range && range.ms
        ? `Deletes ${listOf(labels)} from the ${range.label.toLowerCase()}.`
        : `Deletes all ${listOf(labels)}.`;
    const kept = settings.keepSites.length;
    if (kept && settings.groups.cookies) {
        text += ` Keeps ${kept} site${kept === 1 ? '' : 's'} signed in.`;
    }
    return text;
};

const chromeMajorVersion = () =>
    Number(((typeof navigator !== 'undefined' && navigator.userAgent || '').match(/Chrome\/(\d+)/) || [])[1]) || 0;
