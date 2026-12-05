// Settings page. ext, PLATFORM, GROUPS, RANGES etc. come from platform.js and settings.js.
const rangeEl = document.getElementById('range');
const groupsEl = document.getElementById('groups');
const includeAppsEl = document.getElementById('includeApps');
const keepSitesEl = document.getElementById('keepSites');
const keepErrorEl = document.getElementById('keepError');
const cleanOnStartupEl = document.getElementById('cleanOnStartup');
const startupHintEl = document.getElementById('startupHint');
const savedEl = document.getElementById('saved');
const appsOptionEl = document.getElementById('appsOption');
const keepSectionEl = document.getElementById('keepSection');
const rangeNoteEl = document.getElementById('rangeNote');

// The keep-list saves this long after the last keystroke.
const TYPING_SAVE_MS = 400;

const groupBoxes = {};
let savedTimer = null;
let typingTimer = null;

for (const range of RANGES) {
    const option = document.createElement('option');
    option.value = range.id;
    option.textContent = range.label;
    rangeEl.appendChild(option);
}

for (const group of GROUPS) {
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.id = `group-${group.id}`;
    label.appendChild(box);
    label.appendChild(document.createTextNode(` ${group.label}`));
    if (group.id === 'passwords' && passwordsBlocked()) {
        // The browser ignores this type now; the popup links to its own page instead.
        const hint = document.createElement('span');
        hint.className = 'hint';
        hint.textContent = ' (Chrome no longer lets extensions do this; the popup links to Chrome\'s settings instead)';
        label.appendChild(hint);
    }
    groupsEl.appendChild(label);
    groupBoxes[group.id] = box;
}

// Hide what this browser can't do.
appsOptionEl.hidden = !PLATFORM.supportsInstalledApps;
keepSectionEl.hidden = !PLATFORM.exceptSites;
rangeNoteEl.textContent = PLATFORM.rangeNote || '';
rangeNoteEl.hidden = !PLATFORM.rangeNote;

// Splits the text box into valid sites and lines that aren't website addresses.
const readKeepSites = () => {
    const lines = keepSitesEl.value.split('\n').map((l) => l.trim()).filter(Boolean);
    const invalid = lines.filter((l) => !parseSite(l));
    return { sites: lines.map(parseSite).filter(Boolean), invalid };
};

const readForm = () => ({
    range: rangeEl.value,
    groups: Object.fromEntries(GROUPS.map((g) => [g.id, groupBoxes[g.id].checked])),
    includeApps: includeAppsEl.checked,
    keepSites: readKeepSites().sites,
    cleanOnStartup: cleanOnStartupEl.checked
});

// Startup cleaning runs unattended, so say exactly what it will delete.
const updateStartupHint = () => {
    const description = describeSettings(normalizeSettings(readForm()));
    startupHintEl.textContent = cleanOnStartupEl.checked
        ? `Each time Chrome starts: ${description || 'nothing is selected, so nothing is deleted.'}`
        : '';
};

const save = async ({ quiet = false } = {}) => {
    clearTimeout(typingTimer);
    const { invalid } = readKeepSites();
    keepErrorEl.textContent = invalid.length
        ? `Not saved, not a website address: ${invalid.join(', ')}`
        : '';
    updateStartupHint();
    await saveSettings(readForm());
    if (quiet) return;
    savedEl.textContent = 'Saved';
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => { savedEl.textContent = ''; }, 1500);
};

const init = async () => {
    const settings = await loadSettings();
    rangeEl.value = settings.range;
    for (const group of GROUPS) groupBoxes[group.id].checked = settings.groups[group.id];
    includeAppsEl.checked = settings.includeApps;
    keepSitesEl.value = settings.keepSites.join('\n');
    cleanOnStartupEl.checked = settings.cleanOnStartup;
    updateStartupHint();

    // Save as soon as anything changes.
    for (const el of [rangeEl, includeAppsEl, cleanOnStartupEl, keepSitesEl, ...Object.values(groupBoxes)]) {
        el.addEventListener('change', () => save());
    }
    // The text box only fires "change" when it loses focus, and closing the
    // dialog doesn't blur it, so also save while typing and when the page goes away.
    keepSitesEl.addEventListener('input', () => {
        clearTimeout(typingTimer);
        typingTimer = setTimeout(() => save(), TYPING_SAVE_MS);
    });
    window.addEventListener('pagehide', () => save({ quiet: true }));
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') save({ quiet: true });
    });
};

init();
