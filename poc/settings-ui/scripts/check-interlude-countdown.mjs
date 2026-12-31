#!/usr/bin/env node
/**
 * 预备倒计时点（`......`）回归：在纯 Node 里执行真实的 `publisher/config.ts` → `buildLyricData` /
 * `buildLine` 与 `publisher/interludes.ts`，不启浏览器、不联网、不构建 bundle。
 *
 *   node poc/settings-ui/scripts/check-interlude-countdown.mjs
 *
 * 需要 Node 24（默认剥离 TS 类型 + `module.registerHooks`）。`config.ts` 顶部还 import 了设置默认值、
 * 调参、上游纯函数等与歌词映射无关的运行时模块，它们会牵出 zustand / visualizer 一整套依赖；
 * 这里只用 resolve/load hook 把这几个无关模块换成空壳，歌词映射本身（`config.ts` 的
 * `buildLine` / `buildLyricData`、`interludes.ts` 的 `attachInterludes`）全部按真实源码执行。
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const settingsUi = path.resolve(scriptDir, '..');
const configUrl = pathToFileURL(path.join(settingsUi, 'src/publisher/config.ts')).href;
const interludesUrl = pathToFileURL(path.join(settingsUi, 'src/publisher/interludes.ts')).href;

/** config.ts 里与 buildLine / buildLyricData 无关、却会拉起重依赖的运行时 import → 最小空壳。 */
const STUBS = new Map([
    ['@/utils/lyrics/subtitleOverlayLayout', 'export const DEFAULT_SUBTITLE_OVERLAY_LAYOUT = {};'],
    ['@/utils/lyricRenderQuality', 'export const DEFAULT_LYRIC_RENDER_QUALITY = { scale: 1, antialias: \'smaa\' };'],
    ['@/components/visualizer/machi/machiTuning', 'export const normalizeMachiTuning = tuning => tuning;'],
    ['~/model/settings', [
        'export const BACKGROUND_TUNING_DEFAULTS = {};',
        'export const DEFAULT_COMMON_BACKGROUND = {};',
        'export const STYLE_TUNING_DEFAULTS = {};',
        'export const normalizeRandomModes = modes => modes;',
    ].join('\n')],
    ['~/model/transparencyCompat', [
        'export const suppressesClosingPoster = () => false;',
        'export const transparentStyleTuning = () => null;',
    ].join('\n')],
]);

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (context.parentURL === configUrl && STUBS.has(specifier)) {
            return { url: `spw-stub:${encodeURIComponent(specifier)}`, shortCircuit: true };
        }
        try {
            return nextResolve(specifier, context);
        } catch (error) {
            // Node 直接执行 TS 源码时不会为无后缀相对路径补 `.ts`；config.ts 与邻近模块都写无后缀。
            const relative = specifier.startsWith('./') || specifier.startsWith('../');
            if (relative && context.parentURL?.startsWith('file:')) {
                const base = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
                for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
                    if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
                }
            }
            throw error;
        }
    },
    load(url, context, nextLoad) {
        if (url.startsWith('spw-stub:')) {
            const specifier = decodeURIComponent(url.slice('spw-stub:'.length));
            return { format: 'module', source: STUBS.get(specifier), shortCircuit: true };
        }
        return nextLoad(url, context);
    },
});

const { buildLine, buildLyricData } = await import(configUrl);
const { attachInterludes, isInterludeLine, INTERLUDE_FULL_TEXT } = await import(interludesUrl);

/* ------------------------------------------------------------------ assertions ----- */

let checks = 0;
const test = (name, run) => {
    run();
    checks += 1;
    console.log(`  PASS  ${name}`);
};

const close = (actual, expected, message) => {
    assert.equal(typeof actual, 'number', `${message}：应为数字`);
    assert.ok(Math.abs(actual - expected) < 1e-9, `${message}：期望 ${expected}，实际 ${actual}`);
};

