// Firefox-specific facts for the shared code. Loaded before settings.js.
// Sources: Firefox's browsing_data.json schema and ext-browsingData.js, and
// MDN browser-compat-data.

// Firefox's promise-based extension API.
const ext = globalThis.browser;

const PLATFORM = {
    name: 'firefox',

    // browsingData types behind each choice on the settings page. Firefox has
    // no cacheStorage, fileSystems, appcache or webSQL types.
    groupTypes: {
        history: ['history'],
        downloads: ['downloads'],
        cookies: ['cookies', 'localStorage', 'indexedDB', 'serviceWorkers'],
        cache: ['cache'],
        formData: ['formData'],
        passwords: ['passwords']
    },

    // Types Firefox's `hostnames` option applies to.
    siteFilterable: ['cookies', 'localStorage', 'indexedDB', 'serviceWorkers', 'cache'],

    legacy: [],

    // Firefox filters by hostname (no scheme or port, subdomains not included)
    // and has no way to exclude sites, so there's no keep-list.
    onlySites: (hosts) => ({ hostnames: [...new Set(hosts.map((h) => h.replace(/:\d+$/, '')))] }),
    exceptSites: null,

    // Firefox rejects the whole request if asked for protectedWeb.
    supportsInstalledApps: false,

    // Firefox rejects a time range for localStorage and ignores it for
    // indexedDB and service workers, so these are skipped unless the range is
    // all time. It may also clear the whole cache regardless of the range,
    // as its own Clear History dialog does.
    rangeless: ['localStorage', 'indexedDB', 'serviceWorkers'],
    rangeNote: 'Firefox can only clear site data for All time, so other ranges clear cookies but skip other site data. Cache may be cleared in full.',

    // Firefox still lets extensions delete saved passwords.
    passwordsBlockedSince: null,
    passwordsSettingsUrl: null,

    browserVersion: () =>
        Number(((typeof navigator !== 'undefined' && navigator.userAgent) || '').match(/Firefox\/(\d+)/)?.[1]) || 0
};
