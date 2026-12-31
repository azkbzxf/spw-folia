/* 模组版本号与 Folia 版本区间的纯函数（无任何运行时 import）。
 *
 * 两个消费者：`modCatalog.ts` 的兼容性提示（`isFoliaCompatible`）与 `modUpdates.ts` 的自动更新判定。
 * 「版本号怎么比」「区间怎么判」只能各有一份实现 —— 否则提示说一套、更新判定说另一套。
 * 独立成文件还有一个工程上的理由：Node 24 可以原样执行无依赖的 `.ts`，门禁
 * （`poc/settings-ui/scripts/check-mod-update.mjs`）不用打包就能驱动这些规则。
 *
 * `compareModVersions` 与上游 Folia `src/mods/market/marketModel.ts` 的 `compareModVersions` 同语义：
 *   - 只看开头的 `x.y.z` 三段十进制数字（`0.8.2-beta1` 按 `[0,8,2]`）；
 *   - 任一边认不出时，认得出的排在上面（认不出的小于任何能解析的）；
 *   - 两边都认不出或三段相等 → 0。
 * 「有没有更新」不直接拿这个比较结果说事：`modUpdates.ts` 另外要求两边都能解析（见那里的注释）。
 */

const VERSION_PARTS = /^(\d+)\.(\d+)\.(\d+)/;

/** 解析后的版本三元组 `[major, minor, patch]`。 */
export type ModVersion = [number, number, number];

/** `x.y.z` 前缀 → `[x, y, z]`；缺失、类型不对或格式认不出返回 null。 */
export const parseModVersion = (text: string | null | undefined): ModVersion | null => {
    if (typeof text !== 'string') return null;
    const match = VERSION_PARTS.exec(text);
    if (!match) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
};

/** 是否能按 `x.y.z` 前缀解析（缺字段/乱格式一律 false）。 */
export const isParseableModVersion = (text: string | null | undefined): boolean => parseModVersion(text) !== null;

/**
 * 与上游 `compareModVersions` 同语义：>0 表示 left 更新，0 相等或都认不出，<0 更旧或认不出。
 * 注意「认不出的排在最底」只适合排序与上游的兼容逻辑；自动更新判定要求两边都可解析。
 */
export const compareModVersions = (left: string | null | undefined, right: string | null | undefined): number => {
    const a = VERSION_PARTS.exec(left ?? '');
    const b = VERSION_PARTS.exec(right ?? '');
    if (!a || !b) return (a ? 1 : 0) - (b ? 1 : 0);
    for (let index = 1; index <= 3; index += 1) {
        const diff = Number(a[index]) - Number(b[index]);
        if (diff !== 0) return diff;
    }
    return 0;
};

const compareVersionTuples = (a: readonly number[], b: readonly number[]): number =>
    (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);

/**
 * `>=0.8.0 <1.0.0` 这种 catalog 区间是否接受 [version]。
 *
 * 只实现 catalog 里实际出现的两种约束：`>=`/`>` 与 `<`/`<=`。**不认识的写法一律放行** —— 这是
 * 刻意的：它只用来给「可能没跟上」的模组加一句提示、以及决定要不要自动更新，一个没见过的运算符
 * 不应该被当成「明确拒绝」。
 */
export const satisfiesFoliaRange = (range: string | null, version: ModVersion | null): boolean => {
    if (range === null || range.trim() === '' || version === null) return true;
    const bounds = range.matchAll(/(>=|<=|>|<)\s*(\d+\.\d+\.\d+)/g);
    for (const [, op, raw] of bounds) {
        const target = parseModVersion(raw);
        if (!target) continue;
        const diff = compareVersionTuples(version, target);
        const ok = op === '>=' ? diff >= 0
            : op === '>' ? diff > 0
                : op === '<=' ? diff <= 0
                    : diff < 0;
        if (!ok) return false;
    }
    return true;
};

/**
 * `folia` 区间与 [embedded] 的兼容三态：`true` 对得上、`false` 明确对不上、`null` 不知道。
 *
 * 返回 `null` 的两种情形：catalog 没给区间，或者 [embedded] 缺失/不可解析。调用方**必须**把 null
 * 当成「不知道」，不要当成「不兼容」（兼容性提示因此不加警告；自动更新因此不静默替换，见 modUpdates.ts）。
 */
export const isFoliaRangeCompatible = (range: string | null, embedded: string | null): boolean | null => {
    if (range === null || range.trim() === '') return null;
    const version = parseModVersion(embedded);
    if (version === null) return null;
    return satisfiesFoliaRange(range, version);
};
