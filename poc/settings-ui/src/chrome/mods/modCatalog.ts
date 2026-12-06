/* issue #23 · folium 市场 catalog 的解析（**纯函数**，门禁可以直接驱动）。
 *
 * ## 为什么是纯函数
 *
 * `scripts/**` 与探针只能 eval 字符串/跑 node，不能渲染 React。把「HTTP 响应 → 归一的条目数组」
 * 全部收在这里，门禁就能在**没有 WebView2、没有网络**的条件下断言：坏 JSON 不炸、缺 sha256 的条目
 * 不带安装按钮、相对路径被拼成绝对地址。市场页只负责渲染与动作。
 *
 * ## 实测事实（`.scratch/issue23/repo-report.md` §7.1-7.2，2026-11-15 本机 node fetch）
 *
 * - `GET https://folium-compound.cielaniska.top/catalog.json` → 200，**`access-control-allow-origin: *`**，
 *   59 条 mods。**页面可以直接 fetch 这个文件**。
 * - `download.url` / `preview.url` 都是**站内相对路径**（例：`/downloads/xxx.zip`），必须用 catalog
 *   的 URL 作 base 拼绝对地址。
 * - `/downloads/*.zip` 与 `/previews/*.jpg` **没有** `access-control-allow-origin`
 *   ⇒ **页面绝不能 fetch 模组 zip**（CORS 会拦 `arrayBuffer()`）；下载只能由插件做。
 *   `<img src>` 不受这条限制（图片能显示，只是不能读像素），所以 preview 图直接给绝对 URL 即可。
 *
 * ## 该信任什么、不该信任什么
 *
 * catalog 是**外部数据**：它可能缺字段、类型不对、`mods` 不是数组、甚至整个响应是 HTML（CDN 错误页）。
 * 这里逐条判、认不出就丢掉那一条并计数，绝不让一条坏数据打断整页渲染 —— 但也**绝不猜**：缺失的字段
 * 就是 `null`，缺 `download.sha256` 的条目 `canInstall` 为 false（我们要求校验，宁可不给按钮）。
 */

/**
 * 市场基址 —— **全仓唯一的拼写处**。
 *
 * 只在这里出现是为了两件事：
 *  1. `stage-web.mjs` 的审计（「市场地址只有一个源」）能从产物里反查这个 host；
 *  2. 将来换域名/加镜像只改一行。
 * 页面里任何其它地方都**不要**再写这个 host（用 `MOD_CATALOG_URL`）。
 */
export const MOD_MARKET_BASE = 'https://folium-compound.cielaniska.top';

/** catalog 的绝对地址（由 `MOD_MARKET_BASE` 派生，不要再写字面量）。 */
export const MOD_CATALOG_URL = `${MOD_MARKET_BASE}/catalog.json`;

/**
 * 市场网站的根地址。
 *
 * 实测（2026-11-15，`GET /` → 200）：站点是**一页**，`catalog.json` 就在根下，没有 `/mods`、`/store`
 * 之类的子路由，每个模组是同一页里的一个锚点 `#mod-<id>`（首页 HTML 里 `id="mod-visualizer52hz"`、
 * `<a class="preview" href="#mod-visualizer52hz">` 都能读到）。所以「模组官网」就是 `根 + #mod-<id>`，
 * 而 `catalog.json` 里**没有** `homepage`/`website` 字段（59 条条目的字段集合逐个核对过）。
 *
 * 和 `MOD_CATALOG_URL` 一样由 `MOD_MARKET_BASE` 派生：市场域名**全仓只能在这一处出现**
 * （`verify-mod-market.mjs` 的静态检查按这个前提工作）。
 */
export const MOD_MARKET_URL = `${MOD_MARKET_BASE}/`;

