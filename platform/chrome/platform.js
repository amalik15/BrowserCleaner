// Chrome-specific facts for the shared code. Loaded before settings.js.

// Chrome's promise-based extension API.
const ext = globalThis.chrome;

const PLATFORM = {
    name: 'chrome',

    // browsingData types behind each choice on the settings page.
    groupTypes: {
        history: ['history'],
        downloads: ['downloads'],
        cookies: ['cookies', 'localStorage', 'indexedDB', 'fileSystems', 'cacheStorage',
            'serviceWorkers', 'appcache', 'webSQL', 'pluginData'],
        cache: ['cache'],
        formData: ['formData'],
        passwords: ['passwords']
    },

    // Types Chrome can limit to, or exclude, specific sites. Mixing any other
    // type into a site-filtered request makes Chrome reject the whole request.
    siteFilterable: ['cookies', 'localStorage', 'indexedDB', 'fileSystems',
        'cacheStorage', 'serviceWorkers', 'webSQL', 'cache'],

    // Deprecated types: still accepted, still honored by older Chrome (passwords
    // before 144), ignored by newer Chrome. Dropped and retried if ever rejected.
    legacy: ['appcache', 'webSQL', 'pluginData', 'passwords'],

    // RemovalOptions for "only these sites" and "all but these sites".
    // Cookies are matched for the whole registrable domain.
    onlySites: (hosts) => ({ origins: hosts.flatMap((h) => [`https://${h}`, `http://${h}`]) }),
    exceptSites: (hosts) => ({ excludeOrigins: hosts.flatMap((h) => [`https://${h}`, `http://${h}`]) }),

    // Chrome can clear installed web apps' data (originTypes.protectedWeb).
    supportsInstalledApps: true,

    // Types that can't be limited to a time range. None on Chrome.
    rangeless: [],
    rangeNote: null,

    // Chrome 144+ no longer lets extensions delete saved passwords; send users
    // to Chrome's own Delete browsing data page instead.
    passwordsBlockedSince: 144,
    passwordsSettingsUrl: 'chrome://settings/clearBrowserData',

    browserVersion: () =>
        Number(((typeof navigator !== 'undefined' && navigator.userAgent) || '').match(/Chrome\/(\d+)/)?.[1]) || 0
};