/** 断言一行是上游 `createInterlude(start, end)` 形状的倒计时行：`......`、6 个 `.`、等分、无译文/罗马音/id。 */
const assertInterlude = (line, start, end, label) => {
    assert.ok(line, `${label}：行应存在`);
    assert.equal(line.fullText, '......', `${label}：fullText 必须是 ......`);
    assert.equal(isInterludeLine(line), true, `${label}：应被 isInterludeLine 识别`);
    assert.deepEqual(
        Object.keys(line).sort(),
        ['endTime', 'fullText', 'startTime', 'words'],
        `${label}：倒计时行只应含 startTime / endTime / fullText / words（不带翻译、罗马音、id）`,
    );
    close(line.startTime, start, `${label}：startTime`);
    close(line.endTime, end, `${label}：endTime`);
    assert.equal(line.words.length, 6, `${label}：应有 6 个点`);
    const duration = end - start;
    const wordDuration = duration / 6;
    for (let index = 0; index < 6; index += 1) {
        const word = line.words[index];
        assert.equal(word.text, '.', `${label}：第 ${index + 1} 个 word 应是 "."`);
        assert.deepEqual(Object.keys(word).sort(), ['endTime', 'startTime', 'text'], `${label}：word 形状应只有 text / startTime / endTime`);
        close(word.startTime, start + index * wordDuration, `${label}：第 ${index + 1} 个 word 的 startTime`);
        close(word.endTime, start + (index + 1) * wordDuration, `${label}：第 ${index + 1} 个 word 的 endTime`);
        close(word.endTime - word.startTime, duration / 6, `${label}：第 ${index + 1} 个点应占 1/6 时长`);
    }
    close(line.words[0].startTime, start, `${label}：首个点应从行首开始`);
    close(line.words[5].endTime, end, `${label}：最后一个点应到行尾结束`);
    for (let index = 1; index < 6; index += 1) {
        close(line.words[index].startTime, line.words[index - 1].endTime, `${label}：第 ${index} 与第 ${index + 1} 个点应首尾相接`);
    }
};

/** 构造一条 SPW 协议歌词行（毫秒 + 可选译文 / 罗马音 / id / words）。 */
const raw = (startMs, endMs, main, extra = {}) => ({ startMs, endMs, main, ...extra });
const song = (lyrics, extra = {}) => ({ id: 'check-track', title: '回归曲目', artist: '回归歌手', lyrics, ...extra });

console.log('预备倒计时点（......）回归');

test('空歌词 / 无歌词仍返回 null，attachInterludes([]) 返回 []', () => {
    assert.equal(buildLyricData(null), null);
    assert.equal(buildLyricData({ id: 'empty', title: '空' }), null);
    assert.equal(buildLyricData({ id: 'empty', title: '空', lyrics: null }), null);
    assert.equal(buildLyricData(song([])), null);
    assert.deepEqual(attachInterludes([]), []);
});

test('常量与判定与上游一致：...... 才是倒计时行', () => {
    assert.equal(INTERLUDE_FULL_TEXT, '......');
    assert.equal(isInterludeLine({ fullText: '......' }), true);
    assert.equal(isInterludeLine({ fullText: '……' }), false);
    assert.equal(isInterludeLine({ fullText: '...... ' }), false);
    assert.equal(isInterludeLine({ fullText: '歌词' }), false);
});

