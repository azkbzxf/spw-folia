/**
 * 歌词样式「记忆」与模组设置面板的**真机**回归（把真实的 settings-ui bundle 跑在 headless Edge 里）。
 *
 * 为什么不是又一份「复刻逻辑」的脚本：这个功能过去失败过很多次，每一次都是「脚本说对、真机不对」
 * —— 复刻的是我以为的代码，不是页面真正跑的代码。这里加载 `dist/settings-ui.js`（`vite build`
 * 的产物），在真正的 DOM 里点击货架、打开设置页、读发布出去的 config，断言的正是用户看到的东西。
 *
 * 覆盖：
 *  1. 首帧就是缓存里的内置样式（不闪回默认 `sonnet`）；
 *  2. 首帧就是缓存里的模组样式 `mod:room:room`；
 *  3. 模组设置面板按 schema 渲染、值读/写都进同一个 `settingsAccess`（改完立刻回显）；
 *  4. 切换模组时面板跟着换（`key` 跟的是真正的 mode）；
 *  5. 用户选过样式后，一条更旧的远端 `settings` 不能把它盖回去；
 *  6. 模组被卸载（`mods: []`）→ 当前模组样式收回内置目标；
 *  7. 刷新页面后仍是用户最后选的那个模组样式（首帧缓存 + 设置树持久化）。
 *
 * 用法：node scripts/verify-style-memory.mjs
 * 退出码 0 = 全过。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(HERE, '../dist');
const BUNDLE = path.join(DIST, 'settings-ui.js');
const EDGE = process.env.EDGE_PATH
    || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

if (!fs.existsSync(BUNDLE)) {
    console.error(`missing ${BUNDLE}; run: npx vite build`);
    process.exit(2);
}
if (!fs.existsSync(EDGE)) {
    console.error(`missing Edge at ${EDGE}; set EDGE_PATH`);
    process.exit(2);
}

const HARNESS_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<style>html,body{margin:0;width:1776px;height:1110px;background:#111;color:#eee;font:13px/1.4 sans-serif}</style>
</head><body><div id="root"></div><script type="module" src="/settings-ui.js"></script></body></html>`;

const MIME = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json' };

const serve = () => new Promise(resolve => {
    const server = http.createServer((req, res) => {
        const url = (req.url ?? '/').split('?')[0];
        if (url === '/seed.html') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><body>seed</body></html>');
            return;
        }
        if (url === '/' || url === '/harness.html' || url === '/index.html') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end(HARNESS_HTML);
            return;
        }
        const file = path.join(DIST, decodeURIComponent(url));
        if (!file.startsWith(DIST) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
            res.writeHead(404); res.end('not found'); return;
        }
        res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' });
        res.end(fs.readFileSync(file));
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
});

/* ------------------------------------------------------------------ fake page env -- */
/* 这段在**页面脚本之前**执行：装一份最小的 `window.__SPW_FOLIA__`（真实 Shim 的形状），
 * 以及模组清单 / visualizer 条目 / 参数 store。页面代码原样跑，不改一行。 */
