// Builds the extension for each browser: copies src/ plus platform/<browser>/
// into dist/<browser>/, checks that every file the manifest and pages refer to
// exists, and with --zip also writes dist/browser-cleaner-<browser>-<version>.zip
// for store upload.
//
// Usage: node scripts/build.mjs [chrome|firefox ...] [--zip]   (default: all)
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BROWSERS = fs.readdirSync(path.join(root, 'platform')).sort();

const args = process.argv.slice(2);
const zip = args.includes('--zip');
const wanted = args.filter((a) => !a.startsWith('--'));
const unknown = wanted.filter((b) => !BROWSERS.includes(b));
if (unknown.length) {
    console.error(`Unknown browser: ${unknown.join(', ')}. Choose from: ${BROWSERS.join(', ')}`);
    process.exit(1);
}
const targets = wanted.length ? wanted : BROWSERS;

const listFiles = (dir, base = dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.name.startsWith('.')) return [];
    return entry.isDirectory() ? listFiles(full, base) : [path.relative(base, full)];
});

// Every file the manifest and HTML pages point at must be in the build.
const checkReferences = (out, manifest) => {
    const refs = new Set();
    const add = (v) => { if (typeof v === 'string') refs.add(v); };
    Object.values(manifest.icons || {}).forEach(add);
    Object.values((manifest.action && manifest.action.default_icon) || {}).forEach(add);
    add(manifest.action && manifest.action.default_popup);
    add(manifest.options_ui && manifest.options_ui.page);
    add(manifest.background && manifest.background.service_worker);
    ((manifest.background && manifest.background.scripts) || []).forEach(add);
    for (const page of [...refs].filter((r) => r.endsWith('.html'))) {
        const html = fs.readFileSync(path.join(out, page), 'utf8');
        for (const m of html.matchAll(/<script[^>]*\bsrc="([^"]+)"/g)) add(m[1]);
    }
    // Chrome's service worker loads these itself with importScripts.
    const worker = manifest.background && manifest.background.service_worker;
    if (worker) {
        const js = fs.readFileSync(path.join(out, worker), 'utf8');
        for (const m of js.matchAll(/importScripts\(([^)]*)\)/g)) {
            for (const f of m[1].matchAll(/'([^']+)'/g)) add(f[1]);
        }
    }
    const missing = [...refs].filter((r) => !fs.existsSync(path.join(out, r)));
    if (missing.length) throw new Error(`missing files: ${missing.join(', ')}`);
};

// ---- minimal zip writer (deflate), so the build needs no dependencies ----
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
});
const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
};

const writeZip = (dir, files, zipPath) => {
    const locals = [];
    const centrals = [];
    let offset = 0;
    // Fixed timestamp (1 Jan 2021) so the same sources give the same zip.
    const dosTime = 0;
    const dosDate = ((2021 - 1980) << 9) | (1 << 5) | 1;
    for (const rel of files) {
        const name = Buffer.from(rel.split(path.sep).join('/'));
        const data = fs.readFileSync(path.join(dir, rel));
        const packed = zlib.deflateRawSync(data, { level: 9 });
        const crc = crc32(data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 6);
        local.writeUInt16LE(8, 8);
        local.writeUInt16LE(dosTime, 10);
        local.writeUInt16LE(dosDate, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(packed.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(name.length, 26);
        local.writeUInt16LE(0, 28);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0, 8);
        central.writeUInt16LE(8, 10);
        central.writeUInt16LE(dosTime, 12);
        central.writeUInt16LE(dosDate, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(packed.length, 20);
        central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(name.length, 28);
        central.writeUInt32LE(offset, 42);
        locals.push(local, name, packed);
        centrals.push(central, name);
        offset += local.length + name.length + packed.length;
    }
    const centralSize = centrals.reduce((n, b) => n + b.length, 0);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(offset, 16);
    fs.writeFileSync(zipPath, Buffer.concat([...locals, ...centrals, end]));
};

// ---- build ----
let failed = false;
for (const browser of targets) {
    const out = path.join(root, 'dist', browser);
    try {
        fs.rmSync(out, { recursive: true, force: true });
        fs.mkdirSync(out, { recursive: true });
        fs.cpSync(path.join(root, 'src'), out, { recursive: true });
        // Platform files are added on top; they must not replace shared ones.
        for (const rel of listFiles(path.join(root, 'platform', browser))) {
            if (fs.existsSync(path.join(out, rel))) throw new Error(`platform/${browser}/${rel} would overwrite src/${rel}`);
            fs.mkdirSync(path.dirname(path.join(out, rel)), { recursive: true });
            fs.copyFileSync(path.join(root, 'platform', browser, rel), path.join(out, rel));
        }
        const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
        checkReferences(out, manifest);
        const files = listFiles(out).sort();
        let line = `${browser}: dist/${browser}/ (${files.length} files)`;
        if (zip) {
            const zipName = `browser-cleaner-${browser}-${manifest.version}.zip`;
            writeZip(out, files, path.join(root, 'dist', zipName));
            line += `, dist/${zipName}`;
        }
        console.log(line);
    } catch (err) {
        console.error(`${browser}: build failed: ${err.message}`);
        failed = true;
    }
}
process.exit(failed ? 1 : 0);
