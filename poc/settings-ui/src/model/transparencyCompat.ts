/* v0.2.0: per-style compatibility with the transparent (colour-key) player window.
 *
 * The player window is made transparent with a colour key: every pixel the page draws with
 * alpha < 1 gets mixed with the key colour (pure magenta) and shows up as a pink haze in the
 * real window. A style is only usable while the window is transparent when what it paints is
 * either fully opaque (glyphs, line art) or fully transparent — large semi-transparent plates
 * are not.
 *
 * Measured with the alpha probes (docs/archive/verification-v0.2.0.md):
 *  - `native`: the style leaves nothing but glyphs / line art on screen once Folia's own
 *    background renderer is switched off by `background.transparent` (alpha coverage < 24%).
 *  - `tuned`: the style has a full-screen or otherwise large semi-transparent layer that can be
 *    removed through its own tuning (or a scoped CSS rule for `still`). While the window is
 *    transparent the published config carries an extra tuning override; the player's stored
 *    settings are untouched, so the original look comes back as soon as transparency is off.
 *  - `unsupported`: no tuning can remove the layer (monet paints the portrait plate, which is
 *    part of the style's identity; lumiere forces a 94% dark field on light themes). Selecting
 *    the style turns the transparent window off (see `useSettingsStore`).
 *
 * 0.7.22 花火 (order 26) is `tuned`: it paints a night-sky gradient over the whole canvas at
 * `tuning.sky` (default 0.85), and its collage draws a full-bleed dot tiling (120% x 120% of the
 * stage) plus film/lace rails on top. Both are removable through the style's own tuning keys, so
 * transparency stays usable and the window keeps a lyric-only hanabi instead of switching the
 * transparent window off. See the `case 'hanabi'` below for the exact derivation.
 */
import type { StyleMode } from './settings';
import { isModStyleMode } from './modStyles';

/**
 * 一个样式与「色键透明窗口」的关系。
 *
 * - `native`      —— 只画歌词/线条，关掉宿主背景就能透出桌面。
 * - `tuned`       —— 有一块半透明大板，但该样式**自己的 tuning** 能把它去掉；发布配置时追加
 *                    override（用户存的设置不动，关掉透明就恢复原样）。
 * - `hazy`        —— 有一块去不掉的板（自己画满视口，或 tuning 不归我们管），**但保留透明**：
 *                    画面会带一层品红雾，由用户自己决定值不值。用于模组样式 —— 它们的 tuning
 *                    是模组私有的，我们既不能保证注入生效，也不该替用户把透明关掉。
 * - `unsupported` —— 内置样式里明确无解的（monet 的肖像板、浅色主题下的 lumiere 94% 暗场）。
 *                    选它会关掉透明窗口，保证样式本身可用。
 *
 * **`hazy` 与 `unsupported` 的分界是「谁有权决定」**：内置样式我们完全掌握它的渲染，判死是负责；
 * 模组样式是第三方代码，替用户关掉透明等于替他做了个不可见的决定，所以降级成「保留透明 + 接受
 * 品红」，并在货架上说明。这条区别来自用户的原话：「更希望保留透明但接受粉色」。
 */
export type TransparencyCompat = 'native' | 'tuned' | 'hazy' | 'unsupported';