const installFakeEnv = () => {
    if (window.__FAKE_ENV_INSTALLED__) return;
    window.__FAKE_ENV_INSTALLED__ = true;
    const readJson = (key, fallback) => {
        try {
            const raw = localStorage.getItem(key);
            return raw === null ? fallback : JSON.parse(raw);
        } catch { return fallback; }
    };

    const tree = readJson('__fake_tree__', {});
    const mods = readJson('__fake_mods__', []);
    const visualizersData = readJson('__fake_viz__', []);
    const accessInitial = readJson('__fake_access__', {});

    /* 只在第一次导航时播种缓存；刷新时保留页面自己写进去的值 —— 那正是被测的行为。 */
    if (!localStorage.getItem('__fake_seeded__')) {
        const cache = localStorage.getItem('__fake_cache__');
        if (cache !== null) localStorage.setItem('spw-folia.styleId.v1', cache);
        localStorage.setItem('__fake_seeded__', '1');
    }

    const accessListeners = new Set();
    const accessState = { ...accessInitial };
    const accessCalls = [];
    /* 快照必须是**稳定引用**（上游 `createFoliumParamAccess` 也是这样）：`useSyncExternalStore`
     * 的 getSnapshot 每次返回新对象会触发无限重渲染。 */
    let accessSnapshot = { ...accessState };
    const notifyAccess = () => {
        accessSnapshot = { ...accessState };
        accessListeners.forEach(fn => { try { fn(); } catch { /* ignore */ } });
    };
    window.__FAKE_ACCESS__ = {
        calls: accessCalls,
        get: () => accessSnapshot,
        set: patch => {
            accessCalls.push(patch);
            Object.assign(accessState, patch);
            notifyAccess();
        },
        reset: () => {
            accessCalls.push({ __reset: true });
            for (const key of Object.keys(accessState)) delete accessState[key];
            Object.assign(accessState, accessInitial);
            notifyAccess();
        },
        onChange: fn => {
            accessListeners.add(fn);
            return () => accessListeners.delete(fn);
        },
    };

    const listeners = new Map();
    const emit = (type, payload) => {
        for (const fn of [...(listeners.get(type) ?? [])]) {
            try { fn(payload); } catch (error) { console.error('[harness] listener', type, error); }
        }
    };

    const configs = [];
    const sent = [];
    /* 真实插件每次推设置树都会把注入成员 `mods` 带上（`withInjectedMembers`）。 */
    let settings = { mods, ...(tree && typeof tree === 'object' ? tree : {}) };

    window.__FAKE_CONFIGS__ = configs;
    window.__FAKE_SETTINGS_SENT__ = sent;
    window.__FAKE_PUSH_SETTINGS__ = next => {
        settings = { mods: window.__SPW_FOLIA_MODS__.mods, ...next };
        if (Array.isArray(next.mods)) window.__SPW_FOLIA_MODS__.mods = next.mods;
        emit('settings', settings);
    };
    window.__FAKE_SET_MODS__ = next => {
        window.__SPW_FOLIA_MODS__.mods = next;
        settings = { ...settings, mods: next };
        emit('mods', next);
        emit('settings', settings);
    };

    const bridge = {
        protocol: 3,
        on: (type, fn) => {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
            return () => {
                const list = listeners.get(type);
                if (list) listeners.set(type, list.filter(item => item !== fn));
            };
        },
        emit,
        pushConfig: config => configs.push(config),
        lastConfig: () => configs[configs.length - 1] ?? null,
        getSettings: () => settings,
        setSettings: partial => sent.push(partial),
        requestClose: () => undefined,
        inputs: {
            state: { posMs: 42000, durationMs: 287000, playing: true, rate: 1, tsMs: Date.now(), lyricOffsetMs: 0, playerState: 'PLAYING' },
            track: { id: 't1', title: '测试歌曲', artist: '测试', album: '测试', coverUrl: null },
            lyrics: { lines: [{ startMs: 0, endMs: 10_000, main: '第一句歌词' }, { startMs: 10_000, endMs: 20_000, main: '第二句歌词' }] },
            queue: { mode: 'circle', index: 0, items: [] },
        },
        ui: { isSettingsOpen: () => false, openSettings: () => undefined, closeSettings: () => undefined, toggleSettings: () => undefined },
    };
    window.__SPW_FOLIA__ = bridge;

    /* 真实 activator 会把上游 `settingsAccess` 以不可枚举属性挂在条目上；这里模拟同样的形状。 */
    const visualizers = visualizersData.map(item => {
        const entry = item;
        try {
            Object.defineProperty(entry, 'settingsAccess', {
                value: window.__FAKE_ACCESS__,
                enumerable: false,
                configurable: true,
                writable: false,
            });
        } catch { /* ignore */ }
        return entry;
    });
    visualizers.subscribe = () => () => undefined;
    visualizers.snapshot = () => visualizers.slice();
    window.__SPW_FOLIA_MOD_VISUALIZERS__ = visualizers;
    window.__SPW_FOLIA_MODS__ = { mods, host: { modsBase: 'https://spw-folia-mods.local/' } };
};

