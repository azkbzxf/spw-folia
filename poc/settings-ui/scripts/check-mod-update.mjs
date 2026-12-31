#!/usr/bin/env node
// Regression check: pure mod auto-update decision logic.
//
// Runs with plain Node (>= 24, native TypeScript type stripping) and needs no browser, no network,
// no built WebView bundle and no host exe. It executes the real product modules
// `src/chrome/mods/{modVersions,modUpdates,modCatalog}.ts` — nothing here re-implements the rules.
//
// Usage: node poc/settings-ui/scripts/check-mod-update.mjs [--verbose]
// Exit 0 = PASS, 1 = FAIL.

import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const MODS_DIR = resolve(HERE, '..', 'src', 'chrome', 'mods');
const VERBOSE = process.argv.includes('--verbose');

/* The product modules use extensionless relative imports (`./modVersions`), which Vite and tsc
 * resolve. Node ESM does not guess extensions, so add the `.ts` suffix for relative specifiers
 * under a file: URL. This is the whole loader — no transpile step, no bundler. */
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier.startsWith('.') && !/\.[a-z0-9]+$/i.test(specifier) && context.parentURL?.startsWith('file:')) {
            const candidate = resolve(dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`);
            if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});

const { parseModCatalog, isFoliaCompatible, satisfiesFoliaRange } = await import(pathToFileURL(join(MODS_DIR, 'modCatalog.ts')).href);
const { compareModVersions, parseModVersion, isParseableModVersion, isFoliaRangeCompatible } = await import(pathToFileURL(join(MODS_DIR, 'modVersions.ts')).href);
const { resolveModUpdate, planAutoModUpdates, updateTargetKey, isUpdateApplied, shouldKeepProgress } = await import(pathToFileURL(join(MODS_DIR, 'modUpdates.ts')).href);

let passed = 0;
const failures = [];
const check = (name, condition, detail = '') => {
    if (condition) {
        passed += 1;
        if (VERBOSE) console.log(`PASS  ${name}`);
    } else {
        failures.push(name);
        console.log(`FAIL  ${name}${detail ? `  ${detail}` : ''}`);
    }
};
const section = (title) => {
    if (VERBOSE) console.log(`\n# ${title}`);
};

const SHA_NEW = 'a'.repeat(64);
const SHA_OLD = 'b'.repeat(64);

/** A ModCatalogEntry-shaped fixture; override fields per case. */
const entryOf = (overrides = {}) => ({
    id: 'mod-a',
    name: 'Mod A',
    version: '2.0.0',
    author: 'tester',
    description: '',
    origin: 'official',
    permissions: [],
    foliaRange: null,
    downloadUrl: 'https://folium-compound.cielaniska.top/downloads/mod-a-2.0.0.zip',
    downloadSha256: SHA_NEW,
    downloadFileName: 'mod-a-2.0.0.zip',
    downloadSize: 100,
    previewUrl: null,
    canInstall: true,
    category: 'visualizer',
    channel: null,
    hasClient: false,
    experimental: [],
    marketUrl: 'https://folium-compound.cielaniska.top/#mod-mod-a',
    sourceUrl: null,
    bugsUrl: null,
    addedAt: null,
    updatedAt: null,
    ...overrides,
});

// ---------------------------------------------------------------- 1. version comparison ----
section('compareModVersions (upstream Folia semantics)');
check('1.10.0 > 1.9.9 (numeric, not lexicographic)', compareModVersions('1.10.0', '1.9.9') > 0);
check('1.0.0 equals 1.0.0', compareModVersions('1.0.0', '1.0.0') === 0);
check('unparseable sorts below parseable (left)', compareModVersions('nope', '0.0.1') < 0);
check('unparseable sorts below parseable (right)', compareModVersions('0.0.1', 'nope') > 0);
check('two unparseable values compare equal', compareModVersions('nope', 'also-nope') === 0);
check('missing values do not throw and sort below parseable', compareModVersions(null, '0.0.1') < 0 && compareModVersions(undefined, undefined) === 0);
check('suffix after x.y.z is ignored (prefix compare)', compareModVersions('0.8.2-beta1', '0.8.2') === 0 && compareModVersions('0.8.2-beta1', '0.8.1') > 0);
check('two-part version is not parseable', !isParseableModVersion('2.0') && parseModVersion('2.0') === null);
check('v-prefixed version is not parseable (matches upstream regex)', parseModVersion('v2.0.0') === null);
check('parseModVersion returns numeric triple', JSON.stringify(parseModVersion('0.8.6-rc1')) === JSON.stringify([0, 8, 6]));
check('negative / leading-junk versions are not parseable', !isParseableModVersion('x1.2.3') && !isParseableModVersion(' 1.2.3'));

// ---------------------------------------------------------------- 2. candidate decision ----
section('resolveModUpdate — version gate');
const newer = resolveModUpdate({ version: '1.0.0' }, entryOf({ version: '1.2.0' }), '0.8.6');
check('newer market version is a candidate and auto-eligible', newer !== null && newer.auto === true && newer.manualReason === null && newer.version === '1.2.0' && newer.installedVersion === '1.0.0');
check('candidate carries the entry and the session target key', newer !== null && newer.entry.id === 'mod-a' && newer.targetKey === `mod-a@1.2.0#${SHA_NEW}`);
check('equal version is NOT an update', resolveModUpdate({ version: '1.2.0' }, entryOf({ version: '1.2.0' }), '0.8.6') === null);
check('older market version is NOT a downgrade candidate', resolveModUpdate({ version: '1.3.0' }, entryOf({ version: '1.2.0' }), '0.8.6') === null);
check('suffix-only difference is NOT an update', resolveModUpdate({ version: '1.2.0' }, entryOf({ version: '1.2.0-beta1' }), '0.8.6') === null);
check('newer numeric prefix with suffix IS an update', resolveModUpdate({ version: '1.2.0' }, entryOf({ version: '1.2.1-beta1' }), '0.8.6') !== null);
check('unparseable installed version → no update (conservative)', resolveModUpdate({ version: 'custom' }, entryOf({ version: '9.9.9' }), '0.8.6') === null);
check('missing installed version → no update', resolveModUpdate({ version: '' }, entryOf({ version: '9.9.9' }), '0.8.6') === null);
check('unparseable market version → no update', resolveModUpdate({ version: '1.0.0' }, entryOf({ version: 'latest' }), '0.8.6') === null);
check('both unparseable → no update', resolveModUpdate({ version: 'x' }, entryOf({ version: 'y' }), '0.8.6') === null);
check('null installed / null entry → no update', resolveModUpdate(null, entryOf(), '0.8.6') === null && resolveModUpdate({ version: '1.0.0' }, null, '0.8.6') === null);

section('resolveModUpdate — download integrity gate');
check('canInstall=false → never an update candidate', resolveModUpdate({ version: '1.0.0' }, entryOf({ canInstall: false }), '0.8.6') === null);
check('missing sha256 even with canInstall=true → no candidate', resolveModUpdate({ version: '1.0.0' }, entryOf({ downloadSha256: null }), '0.8.6') === null);
check('empty-string sha256 even with canInstall=true → no candidate', resolveModUpdate({ version: '1.0.0' }, entryOf({ downloadSha256: '' }), '0.8.6') === null);
check('missing download url even with canInstall=true → no candidate', resolveModUpdate({ version: '1.0.0' }, entryOf({ downloadUrl: null }), '0.8.6') === null);
check('missing file name even with canInstall=true → no candidate', resolveModUpdate({ version: '1.0.0' }, entryOf({ downloadFileName: null }), '0.8.6') === null);

section('resolveModUpdate — Folia compatibility policy for AUTOMATIC updates');
const compatEntry = entryOf({ version: '2.0.0', foliaRange: '>=0.8.0 <1.0.0' });
const cCompatible = resolveModUpdate({ version: '1.0.0' }, compatEntry, '0.8.6');
check('range satisfied by embedded version → auto', cCompatible !== null && cCompatible.auto === true && cCompatible.manualReason === null);
const cTooOld = resolveModUpdate({ version: '1.0.0' }, compatEntry, '0.7.29');
check('range explicitly rejects embedded version → manual only, never silent auto', cTooOld !== null && cTooOld.auto === false && cTooOld.manualReason === 'incompatible');
const cCapped = resolveModUpdate({ version: '1.0.0' }, entryOf({ version: '2.0.0', foliaRange: '>=0.7.0 <0.8.0' }), '0.8.6');
check('upper-bound rejection → manual only', cCapped !== null && cCapped.auto === false && cCapped.manualReason === 'incompatible');
const cUnknownHost = resolveModUpdate({ version: '1.0.0' }, compatEntry, null);
check('range declared but embedded version unknown → manual only', cUnknownHost !== null && cUnknownHost.auto === false && cUnknownHost.manualReason === 'unknown-host');
const cBadHost = resolveModUpdate({ version: '1.0.0' }, compatEntry, 'not-a-version');
check('range declared but embedded version unparseable → manual only', cBadHost !== null && cBadHost.auto === false && cBadHost.manualReason === 'unknown-host');
const cNoRangeNoHost = resolveModUpdate({ version: '1.0.0' }, entryOf({ version: '2.0.0', foliaRange: null }), null);
check('no declared range → auto even when embedded version is unknown', cNoRangeNoHost !== null && cNoRangeNoHost.auto === true);
const cEmptyRange = resolveModUpdate({ version: '1.0.0' }, entryOf({ version: '2.0.0', foliaRange: '  ' }), null);
check('blank declared range is treated as no requirement', cEmptyRange !== null && cEmptyRange.auto === true);
check('incompatible candidate is still offered for MANUAL update', cTooOld !== null && cTooOld.entry.downloadSha256 === SHA_NEW);

// ---------------------------------------------------------------- 3. planning ----
section('planAutoModUpdates');
const entries = [
    entryOf({ id: 'mod-a', version: '2.0.0', downloadSha256: SHA_NEW }),                    // auto
    entryOf({ id: 'mod-b', version: '1.0.0', downloadSha256: SHA_NEW }),                    // equal → none
    entryOf({ id: 'mod-d', version: '2.0.0', foliaRange: '>=0.9.0', downloadSha256: SHA_NEW }), // incompatible → manual
    entryOf({ id: 'mod-e', version: '1.5.0', downloadSha256: SHA_NEW }),                    // auto
    entryOf({ id: 'mod-f', version: '3.0.0', canInstall: false, downloadSha256: null }),    // no checksum → none
    entryOf({ id: 'mod-h', version: '9.0.0', downloadSha256: SHA_NEW }),                    // not installed → ignored
    entryOf({ id: 'mod-i', version: '2.0.0', downloadSha256: SHA_NEW }),                    // auto
];
const installed = [
    { id: 'mod-a', version: '1.0.0' },
    { id: 'mod-b', version: '1.0.0' },
    { id: 'mod-c', version: '1.0.0' }, // hand-dropped, not in market → untouched
    { id: 'mod-d', version: '1.0.0' },
    { id: 'mod-e', version: '1.4.0' },
    { id: 'mod-f', version: '1.0.0' },
    { id: 'mod-g', version: 'nope' },  // unparseable installed version
    { id: 'mod-i', version: '1.0.0' },
];
const planned = planAutoModUpdates(installed, entries, '0.8.6', new Set());
check('plans only auto-eligible, newer, verifiable installed mods in installed order',
    JSON.stringify(planned.map(c => c.id)) === JSON.stringify(['mod-a', 'mod-e', 'mod-i']),
    JSON.stringify(planned.map(c => c.id)));
check('never auto-installs an uninstalled catalog entry', !planned.some(c => c.id === 'mod-h'));
check('incompatible / unverifiable / up-to-date / unknown mods are excluded',
    !planned.some(c => ['mod-b', 'mod-c', 'mod-d', 'mod-f', 'mod-g', 'mod-h'].includes(c.id)));

const attempted = new Set([updateTargetKey(entries[0])]);
const plannedAfterAttempt = planAutoModUpdates(installed, entries, '0.8.6', attempted);
check('attempted target (mod + version + sha) is skipped for the session',
    JSON.stringify(plannedAfterAttempt.map(c => c.id)) === JSON.stringify(['mod-e', 'mod-i']),
    JSON.stringify(plannedAfterAttempt.map(c => c.id)));

const changedSha = entries.map(e => (e.id === 'mod-a' ? { ...e, downloadSha256: SHA_OLD } : e));
const plannedChangedSha = planAutoModUpdates(installed, changedSha, '0.8.6', attempted);
check('same version with a new sha256 is a NEW target and can be attempted',
    plannedChangedSha.some(c => c.id === 'mod-a'), JSON.stringify(plannedChangedSha.map(c => c.id)));

const changedVersion = entries.map(e => (e.id === 'mod-a' ? { ...e, version: '2.1.0' } : e));
const plannedChangedVersion = planAutoModUpdates(installed, changedVersion, '0.8.6', attempted);
check('newer version is a NEW target even when sha is unchanged',
    plannedChangedVersion.some(c => c.id === 'mod-a' && c.version === '2.1.0'));

const plannedUnknownHost = planAutoModUpdates(installed, entries, null, new Set());
check('unknown embedded version: ranged entries fall back to manual, rangeless entries still auto',
    JSON.stringify(plannedUnknownHost.map(c => c.id)) === JSON.stringify(['mod-a', 'mod-e', 'mod-i']),
    JSON.stringify(plannedUnknownHost.map(c => c.id)));

const rangedA = entries.map(e => (e.id === 'mod-a' ? { ...e, foliaRange: '>=0.8.0' } : e));
const plannedRangedUnknown = planAutoModUpdates(installed, rangedA, null, new Set());
check('unknown embedded version blocks auto-update of a ranged entry',
    !plannedRangedUnknown.some(c => c.id === 'mod-a'));
check('all attempted → nothing planned (no loop)', planAutoModUpdates(installed, entries, '0.8.6', new Set(planned.map(c => c.targetKey))).length === 0);
check('empty installed / empty entries → empty plan', planAutoModUpdates([], entries, '0.8.6', new Set()).length === 0 && planAutoModUpdates(installed, [], '0.8.6', new Set()).length === 0);
check('duplicate installed ids and duplicate catalog ids collapse deterministically',
    planAutoModUpdates([{ id: 'mod-a', version: '1.0.0' }, { id: 'mod-a', version: '1.0.0' }], [entryOf({ id: 'mod-a', version: '2.0.0' }), entryOf({ id: 'mod-a', version: '3.0.0' })], '0.8.6', new Set()).map(c => c.version).join(',') === '2.0.0');

section('updateTargetKey');
check('stable for identical target', updateTargetKey(entryOf({ id: 'x', version: '2.0.0', downloadSha256: SHA_NEW })) === updateTargetKey(entryOf({ id: 'x', version: '2.0.0', downloadSha256: SHA_NEW })));
check('differs by mod id / version / sha', new Set([
    updateTargetKey(entryOf({ id: 'x', version: '2.0.0', downloadSha256: SHA_NEW })),
    updateTargetKey(entryOf({ id: 'y', version: '2.0.0', downloadSha256: SHA_NEW })),
    updateTargetKey(entryOf({ id: 'x', version: '2.0.1', downloadSha256: SHA_NEW })),
    updateTargetKey(entryOf({ id: 'x', version: '2.0.0', downloadSha256: SHA_OLD })),
]).size === 4);

section('isUpdateApplied — success criterion for a running update');
check('installed version equal to target → applied', isUpdateApplied('2.0.0', '2.0.0') === true);
check('installed version newer than target → applied', isUpdateApplied('2.0.1', '2.0.0') === true);
check('installed version still older than target → not applied', isUpdateApplied('1.9.9', '2.0.0') === false);
check('prerelease suffix of the target version still counts as applied', isUpdateApplied('2.0.0-beta', '2.0.0') === true);
check('unparseable installed version is never applied (no false success)', isUpdateApplied('custom', '2.0.0') === false);
check('missing installed version is never applied', isUpdateApplied(undefined, '2.0.0') === false && isUpdateApplied(null, '2.0.0') === false);
check('unparseable target version is never applied', isUpdateApplied('9.9.9', 'weird') === false);

section('shouldKeepProgress — progress survives an update of an already-installed mod');
const installedIds = new Set(['mod-a', 'mod-b']);
const updatingIds = new Set(['mod-a']);
check('fresh install still in flight (id not installed yet) → keep progress', shouldKeepProgress('mod-new', installedIds, updatingIds) === true);
check('fresh install finished (id now installed, not updating) → drop progress', shouldKeepProgress('mod-b', installedIds, updatingIds) === false);
check('UPDATE of an already-installed mod → progress is kept while updating (the old cleanup wiped it)',
    shouldKeepProgress('mod-a', installedIds, updatingIds) === true);
check('stale progress for an installed mod with no update in flight → dropped', shouldKeepProgress('mod-c', new Set(['mod-c']), updatingIds) === false);
check('lookup accepts a Map as well as a Set',
    shouldKeepProgress('mod-a', new Map([['mod-a', {}]]), new Map([['mod-a', {}]])) === true
    && shouldKeepProgress('mod-a', new Map([['mod-a', {}]]), new Map()) === false);

// ---------------------------------------------------------------- 4. real catalog parser ----
section('integration with parseModCatalog (real catalog shape)');
const catalogRaw = JSON.stringify({
    format: 'folium-market-catalog',
    version: 3,
    commit: 'abc123',
    categories: [{ id: 'visualizer', label: { 'zh-CN': '歌词动画', en: 'Lyric visualizers' } }],
    mods: [
        {
            id: 'mod-a', name: 'Mod A', version: '2.0.0', author: 'a', origin: 'official',
            category: 'visualizer', permissions: [],
            download: { url: '/downloads/mod-a.zip', sha256: SHA_NEW, fileName: 'mod-a.zip', size: 42 },
        },
        {
            id: 'mod-d', name: 'Mod D', version: '2.0.0', author: 'd', origin: 'community',
            category: 'visualizer', folia: '>=0.9.0', permissions: [],
            download: { url: '/downloads/mod-d.zip', sha256: SHA_OLD, fileName: 'mod-d.zip' },
        },
        {
            id: 'mod-f', name: 'Mod F', version: '3.0.0', author: 'f', origin: 'community',
            category: 'visualizer', permissions: [],
            download: { url: '/downloads/mod-f.zip', fileName: 'mod-f.zip' }, // no sha256
        },
    ],
});
const parsedCatalog = parseModCatalog(catalogRaw);
check('fixture catalog parses', parsedCatalog !== null && parsedCatalog.entries.length === 3 && parsedCatalog.dropped === 0);
const parsedPlan = planAutoModUpdates(
    [{ id: 'mod-a', version: '1.0.0' }, { id: 'mod-d', version: '1.0.0' }, { id: 'mod-f', version: '1.0.0' }],
    parsedCatalog.entries,
    '0.8.6',
    new Set(),
);
check('parsed entries: only the compatible verifiable mod is auto-updated',
    parsedPlan.length === 1 && parsedPlan[0].id === 'mod-a' && parsedPlan[0].targetKey === `mod-a@2.0.0#${SHA_NEW}`,
    JSON.stringify(parsedPlan.map(c => c.id)));
check('missing sha256 in raw catalog becomes canInstall=false and is never a candidate',
    parsedCatalog.entries.find(e => e.id === 'mod-f').canInstall === false
    && resolveModUpdate({ version: '1.0.0' }, parsedCatalog.entries.find(e => e.id === 'mod-f'), '0.8.6') === null);
check('incompatible parsed entry is exposed as a MANUAL update candidate',
    resolveModUpdate({ version: '1.0.0' }, parsedCatalog.entries.find(e => e.id === 'mod-d'), '0.8.6')?.manualReason === 'incompatible');

// ---------------------------------------------------------------- 5. modCatalog refactor ----
section('modCatalog compatibility helpers still behave after moving to modVersions');
check('isFoliaCompatible: satisfied → true', isFoliaCompatible({ foliaRange: '>=0.8.0 <1.0.0' }, '0.8.6') === true);
check('isFoliaCompatible: rejected → false', isFoliaCompatible({ foliaRange: '>=0.7.0 <0.8.0' }, '0.8.6') === false);
check('isFoliaCompatible: no range → null', isFoliaCompatible({ foliaRange: null }, '0.8.6') === null);
check('isFoliaCompatible: unknown embedded → null', isFoliaCompatible({ foliaRange: '>=0.8.0' }, null) === null);
check('satisfiesFoliaRange re-export still works', satisfiesFoliaRange('>=0.8.0', parseModVersion('0.8.6')) === true && satisfiesFoliaRange('>=0.8.0', parseModVersion('0.7.9')) === false);
check('isFoliaRangeCompatible three-state parity', isFoliaRangeCompatible('>=0.8.0', '0.8.6') === true && isFoliaRangeCompatible('>=0.8.0', '0.7.0') === false && isFoliaRangeCompatible('>=0.8.0', null) === null);
check('unrecognised range syntax is not treated as an explicit rejection (same rule as the warning hint)',
    isFoliaRangeCompatible('^0.8.0', '0.7.0') === true);

// ---------------------------------------------------------------- summary ----
console.log('');
if (failures.length === 0) {
    console.log(`PASS  mod auto-update pure logic: ${passed} checks passed`);
    process.exit(0);
} else {
    console.log(`FAIL  mod auto-update pure logic: ${passed} passed, ${failures.length} failed`);
    for (const name of failures) console.log(`  - ${name}`);
    process.exit(1);
}
