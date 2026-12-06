/**
 * 真机（WebView2）验证：真实 Shim + 真实 ModHostActivator + 真实模组 + 真实设置岛。
 *
 * Edge 里的 `verify-style-memory.mjs` 验证的是 bundle 的行为；这个脚本验证的是**宿主这一侧**
 * 的三件事 —— 它们只有在真正的 WebView2 里才成立：
 *
 *  1. 新宿主的 `ModHostActivator` 真的把上游 `settingsAccess` 挂到了 visualizer 条目上
 *     （不是 null、不是只有 schema）；
 *  2. 设置岛在真实 DOM 里渲染出模组的 schema 控件，改动写进同一个参数 store，
 *     并落进上游的 `folia_folium_params_v1`；
 *  3. 选中的模组样式真的进了发出去的 config，并被记进 `spw-folia.styleId.v1`（首帧缓存）。
 *
 * 它不通过 SPW，而是直接跑打包后要用的那个 helper（`--bundle/--settings-dir/--mods-dir`），
 * 用真实的 mods 推送与真实的 WebView2。这样即使 SPW 主窗口没开也能取证。
 *
 * 用法：node scripts/verify-real-mods.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SETTINGS_ROOT = path.resolve(HERE, '..');
const WEBVIEW_ROOT = path.resolve(SETTINGS_ROOT, '..', 'webview');
const REPO_ROOT = path.resolve(WEBVIEW_ROOT, '..', '..');
const EXE = path.join(WEBVIEW_ROOT, 'host', 'build', 'spw-folia-host.exe');
const INSTALLED = path.join(
    process.env.APPDATA ?? '',
    'Salt Player for Windows', 'workshop', 'plugins', 'dev.spw.folia-0.6.2',
);
const OUT = path.join(REPO_ROOT, '.scratch', 'real-mods-verify');
fs.mkdirSync(OUT, { recursive: true });

const NL = String.fromCharCode(10);
const SHOT = path.join(OUT, 'mod-settings.png');

/** 已安装的模组清单 → 与插件 `mods` 消息同形（只取 activator 要用的字段）。 */
const readInstalledMods = () => {
    const modsDir = path.join(INSTALLED, 'mods');
    const out = [];
    for (const name of fs.readdirSync(modsDir)) {
        const dir = path.join(modsDir, name);
        if (!fs.statSync(dir).isDirectory()) continue;
        const manifestPath = path.join(dir, 'mod.json');
        if (!fs.existsSync(manifestPath)) continue;
        let manifest = {};
        try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { continue; }
        const clientEntry = fs.existsSync(path.join(dir, 'client.mjs')) ? 'client.mjs'
            : fs.existsSync(path.join(dir, 'client.js')) ? 'client.js' : null;
        if (!clientEntry) continue;
        const previewEntry = ['preview.jpg', 'preview.png', 'preview.webp']
            .find(file => fs.existsSync(path.join(dir, file))) ?? null;
        out.push({
            id: String(manifest.id || name),
            name: String(manifest.name || name),
            version: String(manifest.version || '0.0.0'),
            author: String(manifest.author || ''),
            permissions: Array.isArray(manifest.permissions) ? manifest.permissions : [],
            enabled: true,
            clientEntry,
            previewEntry,
            error: null,
        });
    }
    return out;
};

const START_MODE = process.env.START_MODE || 'sonnet';
const mods = readInstalledMods();
if (mods.length === 0) {
    console.error(`no installed mods under ${INSTALLED}/mods`);
    process.exit(2);
}
console.log(`installed mods: ${mods.map(m => m.id).join(', ')}`);

const profileDir = path.join(OUT, `profile-${Date.now().toString(36)}`);
const child = spawn(EXE, [
    '--bundle', path.join(INSTALLED, 'web'),
    '--settings-dir', process.env.REAL_MODS_SETTINGS_DIR || path.join(INSTALLED, 'web', 'settings'),
    '--settings-entry', 'settings-ui.js',
    '--mods-dir', path.join(INSTALLED, 'mods'),
    '--windowed', '--width', '1600', '--height', '1000',
    '--no-transparency', '--no-colour-key',
    '--open-settings', '--no-curtain',
    '--dev-settings', JSON.stringify({ previewAnimation: false, styleId: START_MODE, transparentPlayerBackground: false }),
    '--duration', '22000',
    '--user-data-dir', profileDir,
    '--title', 'real mods verify',
    '--no-topmost',
], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: false });

const evals = [];
const errors = [];
const hostLogs = [];
let buf = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf(NL)) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
            const msg = JSON.parse(line);
            if (msg.t === 'eval-result') evals.push(String(msg.value));
            if (msg.t === 'log') {
                const text = String(msg.msg ?? '');
                hostLogs.push(text);
                if (msg.level === 'error') errors.push(text);
            }
        } catch { /* 非 JSON 行忽略 */ }
    }
});
let stderr = '';
child.stderr.setEncoding('utf8');
child.stderr.on('data', d => { stderr += d; });