test('长前奏（首行 >3s）：插 0.5s .. 首行 start-0.5s 的 6 个点，真实行（译文/罗马音/id/逐字）原样保留', () => {
    const input = song([
        raw(8000, 10000, '第一句', { sub: '第一句译文', romanization: 'dai ichi ku', id: 'line-a' }),
    ]);
    const before = structuredClone(input);
    const lyrics = buildLyricData(input);
    assert.ok(lyrics, '应得到 LyricData');
    assert.equal(lyrics.isWordByWord, true);
    assert.equal(lyrics.title, '回归曲目');
    assert.equal(lyrics.artist, '回归歌手');
    assert.equal(lyrics.lines.length, 2, '应只有前奏倒计时 + 真实行');
    assertInterlude(lyrics.lines[0], 0.5, 7.5, '长前奏倒计时行');
    const real = input.lyrics[0];
    assert.deepEqual(lyrics.lines[1], buildLine(real), '真实行应与 buildLine 的输出逐字段一致');
    assert.equal(lyrics.lines[1].fullText, '第一句');
    assert.equal(lyrics.lines[1].translation, '第一句译文');
    assert.equal(lyrics.lines[1].romanization, 'dai ichi ku');
    assert.equal(lyrics.lines[1].id, 'line-a');
    assert.deepEqual(
        lyrics.lines[1].words.map(word => word.text),
        ['第', '一', '句'],
        '无 words 时仍由 buildLine 按字符拆字，不能因为插入倒计时行而改变',
    );
    close(lyrics.lines[1].words[0].startTime, 8, '真实行首字起点');
    close(lyrics.lines[1].words[2].endTime, 10, '真实行末字终点');
    assert.deepEqual(input, before, '输入 track 不应被修改');
});

test('前奏边界：首行恰好 3.0s 不插，3.001s 插 [0.5, 2.501]', () => {
    const atThree = buildLyricData(song([raw(3000, 4000, '三秒整')]));
    assert.equal(atThree.lines.length, 1, '恰好 3s 不算 >3s');
    assert.equal(atThree.lines[0].fullText, '三秒整');
    assert.deepEqual(atThree.lines[0], buildLine(raw(3000, 4000, '三秒整')));

    const overThree = buildLyricData(song([raw(3001, 4000, '刚过三秒')]));
    assert.equal(overThree.lines.length, 2);
    assertInterlude(overThree.lines[0], 0.5, 2.501, '首行 3.001s 的倒计时行');
    assert.equal(overThree.lines[1].fullText, '刚过三秒');
});

test('相邻行空隙恰好 3.0s 或 <3s：不插倒计时，两行仍相邻且各自与 buildLine 一致', () => {
    for (const nextStartMs of [6000, 5999]) {
        const lines = [
            raw(1000, 3000, '甲', { sub: '甲译', id: 'a' }),
            raw(nextStartMs, 7000, '乙', { sub: '乙译', id: 'b' }),
        ];
        const lyrics = buildLyricData(song(lines));
        assert.equal(lyrics.lines.length, 2, `gap=${(nextStartMs - 3000) / 1000}s 时不应插行`);
        assert.deepEqual(lyrics.lines.map(line => line.fullText), ['甲', '乙']);
        assert.deepEqual(lyrics.lines[0], buildLine(lines[0]));
        assert.deepEqual(lyrics.lines[1], buildLine(lines[1]));
        assert.equal(lyrics.lines[0].translation, '甲译');
        assert.equal(lyrics.lines[1].id, 'b');
    }
});

test('相邻行空隙 >3s：插 current.end+0.05 .. next.start-0.05 的 6 个点；保留上一行原有 words/译文/罗马音/id', () => {
    const first = raw(1000, 3000, 'A', {
        sub: '译文A',
        romanization: 'romaji-a',
        id: 'line-a',
        words: [{ text: 'A', startMs: 1200, endMs: 2800 }],
    });
    const second = raw(8000, 9000, 'B', { sub: '译文B', id: 'line-b' });
    const input = song([first, second]);
    const before = structuredClone(input);
    const lyrics = buildLyricData(input);
    assert.equal(lyrics.lines.length, 3);
    assert.deepEqual(lyrics.lines.map(line => line.fullText), ['A', '......', 'B']);
    assertInterlude(lyrics.lines[1], 3.05, 7.95, '中段倒计时行');
    assert.deepEqual(lyrics.lines[0], buildLine(first), '真实行 A 应与 buildLine 输出一致');
    assert.deepEqual(lyrics.lines[0].words, [{ text: 'A', startTime: 1.2, endTime: 2.8 }], '显式逐字时间不变');
    assert.equal(lyrics.lines[0].translation, '译文A');
    assert.equal(lyrics.lines[0].romanization, 'romaji-a');
    assert.equal(lyrics.lines[0].id, 'line-a');
    assert.deepEqual(lyrics.lines[2], buildLine(second), '真实行 B 应与 buildLine 输出一致');
    assert.equal(lyrics.lines[2].translation, '译文B');
    assert.equal(lyrics.lines[2].id, 'line-b');
    assert.deepEqual(input, before, '输入 track 不应被修改');
});