/** 给按钮标签用的裸主机名（`folium-compound.cielaniska.top`），派生而不是另写一份。 */
export const MOD_MARKET_HOST = MOD_MARKET_BASE.replace(/^https?:\/\//i, '');

/** 一个模组在市场网站上的锚点地址：`https://…/#mod-<id>`。 */
export const modMarketEntryUrl = (id: string): string => `${MOD_MARKET_URL}#mod-${id}`;

/** catalog 的 `format` 标记：不是这个值就当整份响应无效。 */
export const MOD_CATALOG_FORMAT = 'folium-market-catalog';

/** 三个分组，顺序即页面上的分组顺序（官方优先）。 */
export const MOD_ORIGINS = ['official', 'community', 'beta'] as const;
export type ModOrigin = (typeof MOD_ORIGINS)[number];

export const isModOrigin = (value: unknown): value is ModOrigin =>
    typeof value === 'string' && (MOD_ORIGINS as readonly string[]).includes(value);

/** 一条归一的 catalog 条目。**所有**可缺字段都是 `null`，不用 `undefined`（渲染层只要判 null）。 */
export interface ModCatalogEntry {
    id: string;
    name: string;
    version: string;
    author: string;
    description: string;
    origin: ModOrigin;
    permissions: string[];
    /** 需求的 Folia 版本范围（catalog 的 `folia`，形如 `>=0.7.22`）；null = 没有要求。 */
    foliaRange: string | null;
    /** 绝对下载地址（站内相对路径已按 catalog URL 展开）；null = catalog 没给。 */
    downloadUrl: string | null;
    /** 期望的 SHA-256（十六进制小写）；null = 没给 ⇒ **不显示安装按钮**（我们要求校验）。 */
    downloadSha256: string | null;
    /** 下载文件名（插件的临时文件名用它）。 */
    downloadFileName: string | null;
    /** 包大小（字节）；null = 没给。 */
    downloadSize: number | null;
    /** 绝对 preview 图地址（`<img src>` 直接能用；图片不受 CORS 限制）。 */
    previewUrl: string | null;
    /** 能不能显示「安装」：只有**校验信息齐全**（url + sha256 + fileName）才可以。 */
    canInstall: boolean;
    /**
     * catalog 给这条模组打的分类 id（`visualizer` / `lyrics` / `playback` / …）；认不出是 null。
     *
     * **实测（2026-12-05，catalog `version: 3`，100 条）**：每条都有 `category`，顶层还带一份
     * `categories`（id + `label.zh-CN`/`label.en`）。市场工商城的分类是上游维护者写好的，比描述文本
     * 可靠得多 —— 上一版按描述猜「是不是歌词样式」实测会漏（`stardrift` 描述里没关键词）也会误收
     * （`transparent-mov-export` 只是导出工具）。本插件只显示 `visualizer` 一类，见
     * [SUPPORTED_MOD_CATEGORIES]。
     */
    category: string | null;
    /** 附加诊断，供卡片上的小字用（`channel` / `experimental` / `hasClient`）。 */
    channel: string | null;
    hasClient: boolean;
    experimental: string[];
    /**
     * 该模组在市场网站上的地址（`根 + #mod-<id>`）—— 卡片点击「打开官网」的目标。
     *
     * catalog 里**没有** homepage 字段（59 条实测），所以只能由 `id` 派生；它一定存在，且一定是
     * 同一个站点内的锚点，不需要 CORS 也不需要联网校验。
     */
    marketUrl: string;
    /**
     * catalog 的 `source`（社区/Beta 条目才有的 GitHub 仓库地址，官方条目没有）。
     *
     * 「打开官网」优先用它：那是作者自己的仓库，比市场锚点更接近「模组的网站」。它不是 http(s)
     * 就当作没给 —— 一个 `javascript:` 或相对路径绝不能进浏览器启动器。
     */
    sourceUrl: string | null;
    /** 作者给的反馈/issue 地址（catalog 的 `bugs`）；null = 没给。同 [sourceUrl] 的 scheme 纪律。 */
    bugsUrl: string | null;
    /**
     * 上架日期（catalog 的 `addedAt`，实测形如 `2026-09-24`，104/104 条都有）。
     *
     * 只用来**排序**，不进任何判定。存成原样字符串而不是 `Date`：`YYYY-MM-DD` 的字典序就是时间序，
     * 直接 `localeCompare` 即可，还免了时区把日期推前一天的坑。认不出形状（不是 `YYYY-MM-DD`
     * 前缀）就是 null —— 市场站上的排序也把缺日期的排在最后，这里照做。
     */
    addedAt: string | null;
    /** 最近更新日期（catalog 的 `updatedAt`）。语义同 [addedAt]。 */
    updatedAt: string | null;
}

export interface ModCatalog {
    /** catalog 自己声明的版本（不是协议版本）；认不出是 0。 */
    version: number;
    /** 仓库/提交（诊断用）；认不出是 null。 */
    repository: string | null;
    commit: string | null;
    entries: ModCatalogEntry[];
    /** 解析时被丢弃的条目数（缺 id/name，或不是对象），供「部分失败」提示用。 */
    dropped: number;
    /**
     * 顶层 `categories`：上游给每个分类写好的中英文标签。
     *
     * 商城的侧栏按它分组、详情页拿它显示「歌词动画」那一行。**用它而不是本地硬编码标签**：
     * 上游加/改分类时这里自动跟上，也不会出现同一个分类在中英两种界面里叫两个名字。
     * 空数组表示 catalog 没给（老版本），此时调用方回落到 id 本身。
     */
    categories: ModCatalogCategory[];
}

/** catalog 的一个分类：`{ id, label: { 'zh-CN', en } }`。 */
export interface ModCatalogCategory {
    id: string;
    label: { zh: string; en: string };
}

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const strOrNull = (value: unknown): string | null => {
    const text = str(value);
    return text === '' ? null : text;
};
const numOrNull = (value: unknown): number | null => {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
};

/** SHA-256 只看形状：64 个十六进制字符。形状不对就当没给（它唯一用途是被插件拿去比对）。 */
const normalizedSha256 = (value: unknown): string | null => {
    const text = str(value).toLowerCase();
    return /^[0-9a-f]{64}$/.test(text) ? text : null;
};

/**
 * catalog 的日期字段（`addedAt` / `updatedAt`）→ `YYYY-MM-DD` 或 null。
 *
 * 只接受 `YYYY-MM-DD` 前缀（实测就是裸日期，没有时间与时区）。**不做 `new Date()` 解析**：
 * `new Date('2026-09-24')` 按 UTC 午夜解释，在东八区显示成 09-24 没问题，但在 UTC-5 就变成
 * 09-23 —— 排序会因此错位。字符串字典序没有这个问题，且正好是时间序。
 */
const isoDateOrNull = (value: unknown): string | null => {
    const text = str(value);
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(text);
    return match ? match[1] : null;
};

/** 日期降序比较：有日期的在前（新的在前），缺日期的沉底；两者都缺时保持原序（稳定排序）。 */
const byDateDesc = (a: string | null, b: string | null): number => {
    if (a === b) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    return b.localeCompare(a);
};

/**
 * 市场侧栏的排序方式 —— 与 folium 市场官网（<https://folium-compound.cielaniska.top/>）的
 * 「排序」下拉逐项一致：**推荐 / 最近更新 / 名称**。
 *
 * 为什么是这三项而不是自创：用户在官网已经见过这套选项，插件里换一套名字会让他以为
 * 「这里的数据和官网不是一回事」。数据也确实是同一份 `catalog.json`。
 */
export const MOD_SORT_ORDERS = ['recommended', 'updated', 'name'] as const;
export type ModSortOrder = (typeof MOD_SORT_ORDERS)[number];

export const isModSortOrder = (value: unknown): value is ModSortOrder =>
    typeof value === 'string' && (MOD_SORT_ORDERS as readonly string[]).includes(value);

/**
 * 按 [order] 排序一份条目数组（返回新数组，不改入参）。
 *
 * - `recommended`：**保持 catalog 原序**。那就是官网的「推荐」—— 维护者在 catalog 里排好的顺序，
 *   我们没有任何比它更权威的推荐信号（没有下载量、没有评分），自己再排一次只会与官网不一致。
 * - `updated`：`updatedAt` 降序。
 * - `name`：名称按当前语言的排序规则升序（中文按拼音、英文按字母），名称相同再用 id 兜底，
 *   保证结果稳定。
 */
export const sortCatalog = (
    entries: readonly ModCatalogEntry[],
    order: ModSortOrder,
    locale = 'zh',
): ModCatalogEntry[] => {
    const copy = [...entries];
    if (order === 'recommended') return copy;
    if (order === 'updated') {
        return copy.sort((a, b) => byDateDesc(a.updatedAt, b.updatedAt));
    }
    const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
    return copy.sort((a, b) => collator.compare(a.name, b.name) || collator.compare(a.id, b.id));
};

/**
 * 把 catalog 里的站内相对路径拼成绝对地址。
 *
 * - 已经是绝对 URL（`http://` / `https://` / `data:`）就原样返回（将来的 CDN 变体不用改这里）；
 * - 以 `/` 开头的站内绝对路径用 base 的 origin；
 * - 其它相对路径按 base 目录解析（`new URL(relative, base)`）；
 * - 拼不出来（空串、非法）返回 null —— **绝不编一个地址出来**。
 */
export const absoluteCatalogUrl = (raw: unknown, base: string = MOD_CATALOG_URL): string | null => {
    const text = str(raw);
    if (text === '') return null;
    if (/^(?:https?:|data:)/i.test(text)) {
        try {
            return new URL(text).toString();
        } catch {
            return null;
        }
    }
    try {
        return new URL(text, base).toString();
    } catch {
        return null;
    }
};

/** 一条原始条目 → `ModCatalogEntry`；没有 `id` 或 `name` 的条目无法展示/安装，返回 null。 */
const normalizeEntry = (raw: unknown, base: string): ModCatalogEntry | null => {
    if (!raw || typeof raw !== 'object') return null;
    const source = raw as Record<string, unknown>;
    const id = str(source.id);
    if (!id) return null;
    const name = str(source.name) || id;

    const permissions = Array.isArray(source.permissions)
        ? source.permissions.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
        : [];
    const experimental = Array.isArray(source.experimental)
        ? source.experimental.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
        : [];

    const download = (source.download && typeof source.download === 'object')
        ? source.download as Record<string, unknown>
        : {};
    const preview = (source.preview && typeof source.preview === 'object')
        ? source.preview as Record<string, unknown>
        : {};

    const downloadUrl = absoluteCatalogUrl(download.url, base);
    const downloadSha256 = normalizedSha256(download.sha256);
    const downloadFileName = strOrNull(download.fileName);

    return {
        id,
        name,
        version: str(source.version),
        author: str(source.author),
        description: str(source.description),
        // 认不得的 origin 归到 community：分组里总得有一条（官方/贝塔是「更好的」分组，不能乱塞）。
        origin: isModOrigin(source.origin) ? source.origin : 'community',
        permissions,
        foliaRange: strOrNull(source.folia),
        downloadUrl,
        downloadSha256,
        downloadFileName,
        downloadSize: numOrNull(download.size),
        previewUrl: absoluteCatalogUrl(preview.url, base),
        // 缺一不可：下载地址、校验值、文件名。缺 sha256 就不给安装按钮（我们要求校验）。
        canInstall: !!(downloadUrl && downloadSha256 && downloadFileName),
        category: strOrNull(source.category),
        channel: strOrNull(source.channel),
        hasClient: source.hasClient === true,
        experimental,
        marketUrl: modMarketEntryUrl(id),
        // `source` 只在社区/Beta 条目上出现，而且是绝对 https 仓库地址。只有 http(s) 才认：
        // 这个值会被交给宿主的浏览器启动器（`openUrl`），别的 scheme 一律当没给。
        /* `repository` 是 catalog v3 起的正式字段（`source` 是它的旧别名，两者目前同值）；
         * 实测 100 条里 93 条有，所以两个都读。`bugs` 是作者给的反馈地址，上游详情页把它放在
         * 「报告问题」那一行（`ModDetailPane` 的 `feedback.url`），这里一并带出来。 */
        sourceUrl: firstHttpUrl(source.repository, source.source) ?? null,
        bugsUrl: firstHttpUrl(source.bugs) ?? null,
        addedAt: isoDateOrNull(source.addedAt),
        updatedAt: isoDateOrNull(source.updatedAt),
    };
};

/**
 * 解析一份 catalog 响应体（已经 `JSON.parse` 过的值，或 JSON 文本都行）。
 *
 * 返回 `null` 表示**整份响应不可用**（不是 JSON、`format` 不对、`mods` 不是数组）—— 市场页据此显示
 * 「离线」，并退化成「只列已装模组」。单条坏数据只减少 `entries` 并让 `dropped` +1，不影响整份。
 */
export const parseModCatalog = (raw: unknown, base: string = MOD_CATALOG_URL): ModCatalog | null => {
    let value = raw;
    if (typeof value === 'string') {
        const text = value.trim();
        if (text === '') return null;
        try {
            value = JSON.parse(text);
        } catch {
            return null;
        }
    }
    if (!value || typeof value !== 'object') return null;
    const source = value as Record<string, unknown>;
    if (source.format !== MOD_CATALOG_FORMAT) return null;
    if (!Array.isArray(source.mods)) return null;

    const entries: ModCatalogEntry[] = [];
    let dropped = 0;
    const seen = new Set<string>();
    for (const item of source.mods) {
        const entry = normalizeEntry(item, base);
        if (!entry) {
            dropped += 1;
            continue;
        }
        // 同一个 id 出现两次：保留第一条（catalog 里不该有，但外部数据不能假设）。
        if (seen.has(entry.id)) {
            dropped += 1;
            continue;
        }
        seen.add(entry.id);
        entries.push(entry);
    }

    return {
        version: numOrNull(source.version) ?? 0,
        repository: strOrNull(source.repository),
        commit: strOrNull(source.commit),
        entries,
        dropped,
        categories: normalizeCategories(source.categories),
    };
};

/**
 * 取第一个「能安全交给浏览器启动器」的 http(s) 地址，没有就 null。
 *
 * 这条判断不是形式主义：这些值会被交给宿主的 `openExternalUrl`，一个 `javascript:` 或相对路径
 * 混进来就是一次任意代码执行/导航错页。认不出就当没给。
 */
const firstHttpUrl = (...values: unknown[]): string | null => {
    for (const value of values) {
        const text = str(value);
        if (/^https?:\/\//i.test(text)) return text;
    }
    return null;
};

/**
 * 顶层 `categories` → [{ id, label: { zh, en } }]，丢掉认不出的项。
 *
 * 上游的形状是 `label: { 'zh-CN': …, en: … }`（键里带连字符，所以只能按字面取，不能 `label.zhCN`）。
 * 缺 `id` 的分类无法分组，丢掉；缺标签的用 id 顶上，总比在界面上显示空白好。
 * 顺序**按上游给的顺序保留** —— 那是维护者排的，不是字母序。
 */
const normalizeCategories = (raw: unknown): ModCatalogCategory[] => {
    if (!Array.isArray(raw)) return [];
    const out: ModCatalogCategory[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const source = item as Record<string, unknown>;
        const id = str(source.id);
        if (id === '' || seen.has(id)) continue;
        const label = (source.label && typeof source.label === 'object')
            ? source.label as Record<string, unknown>
            : {};
        const zh = str(label['zh-CN']) || str(label.zh) || id;
        const en = str(label.en) || id;
        seen.add(id);
        out.push({ id, label: { zh, en } });
    }
    return out;
};

/** 按 origin 分组（顺序固定 official → community → beta，空组也返回，调用方自己判空）。 */
export const groupByOrigin = (entries: readonly ModCatalogEntry[]): Record<ModOrigin, ModCatalogEntry[]> => {
    const groups: Record<ModOrigin, ModCatalogEntry[]> = { official: [], community: [], beta: [] };
    for (const entry of entries) groups[entry.origin].push(entry);
    return groups;
};

/** 搜索：名称/作者/描述/id 的不区分大小写子串匹配；空查询返回原数组。 */
export const filterCatalog = (entries: readonly ModCatalogEntry[], query: string): ModCatalogEntry[] => {
    const needle = query.trim().toLocaleLowerCase();
    if (needle === '') return [...entries];
    return entries.filter(entry =>
        entry.name.toLocaleLowerCase().includes(needle)
        || entry.author.toLocaleLowerCase().includes(needle)
        || entry.id.toLocaleLowerCase().includes(needle)
        || entry.description.toLocaleLowerCase().includes(needle));
};

/* ------------------------------------------------------------------------------------------ */
/* 「只显示本插件支持的类目」—— 按上游 catalog 的分类过滤                                          */
/* ------------------------------------------------------------------------------------------ */

/**
 * 本插件支持、因而在商城里显示的 catalog 分类 id。
 *
 * **上游已经分好类了**：`catalog.json` 顶层有 `categories`（id + `label.zh-CN`/`label.en`），每条模组
 * 带 `category`。实测 2026-12-05（`version: 3`，100 条）分布是
 * `visualizer` 41、`lyrics` 12、`interface` 10、`playback` 7、`background` 7、`system` 7、
 * `sample` 4、`data` 4、`ai` 3、`other` 3、`audio` 2。
 *
 * 只取 `visualizer`（上游标签「歌词动画」/「Lyric visualizers」）：本插件目前适配的扩展点就是
 * `folium.registries.visualizers`，装好的模组会出现在「歌词样式」货架上。**别的类目一律不显示** ——
 * 用户的原话是「只显示支持的歌词样式，其他模组不显示」。
 *
 * 为什么不按 `permissions` 里的 `visualizer.mode` 或 `tags: ['visualizer']` 过滤：那两个信号是
 * 「用了什么能力」，不是「这是什么模组」。实测 `lyric-ai-director-plus`（ai）、`bili-mv-window`
 * 与 `video-background`（background）都带 `visualizer` 标签却不是歌词样式模组，按它们过滤会把
 * AI 导演和视频背景混进货架；而 `visualizer` 类 41 条里只有 1 条声明了 `visualizer.mode`
 * （其余走 `visualizers.register` 注册表，不声明权限）。分类 id 才是唯一对齐「用户想看到什么」的信号。
 */
export const SUPPORTED_MOD_CATEGORIES: readonly string[] = ['visualizer'];

/**
 * 这条 catalog 条目该不该出现在商城里。
 *
 * 分类缺失（`category` 为 null：老版 catalog 或上游漏字段）时**保留**，宁可多显示一条也不静默吞掉：
 * 吞掉的后果是用户找不到他要的模组却不知道原因，而多显示一条只是他自己点进去发现没用。
 * 已安装的模组不受此过滤影响（`ModMarketPanel` 的「已安装」区块独立渲染），所以装了的东西不会消失。
 */
export const isSupportedCategory = (entry: Pick<ModCatalogEntry, 'category'>): boolean =>
    entry.category === null || SUPPORTED_MOD_CATEGORIES.includes(entry.category);

/* ------------------------------------------------------------------------------------------ */
/* 版本兼容：catalog 的 `folia` 区间 vs 本插件内嵌的上游版本                                        */
/* ------------------------------------------------------------------------------------------ */

/**
 * 本插件内嵌的上游 Folia 版本。
 *
 * 两个来源，按顺序：
 *  1. `window.__SPW_FOLIA_MODS__.host.folia` —— Shim 的模组激活器发布的那份。**只有播放页有**；
 *  2. `/mod-host.json` 的 `folia` 字段 —— 同源静态文件，由 `stage-web.mjs` 从上游
 *     `package.json` 写进去。**市场小窗只走这条**：那个页面刻意不加载播放器、也不跑模组激活器
 *     （`__SPW_FOLIA_MARKET_ONLY__`），所以全局变量在那里永远是 undefined。
 *
 * 读不到就返回 null，调用方**必须**把 null 当成「不知道」，不要当成「不兼容」：在 `dev.html`
 * 里它本来就该是 null，那时候把所有模组灰掉是错的。
 *
 * 为什么必须做这件事（实测 2026-12-05，真 catalog）：`visualizer` 类 41 条里，28 条要求
 * `>=0.8.0`（22 个 `lizi-*` 系列 + `wave-light` / `room` / `wenflash` / `sweet-lyrics` /
 * `visualizer-kinetic` / `visualizer-prompt`），还有 5 条带 `<0.8.0` 上限。内嵌 0.7.29 时
 * **只有 7 条能装且能用**。只按 category 过滤会让用户装下一堆在这棵树上根本不生效的模组 ——
 * 而「装了没效果」正是这个商城最该避免的失败。
 *
 * ⚠️ 这个判断**只用来提示，不用来禁止**：结果不匹配的模组照样给安装按钮，界面上标「模组未跟进
 * 新版本」并说明可能部分可用。用户的原话是「允许安装过时的模组」—— 一个模组可能只是少了几项
 * 功能，能不能用该由用户自己试，不该由这里替他判死。
 */
const globalFoliaVersion = (): string | null => {
    if (typeof window === 'undefined') return null;
    const host = window as Window & { __SPW_FOLIA_MODS__?: { host?: { folia?: unknown } } };
    const value = host.__SPW_FOLIA_MODS__?.host?.folia;
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
};

/** 模块级缓存：`/mod-host.json` 一个页面生命周期只取一次（它跟着发布走，不会中途变）。 */
let embeddedVersionCache: string | null = null;

export const embeddedFoliaVersion = (): string | null => globalFoliaVersion() ?? embeddedVersionCache;

/**
 * 取一次 `/mod-host.json` 的 `folia`，填进 [embeddedFoliaVersion] 的缓存。
 *
 * 返回解析到的版本（可能 null）。**绝不抛** —— 拿不到版本只意味着「不做版本判断」，
 * 页面照样要能把商城画出来。市场小窗在挂载时调这个；播放页通常已经有全局变量，调了也无害。
 */
export const loadEmbeddedFoliaVersion = async (): Promise<string | null> => {
    const fromGlobal = globalFoliaVersion();
    if (fromGlobal !== null) {
        embeddedVersionCache = fromGlobal;
        return fromGlobal;
    }
    if (embeddedVersionCache !== null) return embeddedVersionCache;
    try {
        const response = await fetch('/mod-host.json', { cache: 'no-cache' });
        if (!response.ok) return null;
        const json: unknown = await response.json();
        if (!json || typeof json !== 'object') return null;
        const value = (json as Record<string, unknown>).folia;
        if (typeof value !== 'string' || value.trim() === '') return null;
        embeddedVersionCache = value.trim();
        return embeddedVersionCache;
    } catch {
        return null;
    }
};

/** 只给探针/单测用：清掉版本缓存。 */
export const resetEmbeddedFoliaVersion = (): void => {
    embeddedVersionCache = null;
};

/** 只认 `X.Y.Z` 前缀（`0.8.2`、`0.8.2-beta1` 都算 `[0,8,2]`）；认不出返回 null。 */
const parseSemver = (text: string | null | undefined): [number, number, number] | null => {
    if (typeof text !== 'string') return null;
    const match = /^\s*(\d+)\.(\d+)\.(\d+)/.exec(text);
    if (!match) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
};

const compareSemver = (a: readonly number[], b: readonly number[]): number =>
    (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);

/**
 * `>=0.8.0 <1.0.0` 这种 catalog 区间是否接受 [version]。
 *
 * 只实现 catalog 里实际出现的两种约束：`>=`/`>` 与 `<`/`<=`。**不认识的写法一律放行** —— 这是
 * 刻意的：这个函数只用来给「可能没跟上」的模组加一句提示，一个没见过的运算符不应该让用户看到
 * 一条毫无依据的警告。
 */
export const satisfiesFoliaRange = (range: string | null, version: [number, number, number] | null): boolean => {
    if (range === null || range.trim() === '' || version === null) return true;
    const bounds = range.matchAll(/(>=|<=|>|<)\s*(\d+\.\d+\.\d+)/g);
    for (const [, op, raw] of bounds) {
        const target = parseSemver(raw);
        if (!target) continue;
        const diff = compareSemver(version, target);
        const ok = op === '>=' ? diff >= 0
            : op === '>' ? diff > 0
                : op === '<=' ? diff <= 0
                    : diff < 0;
        if (!ok) return false;
    }
    return true;
};

/**
 * 这条模组声明的 Folia 区间与本插件内嵌版本是否对得上：`true` 对得上、`false` 明确对不上、
 * `null` 不知道。
 *
 * ⚠️ `false` **不是**「不能装」：调用方只拿它决定要不要显示「模组未跟进新版本」这条提示，
 * 安装按钮照旧给（见 [ModMarketPanel] 里 `outdated` 的用法）。
 *
 * 返回 `null` 的两种情形（都不该因此隐藏模组或加提示）：catalog 没给区间，或者页面读不到内嵌版本。
 */
export const isFoliaCompatible = (
    entry: Pick<ModCatalogEntry, 'foliaRange'>,
    embedded: string | null = embeddedFoliaVersion(),
): boolean | null => {
    if (entry.foliaRange === null || entry.foliaRange.trim() === '') return null;
    const version = parseSemver(embedded);
    if (version === null) return null;
    return satisfiesFoliaRange(entry.foliaRange, version);
};

/** 包大小的人类可读形式（市场卡片上就这一处格式化）。 */
export const formatBytes = (bytes: number | null): string | null => {
    if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return null;
    if (bytes < 1024) return `${bytes} B`;
    const kb = bytes / 1024;
    if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
    const mb = kb / 1024;
    return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
};