const send = payload => child.stdin.write(JSON.stringify(payload) + NL);
const evalJs = script => send({ t: 'command', command: 'eval', script });
const at = (ms, fn) => setTimeout(fn, ms);

/* 页面内每一步都返回 {name, value}；node 侧按 name 收结果。 */
/* 真实插件推模组时会**同时**做两件事：`mods` 消息（激活用）+ 把 `mods` 写进设置树再推
 * `settings`（设置岛读清单用，`useInjectedMods` 只认 `settings`）。少了后者，岛上的清单是空的，
 * 一选模组样式就会被判成「模组没装」而收回 —— 这也正是本脚本第一版失败的原因。 */
at(1200, () => send({ t: 'mods', mods }));
at(1400, () => send({ t: 'settings', settings: { mods, styleId: START_MODE, previewAnimation: false, transparentPlayerBackground: false } }));
at(3500, () => evalJs(`JSON.stringify({
    name: 'A0.lists',
    value: {
        shimSettingsMods: window.__SPW_FOLIA__?.getSettings?.()?.mods?.length ?? null,
        globalMods: window.__SPW_FOLIA_MODS__?.mods?.length ?? null,
        probe: window.__SPW_FOLIA_STYLE_PROBE__ ?? null,
    },
})`));
at(4500, () => evalJs(`JSON.stringify({
    name: 'A.visualizers',
    value: {
        count: (window.__SPW_FOLIA_MOD_VISUALIZERS__ || []).length,
        modes: (window.__SPW_FOLIA_MOD_VISUALIZERS__ || []).map(e => e.mode),
        accessType: typeof (window.__SPW_FOLIA_MOD_VISUALIZERS__ || [])[0]?.settingsAccess?.get,
        hasSchema: Array.isArray((window.__SPW_FOLIA_MOD_VISUALIZERS__ || [])[0]?.settings)
            && (window.__SPW_FOLIA_MOD_VISUALIZERS__ || [])[0].settings.length > 0,
    },
})`));
at(5000, () => evalJs(`(function(){
    const tiles = [...document.querySelectorAll('[data-value^="mod:"]')];
    const tile = tiles.find(t => t.getAttribute('data-value'));
    if (!tile) return JSON.stringify({ name: 'B.click', value: { clicked: null, tiles: tiles.length } });
    const mode = tile.getAttribute('data-value');
    tile.click();
    return JSON.stringify({ name: 'B.click', value: { clicked: mode, tiles: tiles.length } });
})()`));
at(5600, () => evalJs(`JSON.stringify({
    name: 'B2.afterClick',
    value: {
        probe: window.__SPW_FOLIA_STYLE_PROBE__ ?? null,
        checkedTile: document.querySelector('[data-value][aria-checked="true"]')?.getAttribute('data-value') ?? null,
        configMode: window.__SPW_FOLIA__?.lastConfig?.()?.visualizerMode ?? null,
        hasForm: document.querySelectorAll('[data-spw-mod-settings]').length,
    },
})`));
at(4300, () => evalJs(`JSON.stringify({
    name: 'R.rendered',
    value: (function(){
        const host = document.querySelector('[data-folium-kind="visualizer"]');
        return {
            startMode: ${JSON.stringify(START_MODE)},
            owner: host ? host.getAttribute('data-folium-owner') : null,
            entry: host ? host.getAttribute('data-folium-entry') : null,
            configMode: window.__SPW_FOLIA__?.lastConfig?.()?.visualizerMode ?? null,
            republishes: window.__SPW_MODS_READY_REPUBLISH__ ?? -1,
            history: (window.__spwFoliaPublishHistory || []).map(e => [e.at, e.mode]),
        };
    })(),
})`));
at(7000, () => evalJs(`JSON.stringify({
    name: 'C.panel',
    value: {
        formCount: document.querySelectorAll('[data-spw-mod-settings]').length,
        settingsCount: document.querySelector('[data-spw-mod-settings]')?.getAttribute('data-spw-mod-settings-count') ?? null,
        keys: [...document.querySelectorAll('[data-spw-mod-setting]')].map(e => e.getAttribute('data-spw-mod-setting')),
        unavailable: document.querySelector('[data-spw-mod-settings-unavailable]') !== null,
        configMode: window.__SPW_FOLIA__?.lastConfig?.()?.visualizerMode ?? null,
        cachedMode: localStorage.getItem('spw-folia.styleId.v1'),
    },
})`));
at(7600, () => evalJs(`(function(){
    const box = document.querySelector('[data-spw-mod-setting-type="boolean"] input[type=checkbox]');
    const range = document.querySelector('[data-spw-mod-setting-type="number"] input[type=range]');
    const control = box || range;
    if (!control) return JSON.stringify({ name: 'D.edit', value: { edited: false, why: 'no-editable-control' } });
    if (box) { box.click(); return JSON.stringify({ name: 'D.edit', value: { edited: 'boolean', key: box.closest('[data-spw-mod-setting]')?.getAttribute('data-spw-mod-setting') } }); }
    range.value = String(Number(range.value) + 0.05);
    range.dispatchEvent(new Event('input', { bubbles: true }));
    range.dispatchEvent(new Event('change', { bubbles: true }));
    return JSON.stringify({ name: 'D.edit', value: { edited: 'number', key: range.closest('[data-spw-mod-setting]')?.getAttribute('data-spw-mod-setting') } });
})()`));
at(9000, () => evalJs(`JSON.stringify({
    name: 'E.persist',
    value: {
        params: (function(){ try { return JSON.parse(localStorage.getItem('folia_folium_params_v1') || 'null'); } catch { return 'unparsable'; } })(),
        configMode: window.__SPW_FOLIA__?.lastConfig?.()?.visualizerMode ?? null,
        cachedMode: localStorage.getItem('spw-folia.styleId.v1'),
        styleProbe: window.__SPW_FOLIA_STYLE_PROBE__ || null,
    },
})`));
at(9800, () => send({ t: 'command', command: 'screenshot', path: SHOT }));
at(20000, () => send({ t: 'command', command: 'close' }));

