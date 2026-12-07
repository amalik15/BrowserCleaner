// Sets the extension version in both manifests and package.json.
// Usage: npm run bump -- 1.1
// Merging a version change into main publishes it as a release (see
// .github/workflows/build.yml).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFESTS = fs.readdirSync(path.join(root, 'platform')).sort()
    .map((browser) => path.join('platform', browser, 'manifest.json'));

const fail = (message) => {
    console.error(message);
    process.exit(1);
};

const next = process.argv[2];
// Chrome and Firefox: 1 to 4 numbers from 0 to 65535, no leading zeros.
const VALID = /^(0|[1-9]\d{0,4})(\.(0|[1-9]\d{0,4})){0,3}$/;
if (!next) fail('Usage: npm run bump -- <version>   e.g. npm run bump -- 1.1');
if (!VALID.test(next) || next.split('.').some((n) => Number(n) > 65535)) {
    fail(`"${next}" isn't a valid extension version. Use 1 to 4 numbers separated by dots, e.g. 1.1 or 1.0.1.`);
}

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const versionOf = (rel) => JSON.parse(read(rel)).version;

const versions = [...new Set(MANIFESTS.map(versionOf))];
if (versions.length > 1) fail(`The manifests disagree on the current version (${versions.join(', ')}). Fix that first.`);
const current = versions[0];

// Compare numerically, missing parts count as 0: 1.1 > 1.0.9, 1.0 == 1.0.0.
const compare = (a, b) => {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < 4; i++) {
        const d = (pa[i] || 0) - (pb[i] || 0);
        if (d) return d;
    }
    return 0;
};
if (compare(next, current) <= 0) fail(`${next} isn't higher than the current version ${current}. Stores and Mozilla signing need a higher version.`);

// Replace only the top-level "version" value so the files keep their formatting.
const setVersion = (rel, value) => {
    const text = read(rel);
    const updated = text.replace(/^(\s{2}"version":\s*")[^"]*(")/m, `$1${value}$2`);
    if (updated === text) fail(`Couldn't find "version" in ${rel}.`);
    fs.writeFileSync(path.join(root, rel), updated);
    if (versionOf(rel) !== value) fail(`Updating ${rel} went wrong; check the file.`);
};

for (const manifest of MANIFESTS) setVersion(manifest, next);
// npm wants exactly three parts: 1.1 -> 1.1.0, and a fourth part becomes
// build metadata: 1.1.0.1 -> 1.1.0+1.
const parts = [...next.split('.'), '0', '0'];
setVersion('package.json', `${parts.slice(0, 3).join('.')}${parts[3] && next.split('.').length === 4 ? `+${parts[3]}` : ''}`);

console.log(`Version ${current} -> ${next} in ${[...MANIFESTS, 'package.json'].join(', ')}.`);
console.log('Commit this in a pull request; merging it into main publishes the release.');
