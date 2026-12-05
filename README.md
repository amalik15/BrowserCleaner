# BrowserCleaner

This is a simple Chrome extension made to clear browser data. It uses Manifest V3 and works with current Chrome (version 110 or newer).

## Features

-   One **Clean** button that clears browsing history, download history, cookies and site data, cached images and files, autofill form data, and saved passwords (see below).
-   Asks for a second click before cleaning, and says what will be deleted.
-   **This site only**: clears the current website's cookies, site data and cache, then reloads the page if you're still on it. Not available in incognito windows.
-   Keeps cleaning if you close the popup. The toolbar icon shows progress (`…`), success (`✓`) or an error (`!`), and the popup shows the last result when you reopen it.
-   Keyboard shortcut: `Ctrl+Shift+F` (`Control+Shift+F` on Mac) opens the popup. You can change it at `chrome://extensions/shortcuts`.

### Settings

Open them from the **Settings** link in the popup, or right-click the toolbar icon and choose **Options**. Changes save automatically, including while you type in the sites list.

-   **Time range**: last hour, 24 hours, 7 days, 4 weeks, or all time (the default).
-   **What to clear**: tick or untick each kind of data. Everything is ticked by default.
-   **Also clear data of installed web apps**: off by default.
-   **Sites to keep signed in to**: one site per line, such as `mail.google.com`. Their cookies, site data and cache are kept. Their history, downloads, autofill data and (on Chrome 143 and older) saved passwords are still cleared. Wildcards such as `*.google.com` aren't accepted; because of how cookies work (below), `google.com` already keeps every google.com cookie.
-   **Clean when Chrome starts**: off by default. When on, the settings page shows exactly what it will delete. It runs when your Chrome profile starts, not when Chrome was left running in the background and you open a new window.

### Cookies are matched by domain

Chrome handles cookies per domain, not per site address. Keeping `mail.google.com` keeps every google.com cookie, and **This site only** on `mail.google.com` clears every google.com cookie, which signs you out of all Google sites.

### Saved passwords

Chrome 144 and newer no longer let extensions delete saved passwords. On those versions the popup shows a **Clear saved passwords in Chrome settings** link. It opens Chrome's **Delete browsing data** page, where you can tick **Passwords and other sign-in data**. On older Chrome versions, passwords are cleared along with everything else.

The extension also still asks Chrome to clear AppCache, WebSQL and Flash plugin data. Chrome removed Flash in version 88 and AppCache in version 95, so there's nothing left of those. WebSQL data is cleared on Chrome versions that still have it; newer Chrome ignores these requests.

### Managed computers

An administrator can stop extensions from deleting browsing and download history. When that happens, Browser Cleaner clears everything else and says that history and downloads were skipped.

## Installation

1. Clone or download this repository to your local machine.
2. Open Chrome and navigate to `chrome://extensions/`.
3. Enable "Developer mode" by toggling the switch in the top right corner.
4. Click on "Load unpacked" and select the directory where you downloaded this repository.

## Usage

1. Click on the Browser Cleaner icon in the Chrome toolbar.
2. Click **Clean**, then click again to confirm. Or click **This site only** twice to clear just the current site. A quick double-click doesn't count as confirming.
3. A message shows when cleaning has finished, or the error if it failed.

## Files

-   `manifest.json`: The extension's metadata and permissions.
-   `background.js`: The service worker that clears the browsing data and reports the result.
-   `settings.js`: Settings, their defaults, and the rules for turning them into cleanup requests. Shared by all pages.
-   `BrowserCleaner.html`, `BrowserCleaner.js`: The popup.
-   `options.html`, `options.js`: The settings page.
-   `Cleaner.png`, `icons/`: The extension icons (128, 48, 32 and 16 px).
-   `tests/stress.test.mjs`: Tests that run the extension against a simulated Chrome.
-   `package.json`: Runs the tests. Not needed by the extension itself.

## Tests

The tests need Node.js 18 or newer and no other dependencies:

```
npm test
```

Set `VERBOSE=1` to see every check.

## Permissions

This extension requires the following permissions:

-   `browsingData`: Allows the extension to clear browsing data.
-   `storage`: Remembers your settings and the result of the last clean.
-   `activeTab`: Lets **This site only** read the address of the tab you're on, and only after you open the popup.

The extension cannot read the content of any website.

## License

This project is licensed under the MIT License. See `LICENSE`.