const peel = raw => {
    let value = raw;
    for (let i = 0; i < 4; i += 1) {
        if (typeof value !== 'string') break;
        const text = value.trim();
        if (!text.startsWith('[') && !text.startsWith('{') && !text.startsWith('"')) break;
        try { value = JSON.parse(text); } catch { break; }
    }
    return value;
};

child.on('exit', code => {
    console.log(`[real-mods] host exit code=${code}`);
    if (stderr.trim()) console.log('[stderr]', stderr.trim().slice(0, 1200));
    if (errors.length) {
        console.log('--- page errors (first 12) ---');
        for (const error of errors.slice(0, 12)) console.log(error.slice(0, 400));
    }
    const results = {};
    for (const raw of evals) {
        const value = peel(raw);
        if (value && typeof value === 'object' && value.name) results[value.name] = value.value;
    }
    console.log('--- host log (mods/settings related) ---');
    for (const line of hostLogs.filter(l => /mods|settings|replay|nav/i.test(l)).slice(0, 40)) console.log(line.slice(0, 220));
    console.log('--- probe results ---');
    for (const [name, value] of Object.entries(results)) console.log(`${name} = ${JSON.stringify(value)}`);

    const get = name => results[name] ?? {};
    const r = get('R.rendered');
    const a = get('A.visualizers');
    const b = get('B.click');
    const c = get('C.panel');
    const d = get('D.edit');
    const e = get('E.persist');

    let failures = 0;
    const check = (name, ok, detail = '') => {
        console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
        if (!ok) failures += 1;
    };
    const a0 = get('A0.lists');
    console.log('A0.lists =', JSON.stringify(a0));
    console.log('R.rendered =', JSON.stringify(r));
    if (String(r.startMode || '').startsWith('mod:')) {
        check('R1 启动时就是模组样式：播放页真的在渲染该模组',
            r.owner === String(r.startMode).split(':')[1] && r.configMode === r.startMode,
            JSON.stringify(r));
    }
    check('A1 真机注册了模组 visualizer', Array.isArray(a.modes) && a.modes.length > 0, JSON.stringify(a.modes));
    check('A2 条目带可用的 settingsAccess', a.accessType === 'function', String(a.accessType));
    check('A3 条目带 schema 数据', a.hasSchema === true);
    check('B1 货架上有模组格并点了它', typeof b.clicked === 'string' && b.clicked.startsWith('mod:'), String(b.clicked));
    check('C1 设置面板渲染了模组 schema', (c.formCount ?? 0) > 0 && Number(c.settingsCount) > 0, JSON.stringify({ formCount: c.formCount, count: c.settingsCount }));
    check('C2 参数通道不是「未就绪」', c.unavailable === false);
    check('C3 config 里是真的模组 mode', typeof c.configMode === 'string' && c.configMode.startsWith('mod:'), String(c.configMode));
    check('C4 首帧缓存写入了同一个 mode', c.cachedMode === c.configMode, `${c.cachedMode} vs ${c.configMode}`);
    check('D1 改了一个真实控件', d.edited === true || d.edited === 'boolean' || d.edited === 'number', JSON.stringify(d));
    const scopes = e.params && typeof e.params === 'object'
        ? Object.keys(e.params).filter(key => key.startsWith('visualizer:'))
        : [];
    check('E1 值落进上游参数 store（folia_folium_params_v1）', scopes.length > 0, JSON.stringify(Object.keys(e.params ?? {})));
    check('E2 改完 config 仍是模组 mode', typeof e.configMode === 'string' && e.configMode.startsWith('mod:'), String(e.configMode));
    check('E3 样式探针报告的是同一个 mode', e.styleProbe?.mode === e.configMode, JSON.stringify(e.styleProbe));

    fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ results, errors, screenshot: SHOT }, null, 2));
    console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAIL(S)`);
    process.exitCode = failures === 0 ? 0 : 1;
});