/* ------------------------------------------------------------------ assertions ----- */
let failures = 0;
const check = (name, ok, detail = '') => {
    if (ok) {
        console.log(`PASS  ${name}`);
    } else {
        failures += 1;
        console.log(`FAIL  ${name}${detail ? `  (${detail})` : ''}`);
    }
};

const waitFor = async (page, fn, timeout = 15_000, label = 'condition') => {
    const started = Date.now();
    for (;;) {
        if (await page.evaluate(fn)) return;
        if (Date.now() - started > timeout) throw new Error(`timeout waiting for ${label}`);
        await new Promise(r => setTimeout(r, 100));
    }
};

const latestMode = page => page.evaluate(() => {
    const configs = window.__FAKE_CONFIGS__ ?? [];
    return configs.length > 0 ? configs[configs.length - 1].visualizerMode : null;
});

const firstMode = page => page.evaluate(() => (window.__FAKE_CONFIGS__ ?? [])[0]?.visualizerMode ?? null);

const MODS = [
    { id: 'room', name: '房间', version: '1.0.0', author: 'x', permissions: [], enabled: true, clientEntry: 'client.mjs', previewEntry: null, error: null },
    { id: 'wave-light', name: '波光', version: '1.0.0', author: 'x', permissions: [], enabled: true, clientEntry: 'client.mjs', previewEntry: null, error: null },
    { id: 'gone', name: '已卸载', version: '1.0.0', author: 'x', permissions: [], enabled: true, clientEntry: 'client.mjs', previewEntry: null, error: null },
];

const VISUALIZERS = [
    {
        mode: 'mod:room:room', modId: 'room', vizId: 'room', id: 'room:room', label: '房间（模组）',
        order: 500, hostBackground: true, hasCustomPanel: false,
        settings: [
            { key: 'textColor', type: 'color', defaultValue: '#ffffff', label: { 'zh-CN': '文字颜色', en: 'Text colour' } },
            { key: 'keywordScale', type: 'number', defaultValue: 1, min: 0.5, max: 1.5, step: 0.01, label: { 'zh-CN': '关键词缩放', en: 'Keyword scale' } },
            { key: 'keywordColoring', type: 'boolean', defaultValue: false, label: { 'zh-CN': '关键词着色', en: 'Keyword colouring' } },
        ],
    },
    {
        mode: 'mod:wave-light:wave', modId: 'wave-light', vizId: 'wave', id: 'wave-light:wave', label: '波光（模组）',
        order: 510, hostBackground: true, hasCustomPanel: false,
        settings: [
            { key: 'amplitude', type: 'number', defaultValue: 0.4, min: 0, max: 1, step: 0.01, label: '波幅' },
        ],
    },
];