test('多段空隙混合：短空隙（<3s）不插，长空隙（>3s）各插一行，前奏与中段可同时出现', () => {
    const input = song([
        raw(1000, 2000, '一'),
        raw(2500, 3000, '二'),
        raw(10000, 11000, '三'),
        raw(11500, 12000, '四'),
        raw(18000, 19000, '五'),
    ]);
    const lyrics = buildLyricData(input);
    assert.deepEqual(lyrics.lines.map(line => line.fullText), ['一', '二', '......', '三', '四', '......', '五']);
    assertInterlude(lyrics.lines[2], 3.05, 9.95, '第一段空隙倒计时行');
    assertInterlude(lyrics.lines[5], 12.05, 17.95, '第二段空隙倒计时行');
    assert.deepEqual(lyrics.lines[0], buildLine(input.lyrics[0]));
    assert.deepEqual(lyrics.lines[1], buildLine(input.lyrics[1]));
    assert.deepEqual(lyrics.lines[3], buildLine(input.lyrics[2]));
    assert.deepEqual(lyrics.lines[4], buildLine(input.lyrics[3]));
    assert.deepEqual(lyrics.lines[6], buildLine(input.lyrics[4]));

    const withIntro = buildLyricData(song([
        raw(8000, 9000, '首'),
        raw(9500, 10000, '次'),
        raw(20000, 21000, '末'),
    ]));
    assert.deepEqual(withIntro.lines.map(line => line.fullText), ['......', '首', '次', '......', '末']);
    assertInterlude(withIntro.lines[0], 0.5, 7.5, '前奏 + 中段：前奏倒计时行');
    assertInterlude(withIntro.lines[3], 10.05, 19.95, '前奏 + 中段：中段倒计时行');
});

test('翻译 / 罗马音 / id / 显式 words 完整保留，倒计时行没有这些字段', () => {
    const rich = raw(12000, 15000, 'Hello world', {
        sub: '你好，世界',
        romanization: 'he-lou wo-er-de',
        id: 'rich-1',
        words: [
            { text: 'Hello', startMs: 12000, endMs: 13500 },
            { text: 'world', startMs: 13600, endMs: 14900 },
        ],
    });
    const lyrics = buildLyricData(song([rich]));
    assert.equal(lyrics.lines.length, 2);
    assertInterlude(lyrics.lines[0], 0.5, 11.5, '带富信息真实行的前奏倒计时');
    assert.deepEqual(lyrics.lines[1], buildLine(rich));
    assert.deepEqual(lyrics.lines[1].words, [
        { text: 'Hello', startTime: 12, endTime: 13.5 },
        { text: 'world', startTime: 13.6, endTime: 14.9 },
    ]);
    assert.equal(lyrics.lines[1].fullText, 'Hello world');
    assert.equal(lyrics.lines[1].translation, '你好，世界');
    assert.equal(lyrics.lines[1].romanization, 'he-lou wo-er-de');
    assert.equal(lyrics.lines[1].id, 'rich-1');
    assert.equal('translation' in lyrics.lines[0], false);
    assert.equal('romanization' in lyrics.lines[0], false);
    assert.equal('id' in lyrics.lines[0], false);
});