export interface TransparencyCompatContext {
    /** True when the effective theme is light: cover-derived while the window is opaque, the system
     *  colour scheme while it is transparent (v0.3.0, `deriveTheme.ts`/`themeFromSample`). */
    isDaylight: boolean;
    /**
     * 模组样式（`mod:<modId>:<vizId>`）的 `hostBackground` 值，来自 Shim 发布的 visualizer 元数据
     * （`ModStyleEntry.hostBackground`）。**只在 `mode` 是模组样式时有意义**，内置样式传不传都行。
     *
     * 为什么不在这里自己读全局：`transparencyCompat` 是纯函数模块，被 publisher 在**发布配置的
     * 那一刻**调用，而 `window.__SPW_FOLIA_MOD_VISUALIZERS__` 可能在那个时刻还没就绪（模组是异步
     * 激活的）。由调用方把已经算好的值传进来，结论就跟着「货架怎么显示」走，不会出现「货架上说
     * 能用、发出去的配置却按另一套判据」的割裂。
     *
     * 缺省（`undefined`）= 不知道，按**保守**处理，见 [getStyleTransparencyCompat]。
     */
    modHostBackground?: boolean;
    /**
     * 用户是否接受「模组样式在透明窗口下带品红雾」。
     *
     * 缺省 `true`（接受）：这是用户明确要求的默认 —— 「更希望保留透明但接受粉色」。传 `false`
     * 才回到旧行为（选到会糊成一片的模组样式时自动关掉透明）。
     *
     * 只对模组样式有意义：内置样式的判定不读它。
     */
    acceptModHaze?: boolean;
}

const STYLE_COMPAT: Record<StyleMode, TransparencyCompat> = {
    /* 0.8.6 调谐 (order 5): `background: false` — PixiJS ASCII scenes paint the whole viewport and
     * no tuning key removes the scene (character / scene / keywordColors only). Same conservative
     * `unsupported` verdict as machi / nebbia / metaphor; not alpha-probe measured. */
    tune: 'unsupported',
    sonnet: 'native',
    tempera: 'tuned',
    lumiere: 'tuned',
    hanabi: 'tuned',
    /* 0.7.25 町景 (order 27) and 雾笺 (order 29): both entries declare `background: false` — they
     * paint the entire viewport themselves (machi is a three.js miniature street diorama, nebbia a
     * WebGL2 fogged bus window) rather than drawing glyphs over the shared background renderer that
     * `background.transparent` can switch off. Under the colour key that is the worst case, not the
     * best: the whole frame is a scene whose atmosphere, fog, bloom and reflections are inherently
     * semi-transparent, so every pixel would be mixed with rgb(255,0,255) and the window would be a
     * solid pink haze. Neither exposes a tuning key that removes the scene (there would be no style
     * left), so no `transparentStyleTuning` override can rescue them — the same reasoning that makes
     * monet (`unsupported`, its portrait plate is the style) and lumiere on a light theme (the 94%
     * dark field) unsupported. **Not alpha-probe measured** (unlike the 0.7.22 table above): chosen
     * conservatively pending a real render; see docs/archive/verification-v0.2.0.md for the method. */
    machi: 'unsupported',
    nebbia: 'unsupported',
    /* 0.7.29 隐喻 (order 29.5): same reasoning as machi/nebbia — it is a three.js scene that paints the
     * whole viewport (ink metaballs, halftone screen, paper grain) rather than glyphs over the shared
     * background. Every layer is deliberately semi-transparent, which under the colour key becomes one
     * pink haze, and it exposes no tuning key that removes the scene. `unsupported` is the conservative
     * verdict, consistent with the rest of this table; a real alpha probe could only ever relax it. */
    metaphor: 'unsupported',
    /* 0.8.6 米偌 (order 29.25): the paper is a full-viewport canvas layer, but its own tuning
     * `transparent` hides the paper (VisualizerMiro draws no paper and clears the canvas) and its
     * entry's `background` function then hands over the shared background. So `tuned`: publish
     * `{ transparent: true }` while the window is transparent; snowNight is forced off with it. */
    miro: 'tuned',
    classic: 'native',
    cadenza: 'native',
    partita: 'native',
    fume: 'native',
    tilt: 'native',
    claddagh: 'native',
    monet: 'unsupported',
    pendolo: 'tuned',
    cappella: 'native',
    diorama: 'native',
    still: 'tuned',
};

