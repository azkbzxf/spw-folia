/* The zh-CN bundle is Folia's own locale data, so every kit label we reuse reads exactly like the
 * desktop app. Only the settings window is translated here; the bundle is static.
 *
 * v0.4.0: the plugin adds a few labels of its own (the font import flow, the player-chrome close
 * button). They live here in a small overlay instead of in `work/folia/…/zh-CN.ts`, because that
 * checkout is pristine upstream source — editing it would surface as a diff on the next sync for a
 * string that only this window ever shows. Keys already present upstream must NOT be repeated
 * here, or the overlay silently wins over Folia's own wording. */
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import zhCN from '../../../work/folia/folia-major-main/src/i18n/locales/zh-CN';
import type { ResourceLanguage } from 'i18next';

/** Labels this plugin needs that Folia 0.7.22 has no string for. */
const LOCAL_KEYS = {
    options: {
        /** Font picker: the two ways of choosing a custom lyrics font. */
        importFontPack: '导入字体包',
        importFontPackDesc: '支持 .ttf/.otf/.woff/.woff2，最大 50 MB',
        systemFontList: '系统字体',
        systemFontSearch: '搜索字体',
        systemFontEmpty: '没有找到匹配的字体',
        systemFontLoading: '正在读取系统字体…',
        uploadedFontList: '已导入的字体',
        uploadedFontEmpty: '还没有导入字体包',
        fontPreviewSample: '永和九年，岁在癸丑',
        fontImportFailed: '字体导入失败',
        fontRemove: '移除',
        chooseSystemFontEmpty: '这台电脑上没有可用的系统字体列表',
        /** 预览窗右上角那颗播放/暂停键。**它驱动的是播放器本身**（`control` 的 `toggle`），
         *  不再只是冻结预览动画，所以文案必须说「播放器」而不是「预览」—— 否则用户会以为点它
         *  只影响这块小窗。上游没有任何同名 key（这两个曾被引用但从未定义，会渲染成原始 key）。 */
        pausePreview: '暂停播放',
        resumePreview: '继续播放',
        /** v0.4.0: top-left close button on the player chrome (mirror of the top-right gear). */
        closePlayer: '退出 Folia',
        /** v0.4.17 (issue #18 item 2): 「显示播放条」 moved off SPW's 配置 page into the player page's
         *  bottom-right settings menu, as one row of that panel. */
        showPlaybackBar: '显示播放条',
        /** v0.4.17: that panel now holds three unrelated switches, so it can no longer be named after
         *  the transparency switch alone ("透明背景" would be a lie for a screen reader). */
        playerPageSettings: '播放页设置',
        /** issue #22 item 1: 视觉样式 tab 顶部新增的「渲染」组。组标题是本页独有的（上游把这两行放在
         *  「动画与性能」页，那一页不注入），两个**行**的标签则复用上游已有的 key，不在这里重复。
         *  标题必须叫「全局渲染」而不是「渲染」：上游每个样式自己的面板里也有一个「渲染」组
         *  （`options.lyricRenderSection`），同名的两组会叠在同一个 tab 里，用户分不出哪个是全局挡位。 */
        renderGroup: '全局渲染',
        /** issue #22 item 2: 通用 tab 的两行文字颜色。上游没有任何「文字颜色」的 key，所以这一组全部
         *  是本页新增的。 */
        fontColor: '文字颜色',
        /** 「浅色」指的是**文字**本身，不是浅色外观 —— 中文里极易读反，所以 hint 直说配什么画面。 */
        fontColorHint: '浅色文字，适合深色画面',
        fontColorDesc: '只改歌词与字幕的文字颜色，不影响背景与封面色。跟随系统时，不透明窗口由封面明暗决定，'
            + '透明窗口跟随系统的深色/浅色模式。',
        fontColorLight: '浅色',
        fontColorDark: '深色',
        fontColorSystem: '跟随系统',
        transparentFontColor: '透明窗口下的文字颜色',
        transparentFontColorHint: '透明窗口时单独生效',
        transparentFontColorDesc: '透明窗口没有封面底色可依据，所以这一份单独设置；默认跟随系统，'
            + '与引入这个设置之前的行为一致。',
        /* issue #23 · 模组市场（Beta）。全部是本页新增的 key：上游 Folia 没有「市场」这个概念。
         * 每一条都必须同时出现在 `LOCAL_KEYS_EN` 里（那边的注释说明了为什么）。
         *
         * 原先还有一条 `modMarket`（播放页右下角菜单里那一行的标签）。入口搬到 SPW 的配置页以后
         * 那一行被删掉了，`t('options.modMarket')` 没有调用方 —— 按本页「不保留用不到的 label」
         * 的规矩一起删；面板自己的文案（下面这一串）全部保留。 */
        modMarketTitle: '模组市场',
        /* 本地色源（spw-folia 自己的功能，上游没有这些词）。 */
        localThemeGroup: '配色来源',
        customBackgroundScopeTitle: '自定义背景图',
        customBackgroundScope: '作用范围',
        customBackgroundScopeHint: '「全局」所有样式、所有歌都用这张图；「当前样式」只在这个歌词样式下用；「当前歌曲」只在这首歌下用。后两档可以同时开启。',
        customBackgroundScopeStyleHint: '当前样式是「{{style}}」。这一档的图只在这个样式下生效。',
        customBackgroundScopeGlobal: '全局',
        customBackgroundScopeStyle: '当前样式',
        customBackgroundScopeSong: '当前歌曲',
        localThemeDesc: '配色从哪来由你决定：跟随封面自动取色、用一张你自己的图片、或直接在调色盘里点一个背景色。只影响配色，不改变画面内容。',
        localThemeScope: '作用范围',
        localThemeScopeHint: '「全局」对全部歌词样式生效；「当前样式」只覆盖这一个样式，优先级更高。',
        localThemeScopeGlobal: '全局',
        localThemeScopeStyle: '当前样式',
        localThemeSource: '配色来源',
        localThemeSourceHint: '「封面」跟随当前歌曲自动取色；「图片」用你自己的图；「颜色」直接在调色盘里点一个背景色。',
        localThemeSourceCover: '封面',
        localThemeSourceImage: '图片',
        localThemeSourceColor: '颜色',
        localThemeColor: '背景颜色',
        localThemeColorHint: '点色块打开调色盘。主色、次色、强调色由它自动派生，也可以在下面单独改。',
        localThemeColorSwatches: '常用底色',
        localThemeDerived: '派生颜色',
        localThemeDerivedHint: '默认由配色来源自动算出；点色块即可单独指定，清空后回到自动。',
        localThemeDerivedPrimary: '主色',
        localThemeDerivedSecondary: '次色',
        localThemeDerivedAccent: '强调色',
        localThemeImage: '取色图片',
        localThemeImageHint: '支持 PNG / JPEG / WebP。图片只保存在本机，不会上传。',
        localThemeUpload: '选择图片',
        localThemeClear: '清除',
        localThemeReading: '读取中…',
        localThemeCurrent: '当前使用「{{style}}」作用域的图片',
        localThemeColors: '取到的颜色',
        localThemeColorsHint: '第一块是平均色，第二块是最饱和色；主题的主色与强调色由它们派生。',
        localThemeEmpty: '当前跟随封面自动取色。',
        localThemeNoColors: '这张图取不出颜色（可能是全透明或尺寸过小），主题保持原样。',
        localThemeFailed: '读取图片失败',
        modMarketBetaBadge: 'Beta',
        /** 随机池的「全不选」：只清空勾选，留在随机池界面（不关随机开关，见组件注释）。 */
        randomVisualizerSelectNone: '全不选',
        /* 免责声明（标题栏那条）。它必须同时说清三件事，否则用户还是会去问错人：
         *  ① 模组由第三方作者制作，市场也是独立站点，与本插件无关；
         *  ② 因此别拿模组的问题去找模组作者或本插件作者；
         *  ③ 有问题去哪里（本项目的 issue / PR）。
         * 措辞刻意用「本插件」而不是「我们」：用户分不清「作者」和「插件」。 */
        modMarketDisclaimer: '模组由第三方作者制作，模组市场是独立站点，均与本插件无关。模组本身的问题请勿打扰模组作者或本插件作者，请到本项目提交 Issue 或 PR。',
        modMarketDisclaimerShort: '模组与市场均与本插件无关',
        modMarketOpenIssue: '提交 Issue / PR',
        modMarketSort: '排序',
        modMarketSortRecommended: '推荐',
        modMarketSortUpdated: '最近更新',
        modMarketSortName: '名称',
        modMarketSelect: '多选',
        modMarketSelectExit: '退出多选',
        modMarketSelectAll: '全选',
        modMarketSelectNone: '清空',
        modMarketSelectedCount: '已选 {{count}} 项',
        modMarketBatchInstall: '批量安装 {{count}} 项',
        modMarketBatchUninstall: '批量卸载 {{count}} 项',
        modMarketBatchConfirmUninstall: '确定要卸载选中的 {{count}} 个模组吗？它们的文件会从本机删除。',
        modMarketBatchInstalling: '正在安装 {{done}}/{{total}}…',
        modMarketBatchUninstalling: '正在卸载 {{done}}/{{total}}…',
        modMarketBatchNothingInstallable: '选中的模组里没有可安装项（可能都已安装或缺少校验值）。',
        modMarketBatchNothingUninstallable: '选中的模组里没有可卸载项（只有已安装的才能卸载）。',
        modMarketScopeNotice: '只显示歌词动画类模组（上游分类「歌词动画」）。其它类目——背景、界面、播放与队列、音效、音源等——本插件暂不适配，故不在此列出。',
        modMarketCategorySuffix: '只显示歌词动画类模组',
        modMarketIncompatible: '模组未跟进新版本',
        /* 这是**提示**不是禁令：装不装由用户决定，所以文案只说「可能」部分可用，不承诺也不禁止。 */
        modMarketIncompatibleHint: '这个模组声明的 Folia 版本范围与本插件内嵌的版本不一致。它可能只是部分可用，也可能有功能缺失 —— 你可以装上自己试，不合适随时在这里卸载。',
        modMarketSearch: '搜索名称或作者',
        modMarketInstalledSection: '已安装',
        modMarketInstalledEmpty: '还没有安装模组。装好后它会立刻出现在歌词样式货架上。',
        /* 双栏布局（对齐上游 0.8.2 的模组窗口）新增的文案。 */
        modMarketSelectHint: '从左侧选一个模组看详情',
        modMarketBack: '返回列表',
        modMarketSectionOther: '其他',
        modMarketNoResults: '没有找到匹配的模组',
        modMarketRefresh: '刷新市场清单',
        modMarketFolderOpened: '已请求打开模组文件夹',
        modMarketRepository: '源码仓库',
        modMarketReportIssue: '反馈问题',
        modMarketPage: '市场页面',
        modMarketNoReadme: '这个模组没有提供说明。',
        modMarketPermissionsHint: '这些是模组声明的能力。权限只影响它能做什么，不代表它已经做过什么。',
        modMarketNoPermissions: '没有声明任何权限。',
        modMarketRequires: '需要 Folia {{range}}',
        modMarketVersionInstalled: '已安装版本',
        modMarketVersionMarket: '市场版本',
        modMarketVersionRequires: '所需 Folia',
        modMarketVersionSize: '包大小',
        modMarketNotInstalled: '未安装',
        modMarketNoRequirement: '没有要求',
        modMarketTab: {
            readme: '说明',
            permissions: '权限与兼容',
            version: '版本信息',
        },
        modMarketOfficial: '官方',
        modMarketCommunity: '社区',
        modMarketBeta: 'Beta',
        modMarketInstall: '安装',
        modMarketInstalling: '正在下载并安装……完成前不要关闭这个窗口。',
        modMarketPreparing: '准备中…',
        modMarketInstallingPercent: '正在安装 {{percent}}%',
        modMarketUninstall: '卸载',
        modMarketEnable: '启用',
        modMarketDisable: '禁用',
        modMarketEnabled: '已启用',
        modMarketDisabled: '已禁用',
        modMarketInstalled: '已安装',
        modMarketPermissions: '声明的权限数',
        modMarketUnverifiable: '这份 catalog 没有提供校验值，按我们的规矩不提供安装按钮',
        modMarketUnverifiableShort: '无法校验',
        modMarketOpenFolder: '打开模组文件夹',
        modMarketLoading: '正在读取市场…',
        modMarketLoadingHint: '正在读取市场清单……（离线时下方仍会列出已安装的模组）',
        modMarketReady: '已连接市场',
        modMarketFromCache: '市场清单（缓存）',
        modMarketRefreshing: '缓存 · 正在更新',
        /* issue #23 第二轮：安装进度。三段各有各的说法，因为它们的「分母」不一样：
         * 下载看服务器给不给 Content-Length，校验一定知道总字节，解包没有可数的总量。 */
        modMarketPhaseDownload: '下载中',
        modMarketPhaseVerify: '校验中',
        modMarketPhaseUnpack: '解包中',
        /* 点卡片 / 官网按钮之后的那条提示。`{{host}}` 由调用方填，避免把长 URL 整条塞进一行小字。 */
        modMarketOpenSite: '在浏览器中打开模组官网',
        modMarketOpenSiteHint: '在浏览器中打开模组市场官网',
        modMarketSiteButton: '模组网站',
        modMarketSiteOpened: '已在浏览器中打开：{{host}}',
        modMarketEmpty: '市场是空的',
        modMarketEmptyHint: '市场清单里没有可显示的模组。已安装的模组仍然可用。',
        modMarketOffline: '离线',
        modMarketOfflineHint: '连不上市场，只列出已安装的模组。这不是「市场里没有模组」。',
        modMarketRetry: '重试',
        /* 自动更新（已安装模组有更新版本时，市场打开期间自动走同一条安装通道）。 */
        modMarketUpdateAvailable: '可更新',
        modMarketUpdateAvailableHint: '模组市场有比已安装版本更新的版本：打开市场时会自动更新（新版本与本插件内嵌 Folia 不兼容时只给手动「更新」按钮）。',
        modMarketUpdate: '更新',
        modMarketUpdateRetry: '重试更新',
        modMarketUpdating: '更新中…',
        modMarketUpdatingPercent: '更新中 {{percent}}%',
        modMarketUpdateFailed: '更新失败',
        modMarketUpdateFailedHint: '上一次更新没有成功（网络、校验或替换失败）。可点击「重试更新」再试；不会自动循环重试。',
        modMarketUpdateNoteAuto: '发现新版本 v{{version}}：会自动下载并更新，启用/禁用状态保持不变。',
        modMarketUpdateNoteFailed: '更新到 v{{version}} 没有成功（网络、校验或替换失败）。可点击「重试更新」再试；不会自动循环重试。',
        modMarketUpdateNoteIncompatible: 'v{{version}} 要求 Folia {{range}}，与本插件内嵌版本不符：已跳过自动更新，仍可手动更新（可能部分可用）。',
        modMarketUpdateNoteUnknownHost: 'v{{version}} 声明了 Folia 版本要求，但读不到本插件内嵌的 Folia 版本：已跳过自动更新，仍可手动更新。',
        modMarketAutoUpdateStarted: '正在自动更新 {{count}} 个模组…',
        modMarketAutoUpdated: '{{name}} 已自动更新至 v{{version}}',
        modMarketAutoUpdateFailed: '{{name}} 自动更新失败，可在列表里点「重试更新」',
        modMarketUpdateFailedNotice: '{{name}} 更新失败，可点「重试更新」再试',
        modMarketUpdateDone: '{{name}} 已更新至 v{{version}}',
        modMarketInstallFailed: '{{name}} 安装失败，可点击「安装」重试',
        modMarketFooter: '模组由第三方提供，未经验证；安装前请自行判断。',
    },
} as const;