test('不改输入、不写回 track：重复调用 buildLyricData 结果相同且倒计时行不叠加', () => {
    const input = song([
        raw(8000, 9000, '甲', { sub: '甲译', id: 'a', words: [{ text: '甲', startMs: 8000, endMs: 9000 }] }),
        raw(14000, 15000, '乙', { sub: '乙译', romanization: 'yi', id: 'b' }),
    ]);
    const before = structuredClone(input);
    const first = buildLyricData(input);
    const second = buildLyricData(input);
    assert.deepEqual(input, before, '输入 track（含 lyrics / words）不应被修改');
    assert.equal(input.lyrics.length, 2, '原数组长度不变，没有被 push 倒计时行');
    assert.deepEqual(second, first, '重复发布应得到相同结果');
    assert.deepEqual(first.lines.map(line => line.fullText), ['......', '甲', '......', '乙']);
    assertInterlude(first.lines[0], 0.5, 7.5, '前奏倒计时行');
    assertInterlude(first.lines[2], 9.05, 13.95, '中段倒计时行');
    assert.notEqual(first.lines, input.lyrics, '发布的是新数组');
    assert.notEqual(first.lines[1], input.lyrics[0], '真实行是新对象');
    assert.notEqual(first.lines[1].words[0], input.lyrics[0].words[0], '真实行 words 是新对象');
    assert.deepEqual(first.lines[1].translation, '甲译');
    assert.deepEqual(first.lines[3].translation, '乙译');

    // 直接调用 helper 同样不修改传入的 Line[]，且原样保留真实行对象。
    const mapped = input.lyrics.map(buildLine);
    const mappedBefore = structuredClone(mapped);
    const out = attachInterludes(mapped);
    assert.equal(mapped.length, 2, 'helper 不应修改传入数组');
    assert.deepEqual(mapped, mappedBefore, 'helper 不应修改传入行');
    assert.equal(out.length, 4);
    assert.notEqual(out, mapped);
    assert.equal(out[1], mapped[0], '真实行对象原样传递（上游语义）');
    assert.equal(out[3], mapped[1]);
});

test('重复应用幂等（规则自然结果），输入里本来就带 ...... 行时仍按上游规则补足其余空隙', () => {
    const mapped = [
        buildLine(raw(8000, 9000, '甲')),
        buildLine(raw(14000, 15000, '乙')),
    ];
    const once = attachInterludes(mapped);
    const twice = attachInterludes(once);
    assert.deepEqual(twice, once, 'attachInterludes(attachInterludes(x)) 应等于 attachInterludes(x)');
    assert.equal(twice.length, 4);
    assertInterlude(twice[0], 0.5, 7.5, '第一次插入的前奏行');
    assertInterlude(twice[2], 9.05, 13.95, '第一次插入的中段行');

    // 输入本来就有 `......` 行（例如 SPW 把 `......` 当真实歌词行送来）：上游不会因此跳过其它空隙，
    // 它只按相邻两行的 startTime / endTime 判断是否插行。这里与上游保持同一行为。
    const hostInterlude = raw(1000, 2000, '......');
    const real = raw(10000, 11000, '真实行', { sub: '译文', id: 'real' });
    const lyrics = buildLyricData(song([hostInterlude, real]));
    assert.deepEqual(lyrics.lines.map(line => line.fullText), ['......', '......', '真实行'], '按上游规则：原有 ...... 行保留，2s..10s 的空隙仍补一行倒计时');
    assert.equal(lyrics.lines.length, 3);
    assert.deepEqual(lyrics.lines[0], buildLine(hostInterlude), '宿主送来的倒计时行按 buildLine 原样保留');
    assertInterlude(lyrics.lines[1], 2.05, 9.95, '原有倒计时行之后的空隙倒计时');
    assert.deepEqual(lyrics.lines[2], buildLine(real), '真实行保持不变');
    assert.equal(lyrics.lines[2].translation, '译文');
    assert.deepEqual(lyrics.lines[0].words.map(word => word.text), ['.', '.', '.', '.', '.', '.'], '原有倒计时行仍是 6 个点');
});

console.log(`\nPASS 预备倒计时点回归：${checks} 组断言全部通过`);