export const getStyleTransparencyCompat = (
    mode: string,
    context?: TransparencyCompatContext,
): TransparencyCompat => {
    // 绘光's dark field keeps a 94% alpha floor on light themes (lumiereDarkField.ts), so no
    // tuning can make it transparent there — the plate would cover the whole keyed window.
    if (mode === 'lumiere' && context?.isDaylight === true) return 'unsupported';
    /* 模组样式（issue: 「Folia 8.0 以上的模组似乎不适配播放页透明背景」）。
     *
     * 根因不是「模组写坏了」，而是**这张表根本覆盖不到它们**：`STYLE_COMPAT` 是
     * `Record<StyleMode, …>`，`mod:<modId>:<vizId>` 这种键查不到 ⇒ 落到下面的 `?? 'native'`，
     * 于是每个模组样式都被当成「只画歌词、背景由宿主渲染」的天然透明兼容样式，既不提示、
     * 也不做任何 tuning 覆盖。可实际上 8.0+ 的模组里有相当一部分自己画满整个视口
     * （three.js 场景 / WebGL 雾窗），色键下整帧混成品红。
     *
     * 判据用**模组自己声明的** `hostLayers.background`（Shim 投影成 `hostBackground`），
     * 而不是猜：
     *  - `true`  ⇒ `native`：只画歌词图层，`background.transparent` 关掉宿主背景就透出桌面，
     *              与内置 native 完全同构（实测 lizi-001/002/010/067/552 都是这样）；
     *  - `false` ⇒ `unsupported`：自己画满视口，没有 tuning 能救（与 machi/nebbia/metaphor 同理）。
     *              实测 lizi-559-highway 就是 `background: false`。
     *
     * **缺省（undefined）按 `native`**，不按 `unsupported`：8.0 之前的模组、以及 Shim 尚未发布
     * 元数据的那一瞬间，都拿不到这个字段。把它判成 unsupported 会在用户没做错任何事时
     * **关掉他的透明窗口**（`useSettingsStore` 对 unsupported 的处理），那是比「可能有点粉」
     * 更糟的失败；而判成 native 最坏也只是维持现状（用户报告的那个现象），不会新增破坏。
     * 这条取舍与 [isTransparencySupported] 的「只有证据能产生结论」纪律一致。
     *
     * **自己画满视口的模组判 `hazy` 而不是 `unsupported`**（用户要求：「更希望保留透明但接受
     * 粉色」）：模组的 tuning 是它私有的，我们注入的键不保证被读；而替用户关掉透明是一个他
     * 看不见的决定。降级成「保留透明 + 品红雾」把选择权交回给他，货架上标注说明。
     * 传 `acceptModHaze: false` 可回到旧行为（自动关透明）。 */
    if (isModStyleMode(mode)) {
        if (context?.modHostBackground !== false) return 'native';
        return context?.acceptModHaze === false ? 'unsupported' : 'hazy';
    }
    return STYLE_COMPAT[mode as StyleMode] ?? 'native';
};

export const isTransparencySupported = (mode: string, context?: TransparencyCompatContext): boolean =>
    getStyleTransparencyCompat(mode, context) !== 'unsupported';

/**
 * Whether the style's **closing poster** has to be suppressed while the window is transparent.
 *
 * `tempera` (凝彩) ends a song on a full-bleed opaque tone ground with opaque discs behind the title
 * (`buildTemperaCreditsPoster`) — a plate the colour key cannot cut, which is exactly the
 * "遮挡全屏视野" in issue #11. There is no tuning key for that card; the only lever the renderer
 * exposes is the song metadata it is built from (`hasTemperaCreditsMetadata` returns false without
 * a title/artist/album, and `createTemperaPixiRuntime.drawCredits` then installs no poster at all).
 * So the publisher withholds the metadata for this style while transparent. Nothing else reads
 * `config.song` in the OBS surface — the lyric layout uses `lines[].fullText`, not the title.
 */
export const suppressesClosingPoster = (mode: string, context: TransparencyCompatContext): boolean =>
    mode === 'tempera' && getStyleTransparencyCompat(mode, context) === 'tuned';

