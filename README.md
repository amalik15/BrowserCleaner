# BrowserCleaner

A simple browser extension for clearing browsing data, for Chrome (version 110 or newer) and Firefox (version 140 or newer). It uses Manifest V3.

## Features

-   One **Clean** button that clears browsing history, download history, cookies and site data, cached images and files, autofill form data, and saved passwords (see below).
-   Asks for a second click before cleaning, and says what will be deleted. A quick double-click doesn't count as confirming.
-   **This site only**: clears the current website's cookies, site data and cache, then reloads the page if you're still on it. Not available in incognito or private windows.
-   Keeps cleaning if you close the popup. The toolbar icon shows progress (`…`), success (`✓`) or an error (`!`), and the popup shows the last result when you reopen it.
-   Keyboard shortcut: `Ctrl+Shift+F` (`Control+Shift+F` on Mac) opens the popup. You can change it at `chrome://extensions/shortcuts` in Chrome, or under **Manage Extension Shortcuts** in Firefox's add-ons page.

### Settings

Open them from the **Settings** link in the popup, or right-click the toolbar icon and choose **Options** (Chrome) or **Manage Extension** (Firefox). Changes save automatically, including while you type in the sites list.

-   **Time range**: last hour, 24 hours, 7 days, 4 weeks, or all time (the default).
-   **What to clear**: tick or untick each kind of data. Everything is ticked by default.
-   **Also clear data of installed web apps** (Chrome only): off by default.
-   **Sites to keep signed in to** (Chrome only): one site per line, such as `mail.google.com`. Their cookies, site data and cache are kept. Their history, downloads, autofill data and (on Chrome 143 and older) saved passwords are still cleared. Wildcards such as `*.google.com` aren't accepted; because of how cookies work (below), `google.com` already keeps every google.com cookie.
-   **Clean when the browser starts**: off by default. When on, the settings page shows exactly what it will delete. It runs when your browser profile starts, not when the browser was left running in the background and you open a new window.

### Cookies are matched by domain (Chrome)

Chrome handles cookies per domain, not per site address. Keeping `mail.google.com` keeps every google.com cookie, and **This site only** on `mail.google.com` clears every google.com cookie, which signs you out of all Google sites.

### Saved passwords

Chrome 144 and newer no longer let extensions delete saved passwords. On those versions the popup shows a **Clear saved passwords in Chrome settings** link. It opens Chrome's **Delete browsing data** page, where you can tick **Passwords and other sign-in data**. On older Chrome versions, and in Firefox, passwords are cleared along with everything else.

On Chrome, the extension also still asks to clear AppCache, WebSQL and Flash plugin data. Chrome removed Flash in version 88 and AppCache in version 95, so there's nothing left of those. WebSQL data is cleared on Chrome versions that still have it; newer Chrome ignores these requests.

### Differences in Firefox

Firefox's cleaning API can do less than Chrome's:

-   **No keep-list.** Firefox can clear chosen sites but can't skip chosen sites, so the keep-list setting is hidden.
-   **No installed web apps option.** Firefox doesn't support it.
-   **Time ranges and site data.** Firefox can only clear local storage, IndexedDB and service workers for **All time**. With a shorter range, cookies are cleared for that range but other site data is skipped, and the cache may be cleared in full (Firefox's own Clear History dialog does the same).
-   **This site only** clears that exact host name; subdomains aren't included.

### Managed computers

An administrator can stop extensions from deleting browsing and download history. When that happens, Browser Cleaner clears everything else and says that history and downloads were skipped.

## Installation

You need [Node.js](https://nodejs.org/) 18 or newer to build the extension. There are no other dependencies.

1. Clone or download this repository.
2. In the repository folder, run `npm run build`. This creates `dist/chrome/` and `dist/firefox/`.

**Chrome:**

1. Open `chrome://extensions/` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and select the `dist/chrome` folder.

**Firefox:**

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and select `dist/firefox/manifest.json`. Temporary add-ons are removed when Firefox closes.

After changing code, run `npm run build` again, then reload the extension in the browser.

## Usage

1. Click the Browser Cleaner icon in the toolbar.
2. Click **Clean**, then click again to confirm. Or click **This site only** twice to clear just the current site.
3. A message shows when cleaning has finished, or the error if it failed.

## Project layout

All code is shared between the browsers. What differs lives in one small file per browser.

-   `src/`: The extension itself, used by both browsers.
    -   `background.js`: Clears the browsing data and reports the result. Runs as a service worker in Chrome and a background page in Firefox.
    -   `settings.js`: Settings, their defaults, and the rules for turning them into cleanup requests. Shared by all pages.
    -   `BrowserCleaner.html`, `BrowserCleaner.js`: The popup.
    -   `options.html`, `options.js`: The settings page.
    -   `Cleaner.png`, `icons/`: The extension icons (128, 48, 32 and 16 px).
-   `platform/chrome/`, `platform/firefox/`: Each browser's `manifest.json`, and `platform.js` with what that browser supports: data types, how to filter by site, time-range limits, password handling.
-   `scripts/build.mjs`: Combines `src/` with one `platform/` folder into `dist/<browser>/`, and checks that every file the manifest and pages refer to is there.
-   `dist/`: Build output. Not committed; recreate it with `npm run build`.
-   `tests/stress.test.mjs`: Tests that run the built extension against a simulated Chrome and a simulated Firefox.

To change behavior for both browsers, edit `src/`. To change what one browser supports, edit its `platform/<browser>/platform.js`. When you change the version or permissions, update both manifests; the tests check that they match.

## Packaging for the stores

```
npm run package
```

This builds both browsers and writes `dist/browser-cleaner-chrome-<version>.zip` (for the Chrome Web Store) and `dist/browser-cleaner-firefox-<version>.zip` (for addons.mozilla.org). The zips contain only the extension's files.

Before publishing to Firefox for the first time, check the add-on ID in `platform/firefox/manifest.json` (`{1609ce9f-4426-50b5-be47-2b9e4d46ede8}`). Firefox uses it to identify the add-on permanently, so it can't change after the first upload.

## Builds of main

Whenever a pull request is merged into `main` (or anything else is pushed to it), GitHub tests and builds it automatically (`.github/workflows/ci.yml`). The run appears under the repository's **Actions** tab. To try a build, open the run's **Summary** page and download `browser-cleaner-chrome-<commit>` or `browser-cleaner-firefox-<commit>` under **Artifacts**. Unzip it and load the folder as described in [Installation](#installation). Builds are kept for 14 days.

## Releases on GitHub

Pushing a version tag builds both zips and publishes them on the repository's **Releases** page (`.github/workflows/release.yml`):

```
git tag v1.0
git push origin v1.0
```

The tag must match `version` in the manifests, and the tests must pass, or no release is created. To release a new version, update `version` in both `platform/*/manifest.json` files first.

What people can do with the downloads:

-   **Chrome:** unzip, then load the folder with **Load unpacked** in Developer mode. Chrome doesn't install extensions from a downloaded file outside the Chrome Web Store.
-   **Firefox:** regular Firefox only installs add-ons signed by Mozilla, so the zip works as a temporary add-on (`about:debugging`) or for uploading to addons.mozilla.org.

## Tests

```
npm test
```

This builds both browsers and runs the tests against them. Set `VERBOSE=1` to see every check.

## Permissions

This extension requires the following permissions:

-   `browsingData`: Allows the extension to clear browsing data.
-   `storage`: Remembers your settings and the result of the last clean.
-   `activeTab`: Lets **This site only** read the address of the tab you're on, and only after you open the popup.

The extension cannot read the content of any website, and it collects no data.

## License

This project is licensed under the MIT License. See `LICENSE`.