/** en overlay for the same keys. Folia's upstream bundle is keyed in English already, but this
 *  overlay wins for the two strings above (the merge is shallow per namespace, ours last). */
const LOCAL_KEYS_EN = {
    options: {
        showPlaybackBar: 'Show playback bar',
        playerPageSettings: 'Player page settings',
        /** The preview's play/pause key drives the *player*, not just this preview window. */
        pausePreview: 'Pause playback',
        resumePreview: 'Resume playback',
        renderGroup: 'Global rendering',
        fontColor: 'Text colour',
        fontColorHint: 'Light text, for dark artwork',
        fontColorDesc: 'Changes the colour of lyrics and subtitles only — not the background or the cover palette. '
            + 'On System, an opaque window follows the cover\'s brightness and a transparent one follows the OS theme.',
        fontColorLight: 'Light',
        fontColorDark: 'Dark',
        fontColorSystem: 'System',
        transparentFontColor: 'Text colour while transparent',
        transparentFontColorHint: 'Applies to the transparent window only',
        transparentFontColorDesc: 'A transparent window has no cover colour to derive from, so its text colour is '
            + 'chosen separately. System keeps the behaviour from before this setting existed.',
        modMarketTitle: 'Mod market',
        localThemeGroup: 'Colour source',
        customBackgroundScopeTitle: 'Custom background',
        customBackgroundScope: 'Applies to',
        customBackgroundScopeHint: 'Global uses the image for every style and every song; Current style only while that lyric style is on; Current song only for the song playing now. The last two can both be on.',
        customBackgroundScopeStyleHint: 'The current style is “{{style}}”. The image for this scope applies only while it is on.',
        customBackgroundScopeGlobal: 'Global',
        customBackgroundScopeStyle: 'Current style',
        customBackgroundScopeSong: 'Current song',
        localThemeDesc: 'You decide where the colours come from: the cover automatically, one of your own images, or a background colour picked straight from the palette. The colours change the palette only, never what is drawn.',
        localThemeScope: 'Applies to',
        localThemeScopeHint: 'Global covers every lyric style; the current style overrides just that one and wins over global.',
        localThemeScopeGlobal: 'Global',
        localThemeScopeStyle: 'Current style',
        localThemeSource: 'Colour source',
        localThemeSourceHint: 'Cover follows the playing song automatically; Image uses a picture of yours; Colour is a background picked in the palette.',
        localThemeSourceCover: 'Cover',
        localThemeSourceImage: 'Image',
        localThemeSourceColor: 'Colour',
        localThemeColor: 'Background colour',
        localThemeColorHint: 'Press the swatch to open the palette. Primary, secondary and accent are derived from it, and each can be set on its own below.',
        localThemeColorSwatches: 'Common grounds',
        localThemeDerived: 'Derived colours',
        localThemeDerivedHint: 'Worked out from the colour source by default; press a swatch to set one yourself, clear it to go back to automatic.',
        localThemeDerivedPrimary: 'Primary',
        localThemeDerivedSecondary: 'Secondary',
        localThemeDerivedAccent: 'Accent',
        localThemeImage: 'Source image',
        localThemeImageHint: 'PNG / JPEG / WebP. The image stays on this machine; nothing is uploaded.',
        localThemeUpload: 'Choose image',
        localThemeClear: 'Clear',
        localThemeReading: 'Reading…',
        localThemeCurrent: 'Using the image for “{{style}}”',
        localThemeColors: 'Colours read',
        localThemeColorsHint: 'The first swatch is the average colour, the second the most saturated one; the theme derives its primary and accent from them.',
        localThemeEmpty: 'Colours currently come from the cover.',
        localThemeNoColors: 'No colours could be read from that image (fully transparent, or too small). The theme is unchanged.',
        localThemeFailed: 'Could not read the image',
        modMarketBetaBadge: 'Beta',
        modMarketDisclaimer: 'Mods are made by third-party authors, and the mod market is an independent site — neither is affiliated with this plugin. Please do not bother mod authors or this plugin\'s author with problems in a mod itself; open an Issue or PR on this project instead.',
        modMarketDisclaimerShort: 'Mods and the market are not part of this plugin',
        /** Clears the pool AND switches per-song random off (an empty pool reads as "all builtin"). */
        randomVisualizerSelectNone: 'Select none',
        modMarketOpenIssue: 'Open an Issue / PR',
        modMarketSort: 'Sort',
        modMarketSortRecommended: 'Recommended',
        modMarketSortUpdated: 'Recently updated',
        modMarketSortName: 'Name',
        modMarketSelect: 'Select',
        modMarketSelectExit: 'Exit selection',
        modMarketSelectAll: 'Select all',
        modMarketSelectNone: 'Clear',
        modMarketSelectedCount: '{{count}} selected',
        modMarketBatchInstall: 'Install {{count}} selected',
        modMarketBatchUninstall: 'Uninstall {{count}} selected',
        modMarketBatchConfirmUninstall: 'Uninstall the {{count}} selected mods? Their files will be deleted from this computer.',
        modMarketBatchInstalling: 'Installing {{done}}/{{total}}…',
        modMarketBatchUninstalling: 'Uninstalling {{done}}/{{total}}…',
        modMarketBatchNothingInstallable: 'None of the selected mods can be installed (already installed, or missing a checksum).',
        modMarketBatchNothingUninstallable: 'None of the selected mods can be uninstalled (only installed ones can).',
        modMarketScopeNotice: 'Showing lyric-visualizer mods only (the upstream 歌词动画 category). Other categories — backgrounds, interface, playback, audio, music sources — are not supported by this plugin yet, so they are not listed here.',
        modMarketCategorySuffix: 'lyric visualizers only',
        modMarketIncompatible: 'Mod has not caught up with the newer version',
        modMarketIncompatibleHint: 'This mod declares a Folia version range that does not match the version bundled in this plugin. It may work only partially, or some features may be missing — you can install it and try, and uninstall it here whenever you like.',
        modMarketSearch: 'Search name or author',
        modMarketInstalledSection: 'Installed',
        modMarketInstalledEmpty: 'No mods installed yet. An installed mod shows up on the lyric-style shelf right away.',
        modMarketSelectHint: 'Pick a mod on the left to see its details',
        modMarketBack: 'Back to the list',
        modMarketSectionOther: 'Other',
        modMarketNoResults: 'No matching mods',
        modMarketRefresh: 'Refresh the market catalog',
        modMarketFolderOpened: 'Asked to open the mods folder',
        modMarketRepository: 'Source repository',
        modMarketReportIssue: 'Report an issue',
        modMarketPage: 'Market page',
        modMarketNoReadme: 'This mod has no description.',
        modMarketPermissionsHint: 'These are the capabilities the mod declares. A permission says what it may do, not what it has done.',
        modMarketNoPermissions: 'Declares no permissions.',
        modMarketRequires: 'Needs Folia {{range}}',
        modMarketVersionInstalled: 'Installed version',
        modMarketVersionMarket: 'Market version',
        modMarketVersionRequires: 'Requires Folia',
        modMarketVersionSize: 'Package size',
        modMarketNotInstalled: 'Not installed',
        modMarketNoRequirement: 'No requirement',
        modMarketTab: {
            readme: 'Description',
            permissions: 'Permissions',
            version: 'Version',
        },
        modMarketOfficial: 'Official',
        modMarketCommunity: 'Community',
        modMarketBeta: 'Beta',
        modMarketInstall: 'Install',
        modMarketInstalling: 'Downloading and installing… keep this window open until it finishes.',
        modMarketPreparing: 'Preparing…',
        modMarketInstallingPercent: 'Installing {{percent}}%',
        modMarketUninstall: 'Uninstall',
        modMarketEnable: 'Enable',
        modMarketDisable: 'Disable',
        modMarketEnabled: 'Enabled',
        modMarketDisabled: 'Disabled',
        modMarketInstalled: 'Installed',
        modMarketPermissions: 'Declared permissions',
        modMarketUnverifiable: 'This catalog entry carries no checksum, so we offer no install button',
        modMarketUnverifiableShort: 'Unverifiable',
        modMarketOpenFolder: 'Open mod folder',
        modMarketLoading: 'Reading the market…',
        modMarketLoadingHint: 'Reading the market catalog… installed mods are listed below either way.',
        modMarketReady: 'Market connected',
        modMarketFromCache: 'Market catalog (cached)',
        modMarketRefreshing: 'Cached · updating',
        modMarketPhaseDownload: 'Downloading',
        modMarketPhaseVerify: 'Verifying',
        modMarketPhaseUnpack: 'Unpacking',
        modMarketOpenSite: "Open the mod's page in your browser",
        modMarketOpenSiteHint: 'Open the mod market website in your browser',
        modMarketSiteButton: 'Mod website',
        modMarketSiteOpened: 'Opened in your browser: {{host}}',
        modMarketEmpty: 'The market is empty',
        modMarketEmptyHint: 'The catalog lists no displayable mods. Installed mods keep working.',
        modMarketOffline: 'Offline',
        modMarketOfflineHint: 'Cannot reach the market, so only installed mods are listed. This does not mean the market has none.',
        modMarketRetry: 'Retry',
        modMarketUpdateAvailable: 'Update available',
        modMarketUpdateAvailableHint: 'The market has a newer version than the installed one. It is updated automatically while the market is open (if the new version is incompatible with the bundled Folia, only a manual Update button is offered).',
        modMarketUpdate: 'Update',
        modMarketUpdateRetry: 'Retry update',
        modMarketUpdating: 'Updating…',
        modMarketUpdatingPercent: 'Updating {{percent}}%',
        modMarketUpdateFailed: 'Update failed',
        modMarketUpdateFailedHint: 'The last update did not succeed (network, checksum or replacement failure). Click “Retry update” to try again; it will not retry in a loop.',
        modMarketUpdateNoteAuto: 'New version v{{version}} found: it is downloaded and installed automatically, keeping your enabled/disabled state.',
        modMarketUpdateNoteFailed: 'Updating to v{{version}} did not succeed (network, checksum or replacement failure). Click “Retry update” to try again; it will not retry in a loop.',
        modMarketUpdateNoteIncompatible: 'v{{version}} requires Folia {{range}}, which does not match the version bundled with this plugin: automatic update was skipped, but you can still update manually (it may work only partially).',
        modMarketUpdateNoteUnknownHost: 'v{{version}} declares a Folia version requirement, but the bundled Folia version could not be read: automatic update was skipped; you can still update manually.',
        modMarketAutoUpdateStarted: 'Updating {{count}} mods automatically…',
        modMarketAutoUpdated: '{{name}} was updated to v{{version}} automatically',
        modMarketAutoUpdateFailed: 'Automatic update failed for {{name}}; click “Retry update” in the list',
        modMarketUpdateFailedNotice: 'Updating {{name}} failed; click “Retry update” to try again',
        modMarketUpdateDone: '{{name}} was updated to v{{version}}',
        modMarketInstallFailed: 'Installing {{name}} failed; click “Install” to try again',
        modMarketFooter: 'Mods come from third parties and are unverified; judge before you install.',
    },
} as const;