/* ---------------------------------------------------------------------------------------------
 * Render-only overrides applied while the player window is transparent. They are merged into the
 * published `visualizerTunings` bundle (`publisher/config.ts`), never into the settings store, so
 * the user's own values survive and come back when transparency is switched off.
 * ------------------------------------------------------------------------------------------- */

/** Extra tuning for one style that removes its large semi-transparent layers. */
export const transparentStyleTuning = (
    mode: string,
    context: TransparencyCompatContext,
): Record<string, unknown> | null => {
    if (getStyleTransparencyCompat(mode, context) !== 'tuned') return null;
    switch (mode) {
        case 'tempera':
            // issue #11 凝彩未完全适配透明窗口. The shots themselves are already clean once
            // `showBlocks` is off — the 35% paper wash, the screentone lattice and the whole
            // composition/`blocks` container all hang off that one switch (alpha-probe measured
            // text-only, docs/archive/verification-v0.2.0.md). What that probe never covered are the
            // layers that are NOT gated by it, and they are what still covers the desktop:
            //  - the closing poster (`buildTemperaCreditsPoster`): a full-bleed opaque tone ground
            //    plus opaque discs, built once the last paragraph ends. `buildConfig` now blanks the
            //    song metadata for this style while transparent, so the poster is never built.
            //  - the paragraph-cut wipe block (`TemperaOverlay.drawWipe`): a screen-sized opaque
            //    chevron that sweeps across on `block-wipe`; `enableTransitions:false` stops it.
            //  - decor (motif, glyph shadows, watermark, ghost echoes, corner registration marks)
            //    and the lens-distortion pass, which resamples the whole frame and reads as a curved
            //    plate — the big arc in the issue screenshot.
            //  - user artwork (`layerImages`), pasted at full opacity; frequency 0 keeps it out.
            return {
                showBlocks: false,
                showDecor: false,
                showCornerMarks: false,
                enableTransitions: false,
                postProcessGrain: 0,
                postProcessVignette: 0,
                postProcessLensDistortion: 0,
                layerImageFrequency: 0,
            };
        case 'lumiere':
            // 75% dark field (`lumiereDarkField.ts`) + the light field / dust / line art groups.
            return { darkField: 0, textOnly: true };
        case 'pendolo':
            // The centre radial gradient is a ~72%-alpha disc across the watch face.
            return { showCenterGradient: false };
        case 'hanabi':
            // 花火's two full-bleed layers, both read straight from `hanabiTuning` (no rebuild of the
            // already-published config needed, `sky`/`collage` are plain tuning fields):
            //  - `sky` (default 0.85) is hanabiSky.ts's whole-canvas night gradient: `update()` sets
            //    `view.visible = alpha > 0.002`, so 0 removes the layer instead of drawing it at 0
            //    alpha (createHanabiPixiRuntime.ts:314 also forces 0 while `textOnly`).
            //  - `collage` (default 1) gates scene.ts:254 `collageOn = graphicsOn && tuning.collage > 0`,
            //    which builds collage/unitCollage.ts's full-stage dot tiling (120% x 120%, alpha
            //    0.05..0.08) plus the film/lace rails, and the shot collages. At 0 none are created.
            // `textOnly` is deliberately NOT set: it also drops the fireworks, ornaments and ambient
            // dust (scene.ts:183 `graphicsOn = !tuning.textOnly`), which are small bright marks that
            // key out fine — the brief's target look is glyphs + fireworks, not glyphs alone.
            // Left as-is: bloom (a threshold-0.5 glow around bright pixels, not a plate) and the small
            // overlay frame (overlay.ts: seal letters, corner marks — a few unit-percent, like sonnet).
            return { sky: 0, collage: 0 };
        case 'miro':
            // `transparent` hides the paper canvas; `snowNight` also clears the paper and must be
            // off so the snow overlay / paper does not remain (miroTuning.normalize enforces this too).
            return { transparent: true, snowNight: false };
        default:
            return null;
    }
};