const seed = async (page, base, { cache, tree, mods, viz, access, legacy }) => {
    await page.evaluateOnNewDocument(installFakeEnv);
    /* 种子页与 bundle 同源、但不加载 bundle：在这里写 localStorage，下一次导航的
     * `evaluateOnNewDocument` 才读得到。先在种子页 clear 再写，保证 `__fake_seeded__` 不会
     * 提前把缓存播种挡掉。 */
    await page.goto(`${base}/seed.html`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(({ cache, tree, mods, viz, access, legacy }) => {
        localStorage.clear();
        if (cache !== null && cache !== undefined) localStorage.setItem('__fake_cache__', cache);
        localStorage.setItem('__fake_tree__', JSON.stringify(tree ?? {}));
        localStorage.setItem('__fake_mods__', JSON.stringify(mods ?? []));
        localStorage.setItem('__fake_viz__', JSON.stringify(viz ?? []));
        localStorage.setItem('__fake_access__', JSON.stringify(access ?? {}));
        if (legacy) localStorage.setItem('spw-folia.modStyle.v1', legacy);
    }, { cache, tree, mods, viz, access, legacy });
};

const boot = async (page, base) => {
    await page.goto(`${base}/harness.html`, { waitUntil: 'domcontentloaded' });
    await waitFor(page, () => Boolean(window.__SPW_FOLIA_SETTINGS_UI_READY__), 20_000, 'settings-ui ready');
    await waitFor(page, () => (window.__FAKE_CONFIGS__ ?? []).length > 0, 15_000, 'first config');
};

const openSettings = async page => {
    await page.evaluate(() => window.__SPW_FOLIA__.emit('ui', { action: 'open-settings' }));
    await waitFor(page, () => document.querySelector('[data-spw-shelf]') !== null, 10_000, 'settings stage');
};

const main = async () => {
    const server = await serve();
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await puppeteer.launch({
        executablePath: EDGE,
        headless: true,
        args: ['--disable-gpu', '--no-first-run', '--no-default-browser-check', '--window-size=1800,1150'],
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1776, height: 1110 });
    page.on('pageerror', error => console.log('[pageerror]', String(error).slice(0, 300)));
    page.on('console', message => {
        if (message.type() === 'error') console.log('[console.error]', message.text().slice(0, 300));
    });

    try {
        /* ---------------------------------------------------------------- 1. 内置样式首帧 -- */
        await seed(page, base, { cache: 'tempera', tree: {}, mods: MODS, viz: VISUALIZERS, access: {} });
        await boot(page, base);
        check('内置样式：首帧就是缓存里的 tempera', await firstMode(page) === 'tempera', String(await firstMode(page)));

        /* ---------------------------------------------------------------- 2. 模组样式首帧 -- */
        await seed(page, base, { cache: 'mod:room:room', tree: {}, mods: MODS, viz: VISUALIZERS, access: {} });
        await boot(page, base);
        const first = await firstMode(page);
        check('模组样式：首帧就是 mod:room:room', first === 'mod:room:room', String(first));

        /* ---------------------------------------------------------------- 3. 模组设置面板 -- */
        await openSettings(page);
        await waitFor(page, () => document.querySelector('[data-spw-mod-settings]') !== null, 10_000, 'mod settings form');
        const formInfo = await page.evaluate(() => {
            const form = document.querySelector('[data-spw-mod-settings]');
            return {
                count: form?.getAttribute('data-spw-mod-settings-count'),
                keys: [...document.querySelectorAll('[data-spw-mod-setting]')].map(el => el.getAttribute('data-spw-mod-setting')),
                checkboxes: document.querySelectorAll('[data-spw-mod-setting-type="boolean"] input[type=checkbox]').length,
                ranges: document.querySelectorAll('[data-spw-mod-setting-type="number"] input[type=range]').length,
                unavailable: document.querySelector('[data-spw-mod-settings-unavailable]') !== null,
            };
        });
        check('模组面板：渲染了 3 个 schema 控件', formInfo.count === '3' && formInfo.checkboxes === 1 && formInfo.ranges === 1,
            JSON.stringify(formInfo));
        check('模组面板：参数通道可用（不是「未就绪」）', formInfo.unavailable === false);

        await page.evaluate(() => {
            const box = document.querySelector('[data-spw-mod-setting="keywordColoring"] input[type=checkbox]');
            box?.click();
        });
        const writeCheck = await page.evaluate(() => ({
            calls: window.__FAKE_ACCESS__.calls,
            checked: document.querySelector('[data-spw-mod-setting="keywordColoring"] input[type=checkbox]')?.checked ?? null,
            live: window.__FAKE_ACCESS__.get(),
        }));
        check('模组面板：改动写进同一个 settingsAccess',
            Array.isArray(writeCheck.calls) && writeCheck.calls.some(call => call.keywordColoring === true),
            JSON.stringify(writeCheck.calls));
        check('模组面板：控件立刻回显', writeCheck.checked === true);

        /* ---------------------------------------------------------------- 4. 切模组，面板跟着换 -- */
        await page.evaluate(() => {
            document.querySelector('[data-value="mod:wave-light:wave"]')?.click();
        });
        await waitFor(page, () => document.querySelector('[data-spw-mod-settings-count="1"]') !== null, 10_000, 'wave panel');
        await waitFor(page, () => {
            const configs = window.__FAKE_CONFIGS__ ?? [];
            return configs.length > 0 && configs[configs.length - 1].visualizerMode === 'mod:wave-light:wave';
        }, 5_000, 'wave config').catch(() => undefined);
        const switched = await page.evaluate(() => ({
            count: document.querySelector('[data-spw-mod-settings]')?.getAttribute('data-spw-mod-settings-count'),
            keys: [...document.querySelectorAll('[data-spw-mod-setting]')].map(el => el.getAttribute('data-spw-mod-setting')),
            mode: window.__FAKE_CONFIGS__[window.__FAKE_CONFIGS__.length - 1]?.visualizerMode ?? null,
        }));
        check('切到另一个模组：面板换成它自己的 schema', switched.count === '1' && switched.keys.includes('amplitude'),
            JSON.stringify(switched));
        check('切到另一个模组：发布出去的 mode 跟着变', switched.mode === 'mod:wave-light:wave', String(switched.mode));

        /* ---------------------------------------------------------------- 5. 旧远端不能覆盖用户选择 -- */
        await page.evaluate(() => window.__FAKE_PUSH_SETTINGS__({ styleId: 'sonnet' }));
        await new Promise(r => setTimeout(r, 400));
        const afterStale = await latestMode(page);
        check('用户选过之后：旧的远端 styleId 不覆盖', afterStale === 'mod:wave-light:wave', String(afterStale));

        /* ---------------------------------------------------------------- 6. 模组没了 → 收回内置 -- */
        await page.evaluate(() => window.__FAKE_PUSH_SETTINGS__({ mods: [] }));
        await waitFor(page, () => {
            const configs = window.__FAKE_CONFIGS__ ?? [];
            return configs.length > 0 && configs[configs.length - 1].visualizerMode === 'sonnet';
        }, 5_000, 'fallback to sonnet').catch(() => undefined);
        const afterRemoval = await latestMode(page);
        check('模组被卸载：当前 mod 样式收回内置目标 sonnet', afterRemoval === 'sonnet', String(afterRemoval));

        /* ---------------------------------------------------------------- 7. 刷新后仍是最后选的那个 -- */
        /* 先恢复模组清单（上一步把 room 也一起「卸载」了），再选一次模组样式。 */
        await page.evaluate(mods => window.__FAKE_SET_MODS__(mods), MODS);
        await waitFor(page, () => document.querySelector('[data-value="mod:room:room"]') !== null, 10_000, 'room tile restored');
        await page.evaluate(() => {
            document.querySelector('[data-value="mod:room:room"]')?.click();
        });
        await waitFor(page, () => window.__FAKE_CONFIGS__[window.__FAKE_CONFIGS__.length - 1]?.visualizerMode === 'mod:room:room',
            5_000, 'room selected again');
        const persisted = await page.evaluate(() => {
            const sent = window.__FAKE_SETTINGS_SENT__ ?? [];
            return sent.length > 0 ? sent[sent.length - 1] : null;
        });
        check('持久化：页面把 mod:room:room 写进了设置快照', persisted?.styleId === 'mod:room:room',
            JSON.stringify(persisted?.styleId));

        await page.evaluate(tree => {
            localStorage.setItem('__fake_tree__', JSON.stringify(tree));
            localStorage.setItem('__fake_mods__', JSON.stringify(JSON.parse(localStorage.getItem('__fake_mods__') ?? '[]')));
        }, persisted ?? {});
        /* 模组清单要恢复成「room 在」，模拟插件重启后重新注入。 */
        await page.evaluate(mods => { localStorage.setItem('__fake_mods__', JSON.stringify(mods)); }, MODS);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await waitFor(page, () => Boolean(window.__SPW_FOLIA_SETTINGS_UI_READY__), 20_000, 'ready after reload');
        await waitFor(page, () => (window.__FAKE_CONFIGS__ ?? []).length > 0, 15_000, 'config after reload');
        const afterReload = await firstMode(page);
        check('刷新后：首帧仍是记忆中的 mod:room:room', afterReload === 'mod:room:room', String(afterReload));
        /* ---------------------------------------------------------------- 8. 旧键迁移 -- */
        /* 升级路径：旧版只把模组样式存在 `spw-folia.modStyle.v1`，设置树里是内置 styleId。
         * 迁移值必须生效，并且要写回设置树（否则下一次启动旧键已删、记忆就丢了）。 */
        await seed(page, base, {
            cache: null,
            legacy: 'mod:room:room',
            tree: { styleId: 'sonnet' },
            mods: MODS,
            viz: VISUALIZERS,
            access: {},
        });
        await boot(page, base);
        const migratedMode = await firstMode(page);
        check('迁移：旧键的模组样式生效（不被设置树的旧 styleId 覆盖）', migratedMode === 'mod:room:room', String(migratedMode));
        const migratedSent = await page.evaluate(() => {
            const sent = window.__FAKE_SETTINGS_SENT__ ?? [];
            const last = sent[sent.length - 1] ?? null;
            return {
                styleId: last?.styleId ?? null,
                newKey: localStorage.getItem('spw-folia.styleId.v1'),
                legacyKey: localStorage.getItem('spw-folia.modStyle.v1'),
            };
        });
        check('迁移：迁移值被写回设置树', migratedSent.styleId === 'mod:room:room', String(migratedSent.styleId));
        check('迁移：旧键已删除、新键已建立',
            migratedSent.newKey === 'mod:room:room' && migratedSent.legacyKey === null,
            JSON.stringify(migratedSent));
        /* ------------------------------------------------ 9. 全不选后仍留在随机池 -- */
        /* 另一个会话的产物：点「全不选」只清池子（写显式哨兵），**不关随机开关** ——
         * 关开关会让上游把随机池视图换成普通样式货架，看起来就是「跳到别的样式」。 */
        await seed(page, base, {
            cache: 'sonnet',
            tree: {
                styleId: 'sonnet',
                randomVisualizerModePerSong: true,
                randomVisualizerModes: ['sonnet', 'tempera', 'lumiere'],
            },
            mods: MODS,
            viz: VISUALIZERS,
            access: {},
        });
        await boot(page, base);
        await openSettings(page);
        await waitFor(page, () => document.querySelector('[data-spw-random-pool]') !== null, 10_000, 'random pool');
        /* 按文案找「全不选」：kit 的 `<Button>` 不透传 `data-*`（它只接 onClick/variant/…），
         * 所以源码里那个 `data-spw-random-select-none` 不会出现在 DOM 上 —— 这是另一个会话的
         * 小疏漏，不影响行为，但测试不能依赖它。 */
        const noneClick = await page.evaluate(() => {
            const pool = document.querySelector('[data-spw-random-pool]');
            const buttons = pool ? [...pool.querySelectorAll('button')] : [];
            const button = buttons.find(item => /全不选|select none|clear/i.test(item.textContent || ''));
            if (!button) return { clicked: false, labels: buttons.map(item => item.textContent) };
            button.click();
            return { clicked: true, label: button.textContent };
        });
        check('全不选：按钮存在并已点击', noneClick.clicked === true, JSON.stringify(noneClick));
        await new Promise(r => setTimeout(r, 500));
        await new Promise(r => setTimeout(r, 500));
        const poolAfter = await page.evaluate(() => {
            const configs = window.__FAKE_CONFIGS__ ?? [];
            const last = configs[configs.length - 1] ?? null;
            const pool = document.querySelector('[data-spw-random-pool]');
            return {
                poolPresent: pool !== null,
                perSong: last?.randomVisualizerModePerSong ?? null,
                pool: last?.randomVisualizerModes ?? null,
                checked: pool ? pool.querySelectorAll('[aria-checked="true"]').length : 0,
            };
        });
        check('全不选：仍留在随机池界面', poolAfter.poolPresent === true, JSON.stringify(poolAfter));
        check('全不选：随机开关保持开启', poolAfter.perSong === true, String(poolAfter.perSong));
        check('全不选：池子写成显式空哨兵',
            Array.isArray(poolAfter.pool) && poolAfter.pool.length === 1
                && String(poolAfter.pool[0]).startsWith('__spw_random_pool_none__'),
            JSON.stringify(poolAfter.pool));
    } finally {
        await browser.close();
        server.close();
    }

    console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAIL(S)`);
    process.exit(failures === 0 ? 0 : 1);
};

main().catch(error => {
    console.error(error);
    process.exit(1);
});