/** Shallow merge of one namespace's keys over the upstream bundle. */
const mergeLocale = (base: ResourceLanguage, extra: ResourceLanguage): ResourceLanguage => {
    const merged: ResourceLanguage = { ...base };
    for (const [namespace, values] of Object.entries(extra)) {
        const existing = merged[namespace];
        merged[namespace] = typeof existing === 'object' && existing !== null
            ? { ...(existing as ResourceLanguage), ...(values as ResourceLanguage) }
            : values;
    }
    return merged;
};

void i18n.use(initReactI18next).init({
    resources: { 'zh-CN': { translation: mergeLocale(zhCN as ResourceLanguage, LOCAL_KEYS as ResourceLanguage) } },
    lng: 'zh-CN',
    fallbackLng: 'zh-CN',
    interpolation: { escapeValue: false },
    returnNull: false,
    // i18next 26 renamed the synchronous-init flag (was initImmediate).
    initAsync: false,
});

/* v0.4.0: Folia's own `i18n/config.ts` is in this bundle too (the reused visualizer panels import it
 * transitively), and it calls `i18n.init()` with its own resource map a second time. Whichever init
 * runs last owns the resource store, so the overlay above can be dropped — which showed up as raw
 * `options.importFontPack` / `options.fontPreviewSample` text in the font section. Re-apply the
 * overlay (deep, overwriting) once every module in the graph has settled, and again whenever the
 * language changes, so the labels survive either order. */
const applyLocalKeys = (): void => {
    for (const language of ['zh-CN', 'en']) {
        i18n.addResourceBundle(language, 'translation', LOCAL_KEYS as ResourceLanguage, true, true);
    }
    // The en strings are a full bundle over `LOCAL_KEYS`'s zh-CN one: the same key set, translated.
    i18n.addResourceBundle('en', 'translation', LOCAL_KEYS_EN as ResourceLanguage, true, true);
};

applyLocalKeys();
i18n.on('initialized', applyLocalKeys);
i18n.on('languageChanged', applyLocalKeys);
// The injected page is zh-CN only (the plugin's own copy is Chinese): pin it instead of whatever
// Folia's language detector guesses from the host page.
window.setTimeout(() => {
    applyLocalKeys();
    if (i18n.resolvedLanguage !== 'zh-CN') void i18n.changeLanguage('zh-CN');
}, 0);

export default i18n;
