/* 预备倒计时点（上游 `attachInterludes` 的本地镜像）。
 *
 * 为什么不在 publisher 里直接 import 上游 `@/utils/lyrics/parserCore`：
 *  - `vite.config.ts` 的 STUB_RULES 把上游源码 importer 的 `lyrics/parserCore` 映射到
 *    `src/stubs/lyricsParserCore.ts`（那里的 `attachInterludes` 是原样返回的占位实现），但那条规则
 *    只对 Folia 源码作为 importer 生效。publisher 直接写 `@/utils/lyrics/parserCore` 会绕过 stub 拉到
 *    真实 parserCore，连带 TTML 解析器、xmldom 以及 LRC/YRC/QRC/KRC/... 全部解析逻辑一起进设置窗
 *    bundle；干净检出里 settings-ui 也没有 `@applemusic-like-lyrics/ttml` / `@xmldom/xmldom` 两项依赖。
 *  - 这里只镜像上游 `parserCore.ts` 的 `attachInterludes`（v0.8.6，纯计时逻辑，零运行时依赖）。
 *    上游调整阈值、时间偏移或点数时，同步修改本文件并更新 `scripts/check-interlude-countdown.mjs`。
 *
 * 语义与上游逐字一致，包括输入里本来就带 `......` 行时仍按同一规则补足空隙。重复调用不会叠加：
 * 插入的倒计时行本身把空隙填满（首行起点变成 0.5s、行间只剩 0.05s 边距），再次应用不再满足
 * `>3s` 条件 —— 所以幂等是规则的自然结果，不需要也不应该另加「发现 ...... 就跳过」的捷径。
 */
import type { Line, Word } from '@/types';

export const INTERLUDE_FULL_TEXT = '......';

export const isInterludeLine = (line: Pick<Line, 'fullText'>): boolean => line.fullText === INTERLUDE_FULL_TEXT;

/** 与上游 `attachInterludes` 逐字一致的插入规则（对新数组操作，不修改入参）。 */
export const attachInterludes = (lines: Line[]): Line[] => {
    const finalLines: Line[] = [];

    const createInterlude = (start: number, end: number): Line => {
        const duration = end - start;
        const words: Word[] = [];
        const wordDuration = duration / 6;

        for (let index = 0; index < 6; index += 1) {
            words.push({
                text: '.',
                startTime: start + (index * wordDuration),
                endTime: start + ((index + 1) * wordDuration)
            });
        }

        return {
            startTime: start,
            endTime: end,
            fullText: INTERLUDE_FULL_TEXT,
            words
        };
    };

    // 长前奏：首行开始得比 3s 晚，就在 0.5s 到首行前 0.5s 之间铺一行倒计时。
    if (lines.length > 0 && lines[0].startTime > 3) {
        finalLines.push(createInterlude(0.5, lines[0].startTime - 0.5));
    }

    // 相邻两行空隙超过 3s：在上一行结束后 0.05s 到下一行开始前 0.05s 之间铺一行倒计时。
    // 恰好 3s 不插（严格大于）；真实行原样保留在结果里，不复制也不改写。
    for (let index = 0; index < lines.length; index += 1) {
        const current = lines[index];
        finalLines.push(current);

        const next = lines[index + 1];
        if (next) {
            const gap = next.startTime - current.endTime;
            if (gap > 3) {
                finalLines.push(createInterlude(current.endTime + 0.05, next.startTime - 0.05));
            }
        }
    }

    return finalLines;
};
