// spw-folia-host.exe core: borderless WinForms window hosting Folia's production web bundle in
// WebView2, driven from JSON lines on stdin/stdout (docs/protocol.md v1).
//
// Threading model: WinForms UI thread owns everything WebView2-related; a background thread reads
// stdin and marshals through BeginInvoke. The 15 ms WinForms timer (~64 Hz) pushes the current
// clock + audio frame to the page via chrome.webview.postMessage.
//
// C# 5 only (in-box .NET Framework 4.8 csc.exe): no interpolation / ?. / expression bodies.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;
using System.Web.Script.Serialization;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace SpwFolia
{
    [System.Runtime.InteropServices.ComVisible(false)]
    public sealed class HostForm : Form
    {
        private static readonly CultureInfo Inv = CultureInfo.InvariantCulture;

        private readonly CliArgs args;
        private readonly JsonStdout log;
        private readonly AudioRouter audio = new AudioRouter();
        private readonly JavaScriptSerializer json = new JavaScriptSerializer();
        private readonly Stopwatch clock = new Stopwatch();
        private readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
        private readonly System.Windows.Forms.Timer exitTimer = new System.Windows.Forms.Timer();

        private WebView2 webView;
        /** WinForms WebView2 keeps its controller here; `RasterizationScale` lives on the controller. */
        private static readonly FieldInfo webViewControllerField =
            typeof(WebView2).GetField("_coreWebView2Controller", BindingFlags.NonPublic | BindingFlags.Instance);
        // v0.1.11: cross-thread flags. The stdin background thread reads webviewReady/navDone and
        // teardown (CloseWith) races the UI thread, so all of them are volatile. Every WebView2 call
        // is UI-thread-only now: under WebView2 Runtime 155 the WinForms `CoreWebView2` getter throws
        // InvalidOperationException("CoreWebView2 can only be accessed from the UI thread.") when it is
        // touched off-thread (Runtime 150 happened to tolerate it) — that exception used to kill the
        // Folia window 2 s after a lyrics replay on the user's other device.
        private volatile bool webviewReady;
        private volatile bool navDone;
        private volatile bool closedSent;
        private volatile bool closing;
        private bool shotTaken;
        private bool settingsAutoOpened;
        private bool settingsOpenRequested;
        // issue #23 配置页入口: the plugin's 「模组市场」 button asks for this from its own process
        // (stdin `{"t":"command","command":"open-mod-market"}`). The plugin cannot post to the page
        // itself, and a post made while WebView2 is still coming up is silently dropped
        // (`post-page-skip reason=not-ready`) — so a request that could not be delivered is REMEMBERED
        // and re-posted from OnTick once the page is up (`DeliverPendingModMarket`).
        //
        // MEASURED (2026-11-15, this machine): the page never sends `bridgeReady` — the settings bundle
        // only emits it as a *local* event (`bridge.ts` `emitLocally`), so the branch below is dead and
        // cannot be the replay point. `navDone` is the real "the page can receive" signal.
        // Cleared once the page has been told, so a later reload cannot re-open a panel the user
        // already closed.
        private bool modMarketRequested;
        /** Logs the "deferred" line once per request instead of once per 60 Hz tick. */
        private bool modMarketDeferLogged;
        private long navDoneAt;
        private long shotAtTick;
        private string currentUrl;
        // Early stdin is legal (protocol §1 allows hello/settings/config/lyrics before the page is up).
        // The last lyrics/track payloads are cached so they can be replayed once navigation completes.
        private volatile string lastLyricsPayload;
        private volatile string lastTrackPayload;
        // v0.3.0 playback controls: the last queue snapshot (protocol §1 `queue` -> §3.2 `queue`) is
        // cached so it can be replayed after navigation completes and again when the settings UI
        // announces bridgeReady (the injected bundle mounts later than the page navigation).
        private volatile string lastQueuePayload;
        // issue #23: the plugin's mods list, relayed verbatim. The array text is kept so it can be
        // replayed after navigation (the page may load after the plugin's first `mods` push).
        private volatile string lastModsArray;
        // issue #23: canonical mods root the /__mods/ interceptor serves from (null = not serving).
        private string modsRoot;
        private long modsServed;
        private long modsMisses;
        private long modsDropped;
        private long modActionsForwarded;
        private long modActionsDropped;

        // stdin state -> clock anchor (interpolated between 100 ms state messages)
        private readonly object stateGate = new object();
        private bool haveState;
        private double anchorPosMs;
        private long anchorAtTick;
        private double durationMs = 240000;
        private double rate = 1;
        private bool playing = true;
        private double lyricOffsetMs;
        private long stateReceivedTick;
        private long stateCount;

        // free-running clock when no stdin state arrives (standalone bring-up)
        private double freePosMs = 12000;
        private long lastTick;

        // config: embedded demo config (--demo) optionally refined by stdin lyrics/track
        private string baseConfigJson;
        private bool configDirty;
        private string lastSentConfig;
        private string lastLyricsRaw;
        private string lastTrackRaw;

        // host-side settings (protocol §2 `settings` out / §1 `settings` in)
        private volatile string settingsRaw;

        // v0.1.7 player-page transparent background: a colour-key window (the desktop shows through
        // wherever the page paints transparent). Driven by settings.transparentPlayerBackground.
        private bool transparencyTarget;
        private bool transparencyActive;
        // v0.4.9: the colour key used to be pure magenta rgb(255,0,255). LWA_COLORKEY only punches out
        // pixels that EXACTLY match the key; everything the page paints with 0 < alpha < 1 is composited
        // onto BackColor and therefore stays on screen tinted by it. Magenta blends into a loud pink
        // haze (a 50 % white glyph edge became rgb(255,128,255)), which is what users reported as
        // "调试时粉色背景很影响观感". The key's only job is "a colour the page never paints", so it can be
        // any such colour: a near-black one makes the same blend read as a dark shadow instead of pink.
        // rgb(1,0,1) is chosen because it is
        //   - not pure black (Color.Black is the opaque-session BackColor and the page's base colour),
        //   - not reachable by the Folia palette (its darkest tone is #09090b = rgb(9,9,11); a 1-unit
        //     red/blue with zero green cannot be produced by blending that, and the page never writes
        //     an exact rgb(1,0,1) because every painted layer has alpha 1 or is composited onto a
        //     non-zero background),
        //   - nearly invisible if a frame ever does present it un-keyed.
        private static readonly Color TransparencyKeyColor = Color.FromArgb(1, 0, 1);
        // v0.4.9: `--no-colour-key` (or SPW_FOLIA_COLOUR_KEY=0) keeps the window opaque for debugging.
        // Transparency is a display concern the debug harnesses do not need, and running it made every
        // screenshot of an alpha-blended frame magenta. This is a structural guarantee so no debug
        // script has to remember to switch it off.
        private bool colourKeyDisabled;

        private long totalFramesPosted;
        private double lastFps;
        private long lastAudioLogAt;
        private long audioLogCount;
        private int exitCode = 1;
        private string closeReason = "user";

        // task-9 diagnostics: geometry/viewport state, logged once via protocol `log` lines
        private bool geometryApplied;
        private bool layoutLogged;
        private bool pageViewportLogged;

        // Cursor visibility: fullscreen hides the mouse pointer only after an idle period and
        // shows it again on any movement, so the settings gear is always reachable (v0.1.1 hotfix).
        private const long CursorIdleMs = 2500;
        private Point cursorPos;
        private long lastCursorMoveAt = -1;
        private bool cursorVisible = true;
        private bool settingsOverlayOpen;

        // v0.1.7 transparent player background: the colour-key window is click-through, so an opaque
        // window comes back through this global hotkey instead of a mouse click. Ctrl+Alt+B is the
        // advertised combo ("B" for background); the rest are fallbacks for apps that already own it.
        private const int TransparencyHotkeyId = 0x5357;
        private const uint ModAlt = 0x0001;
        private const uint ModControl = 0x0002;
        private static readonly uint[] HotkeyMods = { ModControl | ModAlt, ModControl | ModAlt, ModControl | ModAlt, ModControl | ModAlt | 0x0004 };
        private static readonly uint[] HotkeyVks = { 0x42 /* B */, 0x59 /* Y */, 0x50 /* P */, 0x42 /* B */ };
        private bool transparencyHotkeyRegistered;
        // v0.1.9: "鼠标穿透" — while the player background is transparent the page may ask the host to
        // let clicks fall through to the desktop. The two chrome floats (bottom-right round button and
        // top-right gear) stay clickable: the page reports their rectangles and only those forward.
        private bool mousePassthrough;
        private double hitViewportWidth;
        private double hitViewportHeight;
        private readonly List<RectangleF> hitRegionsCss = new List<RectangleF>();
        // v0.2.2: while a button is held down inside an interactive rectangle the catcher region is
        // dropped for the whole window so a drag cannot slip out of the page's hands.
        private bool catcherDragActive;
        // issue #24: "勾选鼠标穿透后点击仍被置顶窗口吞掉". Two low-cost diagnostics that were missing
        // from every bug report: what the page reported (rects + viewport) and what the catcher
        // window region actually became. Both are de-duplicated so a page that re-posts its hitbox on
        // every frame cannot flood the log.
        private int lastHitboxLogRects = -1;
        private double lastHitboxLogVw = -1;
        private double lastHitboxLogVh = -1;
        private string lastHitboxApplySig;
        // issue #22 (3): "保持屏幕唤醒". SetThreadExecutionState is *thread* state, so the on/off
        // transitions and the 1 s re-assert all happen on the UI thread (the timer thread).
        private bool keepAwakeOn;
        private bool keepAwakeKnown;
        private long lastKeepAwakeAt;
        // v0.4.0: `TransparencyKey` is a WinForms property, and toggling it calls UpdateStyles(),
        // which may recreate the window handle. A freshly created handle paints BackColor (the key
        // magenta) for a frame before the layered colour key is in force — the fullscreen pink-purple
        // flash users saw when Folia opened straight into transparent + mouse passthrough. The key is
        // now driven straight through the layered-window API, so nothing is presented un-keyed.
        private bool transparencyVisualApplied;
        private bool pendingTransparencyApply;
        // v0.4.8: the opening animation is Folia's own `#app-splash` (dark backdrop, letter-hopping
        // "F o l i a" wordmark, 13-bar waveform) — drawn by the page, not by this process. The host
        // only decides when it goes away: Shim.js re-injects the splash when the URL carries
        // `splash=1` (upstream removes it whenever `obs=1` is present, and obs=1 is mandatory here),
        // and TickSplash() calls `window.__spwHideSplash()` once the page has painted and the minimum
        // on-screen time has passed. SPW_FOLIA_CURTAIN=0 still disables the whole thing.
        private bool splashShown;
        private bool splashRevealed;
        private long splashShownAt;
        private long firstPageFrameAt;
        private int splashMinMs = 800;
        private const long SplashFallbackMs = 3400;
        private const long SplashFrameGraceMs = 450;
        // v0.4.8: `--splash-duration` is clamped to this range; the plugin sends 0.8 s.
        private const int SplashMinDurationMs = 300;
        private const int SplashMaxDurationMs = 2000;

        private const int GWL_EXSTYLE = -20;
        private const int WS_EX_LAYERED = 0x00080000;
        // issue #24: layered window + WS_EX_TRANSPARENT makes the whole window hit-test transparent,
        // so a click over an empty area reaches the window underneath instead of this (topmost) one.
        // The catcher's hot zones still work: they forward by SendMessage into the WebView2 input
        // child, which does not depend on hit testing at all.
        private const int WS_EX_TRANSPARENT = 0x00000020;
        private const int LWA_COLORKEY = 0x1;
        private const int LWA_ALPHA = 0x2;
        private const uint SWP_NOSIZE = 0x0001;
        private const uint SWP_NOMOVE = 0x0002;
        private const uint SWP_NOZORDER = 0x0004;
        private const uint SWP_NOACTIVATE = 0x0010;
        private const uint SWP_FRAMECHANGED = 0x0020;

        // issue #22 (3): keep the display awake while the player page is open. The plugin injects
        // `keepScreenAwake` (default true) into the settings tree; the page does not own it.
        private const uint ES_CONTINUOUS = 0x80000000;
        private const uint ES_SYSTEM_REQUIRED = 0x00000001;
        private const uint ES_DISPLAY_REQUIRED = 0x00000002;

        [System.Runtime.InteropServices.DllImport("kernel32.dll")]
        private static extern uint SetThreadExecutionState(uint esFlags);

        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);

        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetLayeredWindowAttributes(IntPtr hWnd, int crKey, byte bAlpha, int dwFlags);

        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint uFlags);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

        // Multi-monitor (v0.3.2): the window opens on the screen that hosts the SPW window, and
        // Alt+drag anywhere on the visualizer hands the window to the native move loop so it can be
        // dragged to another monitor; releasing the mouse re-fullscreens on the monitor it landed on.
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool ReleaseCapture();

        private const int WM_NCLBUTTONDOWN = 0x00A1;
        private const int WM_EXITSIZEMOVE = 0x0232;
        private const int HTCAPTION = 2;
        private bool userMoved;
        private bool dragging;

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern IntPtr PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool ClientToScreen(IntPtr hWnd, ref NativePoint pt);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool ScreenToClient(IntPtr hWnd, ref NativePoint pt);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern short GetAsyncKeyState(int vKey);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool EnumChildWindows(IntPtr parent, EnumChildProc proc, IntPtr param);

        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr hWnd, StringBuilder name, int max);

        private delegate bool EnumChildProc(IntPtr hWnd, IntPtr lParam);

        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        private struct NativePoint
        {
            public int X;
            public int Y;
        }

        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        private struct MouseHookStruct
        {
            public NativePoint Pt;
            public uint MouseData;
            public uint Flags;
            public uint Time;
            public IntPtr ExtraInfo;
        }

        public int ExitCode { get { return exitCode; } }

        public HostForm(CliArgs parsedArgs, JsonStdout jsonLog)
        {
            args = parsedArgs;
            log = jsonLog;
            clock.Start();

            Text = args.Title;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.Black;
            AutoScaleMode = AutoScaleMode.None;
            KeyPreview = true;

            // task-9: window geometry is applied in OnHandleCreated/OnShown (see ApplyWindowGeometry)
            // once the handle exists and the DPI awareness context is known. Plugin-spawned children
            // must produce exactly the same fullscreen geometry as a shell launch.
            ShowInTaskbar = !args.Fullscreen;
            TopMost = args.TopMost;
            ClientSize = new Size(
                Math.Max(64, args.Fullscreen ? 1600 : args.WindowWidth),
                Math.Max(64, args.Fullscreen ? 900 : args.WindowHeight));

            webView = new WebView2();
            webView.Dock = DockStyle.Fill;
            webView.DefaultBackgroundColor = Color.Black;
            Controls.Add(webView);

            timer.Interval = 15; // WinForms timer floor is ~15.6 ms => ~64 ticks/s, above the 60 Hz we need
            timer.Tick += OnTick;

            exitTimer.Interval = 2000;
            exitTimer.Tick += OnExitTimerTick;

            if (args.DemoConfig)
            {
                try
                {
                    baseConfigJson = Program.PatchMode(Program.DefaultConfig(), args.Mode);
                    configDirty = true;
                }
                catch (Exception ex) { log.Error("demo-config", ex); }
            }

            // --dev-settings: inline settings JSON, a path to a .json file, or {"settings":{...}}
            if (!string.IsNullOrEmpty(args.DevSettings))
            {
                try
                {
                    string text = args.DevSettings;
                    if (File.Exists(text)) text = File.ReadAllText(text, Encoding.UTF8);
                    string inner = JsonUtil.ExtractRawValue(text, "settings");
                    settingsRaw = inner != null ? inner : text.Trim();
                }
                catch (Exception ex) { log.Error("dev-settings", ex); }
            }

            // v0.4.9: resolved once, before the first handle/transparency decision, so neither the
            // constructor path nor the pendingTransparencyApply path can ever paint the key colour.
            colourKeyDisabled = !ColourKeyAllowed();
            if (colourKeyDisabled) log.Log("info", "transparency colour-key=off reason=debug-flag");

            // v0.1.7: apply the persisted player-page transparency before the window is shown, so a
            // relaunch with the switch on comes up transparent instead of flashing an opaque frame.
            ApplyTransparencyFromSettings();
        }

        // ------------------------------------------------------------ v0.1.7: player transparency

        /// <summary>
        /// Player-page transparent background (Folia's `transparentPlayerBackground`): the page paints
        /// its own background fully transparent and the host keys that colour out of the window, so the
        /// desktop (or anything behind the window) really shows through. Verified with
        /// repro/transparency-runtime-probe.cs — the key can be toggled on a live WebView2 surface.
        /// </summary>
        private void ApplyTransparencyFromSettings()
        {
            bool on = false;
            if (!string.IsNullOrEmpty(settingsRaw))
            {
                try
                {
                    string raw = JsonUtil.ExtractRawValue(settingsRaw, "transparentPlayerBackground");
                    on = raw != null && raw.Trim().Equals("true", StringComparison.OrdinalIgnoreCase);
                }
                catch (Exception ex) { log.Error("transparency-parse", ex); }
            }
            if (args.NoTransparency) on = false;
            // v0.4.9: with the colour key disabled the window cannot show anything through itself, so a
            // "transparent" page would only paint holes over black. Keep the page opaque too — that way
            // a debug capture shows the ordinary player page and never a keyed/holed surface.
            if (colourKeyDisabled && on)
            {
                log.Log("info", "transparency requested but colour-key=off; keeping the page opaque");
                on = false;
            }
            bool passthrough = false;
            if (!string.IsNullOrEmpty(settingsRaw))
            {
                try
                {
                    string passRaw = JsonUtil.ExtractRawValue(settingsRaw, "mousePassthrough");
                    passthrough = passRaw != null && passRaw.Trim().Equals("true", StringComparison.OrdinalIgnoreCase);
                }
                catch (Exception ex) { log.Error("passthrough-parse", ex); }
            }
            if (args.NoTransparency) passthrough = false;
            // v0.1.9: passthrough only exists inside a transparent session — leaving transparency
            // always releases the mouse so the next opaque session starts fully clickable.
            if (!on) passthrough = false;
            if (passthrough != mousePassthrough)
            {
                mousePassthrough = passthrough;
                log.Log("info", "transparency passthrough=" + (passthrough ? "on" : "off")
                    + " rects=" + hitRegionsCss.Count);
                // v0.2.2: the catcher window region is the hit test — re-apply it on every toggle.
                ApplyInputCatcherRegion();
            }
            // Keep the target in sync with the page even when the window is already in that mode:
            // exiting via the badge/hotkey leaves the page switch on, so the next "on" must re-apply.
            transparencyTarget = on;
            // issue #22 (3): same shape, same place — the persisted "保持屏幕唤醒" flag is read from the
            // settings tree the plugin injects (root-level boolean, default true) and applied on the
            // UI thread because SetThreadExecutionState is thread state.
            ApplyKeepScreenAwakeFromSettings();
            if (on == transparencyActive) return;
            if (IsHandleCreated) SafeBeginInvoke(delegate { SetTransparency(on); });
            else SetTransparency(on);
        }

        // ------------------------------------------------------ issue #22 (3): keep screen awake

        /// <summary>
        /// Reads the plugin-injected root-level `keepScreenAwake` (strict "true") and drives the
        /// thread execution state. Default when the key is absent is *on* — the plugin injects `true`
        /// by default and the user's complaint ("一段时间不动，屏幕壁纸就被覆盖了") is the failure of that
        /// default. Only a literal `false` turns it off; `--no-keep-awake` is the escape hatch.
        /// </summary>
        private void ApplyKeepScreenAwakeFromSettings()
        {
            bool on = true;
            if (!string.IsNullOrEmpty(settingsRaw))
            {
                try
                {
                    string raw = JsonUtil.ExtractRawValue(settingsRaw, "keepScreenAwake");
                    if (raw != null) on = raw.Trim().Equals("true", StringComparison.OrdinalIgnoreCase);
                }
                catch (Exception ex) { log.Error("keep-awake-parse", ex); }
            }
            if (args.NoKeepAwake) on = false;
            SetKeepAwake(on);
        }

        /// <summary>
        /// issue #22 (3): ES_CONTINUOUS | ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED blocks the screensaver
        /// and display sleep; ES_CONTINUOUS alone clears it. Called from the UI thread only. The state
        /// is idempotent by design (`keepAwakeOn`), so the three settings-arrival points can call it
        /// unconditionally without a log line per message.
        /// </summary>
        private void SetKeepAwake(bool on)
        {
            if (keepAwakeKnown && keepAwakeOn == on) return;
            keepAwakeOn = on;
            keepAwakeKnown = true;
            lastKeepAwakeAt = clock.ElapsedMilliseconds;
            try
            {
                if (on)
                {
                    SetThreadExecutionState(ES_CONTINUOUS | ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED);
                    log.Log("info", "keep-awake on");
                }
                else
                {
                    SetThreadExecutionState(ES_CONTINUOUS);
                    log.Log("info", "keep-awake off");
                }
            }
            catch (Exception ex) { log.Error("keep-awake", ex); }
        }

        private void SetTransparency(bool on)
        {
            if (on == transparencyActive && transparencyVisualApplied) return;
            if (!IsHandleCreated)
            {
                // Constructor path: the persisted settings ask for transparency before the host window
                // exists. Remember it and key the window in the same message that creates the handle,
                // so the very first presented frame is already colour-keyed (no key-colour frame).
                pendingTransparencyApply = true;
                transparencyTarget = on;
                return;
            }
            try
            {
                ApplyTransparencyVisual(on);
                transparencyActive = on;
                transparencyTarget = on;
                EnsureTransparencyHotkey();
                if (on) ShowInputCatcher();
                else HideInputCatcher();
                if (on) ShowSplashIfNeeded();
                // v0.4.9: with the key disabled the window stays opaque, so log what actually happened
                // rather than the requested mode — a debug run then never claims to be transparent.
                log.Log("info", "transparency mode=" + (on ? "on" : "off")
                    + (colourKeyDisabled ? " colour-key=off reason=debug-flag" : ""));
            }
            catch (Exception ex) { log.Error("transparency", ex); }
        }

        /// <summary>
        /// v0.4.0: drives the transparency colour key through the layered-window API instead of
        /// WinForms' TransparencyKey. The order matters: for ON the key is installed *before* the form
        /// paints the key colour, so no frame can present it as an opaque surface; for OFF the
        /// background is painted black before the key is lifted.
        ///
        /// v0.4.9: both branches are no-ops when the colour key is disabled for debugging
        /// (`--no-colour-key`). The window then stays a plain opaque black surface — no key colour is
        /// ever painted, so no screenshot can come out magenta. `TransparencyKey` is deliberately not
        /// set either: that is what used to tint alpha-blended page pixels.
        /// </summary>
        private void ApplyTransparencyVisual(bool on)
        {
            IntPtr hwnd = Handle;
            if (on && !colourKeyDisabled)
            {
                long style = GetWindowLongPtr(hwnd, GWL_EXSTYLE).ToInt64();
                if ((style & WS_EX_LAYERED) == 0)
                {
                    SetWindowLongPtr(hwnd, GWL_EXSTYLE, new IntPtr(style | WS_EX_LAYERED));
                    SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
                }
                SetLayeredWindowAttributes(hwnd, ColorTranslator.ToWin32(TransparencyKeyColor), 255, LWA_COLORKEY);
                BackColor = TransparencyKeyColor;
                webView.DefaultBackgroundColor = Color.Transparent;
            }
            else
            {
                // Opaque: black (the colour key off path, and the --no-colour-key debug path).
                BackColor = Color.Black;
                SetLayeredWindowAttributes(hwnd, 0, 255, LWA_ALPHA);
                webView.DefaultBackgroundColor = Color.Black;
            }
            transparencyVisualApplied = true;
        }

        // -------------------------------------------------------- v0.4.9: colour key

        /**
         * v0.4.9: is the transparency colour key allowed to run? False when the debug flag says so.
         *
         * Any run that captures pixels (screenshots, thumbnail generation, layout verification,
         * recordings) wants this off: with the key live, every page pixel whose alpha is between 0 and
         * 1 is composited over the key colour, and the old magenta key turned those edges into a pink
         * haze across the whole frame. Disabling the key keeps the window an ordinary opaque black
         * surface, so a capture shows what the page actually draws.
         *
         * Two ways in, same shape as SplashEnabled():
         *   --no-colour-key        the flag the debug scripts pass
         *   SPW_FOLIA_COLOUR_KEY=0 an env escape hatch, for a harness that cannot add arguments
         */
        private bool ColourKeyAllowed()
        {
            if (args.NoColourKey) return false;
            string env = Environment.GetEnvironmentVariable("SPW_FOLIA_COLOUR_KEY");
            return !(env != null && env.Trim() == "0");
        }

        // -------------------------------------------------------- v0.4.8: opening splash

        /**
         * The opening animation is on unless the plugin passed --no-curtain (the 配置 page switch is
         * off) or SPW_FOLIA_CURTAIN=0 is set for A/B measurement.
         */
        private bool SplashEnabled()
        {
            if (!args.Curtain) return false;
            string env = Environment.GetEnvironmentVariable("SPW_FOLIA_CURTAIN");
            return !(env != null && env.Trim() == "0");
        }

        /**
         * v0.4.0: per-monitor scale of the window's monitor. Was used by the old veil for its
         * physical-pixel details; the page-side splash scales itself, but transparency and the
         * rasterization hand-over still key off the same factor, so it stays.
         */
        private float MonitorScale()
        {
            try
            {
                int dpi = DpiSupport.DpiForWindow(Handle);
                if (dpi > 0) return dpi / 96f;
                // Fallback for hosts without GetDpiForWindow: WinForms already tracks the monitor DPI.
                return DeviceDpi / 96f;
            }
            catch (Exception) { }
            return 1f;
        }

        /**
         * v0.4.8: arms the splash clock. The splash itself is a page element — Shim.js installed it
         * while the document was still parsing (see the shim's splash block), so there is nothing to
         * draw here. This only records when the timer started, which TickSplash() counts from.
         *
         * Called as early as the window handle exists, so the first main-window paint is already
         * covered — that is what hides the colour-key hand-over and the page's black first frame.
         */
        private void ShowSplashIfNeeded()
        {
            if (splashShown || !args.Fullscreen || !SplashEnabled()) return;
            try
            {
                splashMinMs = ClampSplashDurationMs(args.SplashDurationSec);
                splashShown = true;
                splashShownAt = clock.ElapsedMilliseconds;
                log.Log("info", "splash shown source=page minMs=" + splashMinMs
                    + " frameGraceMs=" + SplashFrameGraceMs
                    + " fallbackMs=" + SplashFallbackMs);
            }
            catch (Exception ex) { log.Error("splash", ex); }
        }

        /** v0.4.8: `--splash-duration` bounds 0.3-2.0 s; anything else falls back to 0.8 s. */
        private static int ClampSplashDurationMs(double seconds)
        {
            if (double.IsNaN(seconds) || seconds <= 0) seconds = 0.8;
            if (seconds < 0.3) seconds = 0.3;
            if (seconds > 2.0) seconds = 2.0;
            return (int)Math.Round(seconds * 1000.0);
        }

        /**
         * v0.4.8: decides when the page splash fades out and tells the page to do it.
         *
         * Two gates, same shape as the v0.4.0 veil so the transparent/passthrough hand-over keeps its
         * guarantees:
         *   1. the splash must have been on screen for `splashMinMs` — otherwise a fast warm start
         *      flashes the wordmark for a frame or two;
         *   2. the page must have painted its first frame *and* `SplashFrameGraceMs` must have elapsed
         *      since then — firstPageFrameAt comes from the page's own rAF meter, so this is real
         *      pixels, not navigation-completed. Revealing earlier shows a black frame (or, in a
         *      colour-keyed session, an un-keyed magenta one) before the lyrics appear.
         *
         * `SplashFallbackMs` is the escape hatch: when the page never reports a frame (bundle broken,
         * GPU process gone) the splash would otherwise stay up forever and hide the failure.
         */
        private void TickSplash()
        {
            if (!splashShown || splashRevealed) return;
            long now = clock.ElapsedMilliseconds;
            long shownFor = now - splashShownAt;
            bool pagePainted = firstPageFrameAt > 0;
            bool frameGraceElapsed = pagePainted && (now - firstPageFrameAt) >= SplashFrameGraceMs;
            bool timedOut = shownFor >= splashMinMs + SplashFallbackMs;
            if (!(shownFor >= splashMinMs && frameGraceElapsed) && !timedOut) return;
            splashRevealed = true;
            log.Log("info", "splash reveal pagePainted=" + (pagePainted ? "yes" : "no")
                + " shownForMs=" + shownFor + " minMs=" + splashMinMs
                + (timedOut && !frameGraceElapsed ? " fallback=yes" : " fallback=no"));
            HideSplashInPage(shownFor);
        }

        /**
         * v0.4.8: runs the page's own fade-out (`is-hiding` -> 320 ms ease -> node removed). Kept off
         * the tick's critical path: ExecuteScriptAsync is async and the tick runs at 60 Hz.
         */
        private async void HideSplashInPage(long shownFor)
        {
            try
            {
                if (!webviewReady || webView.CoreWebView2 == null)
                {
                    log.Log("warn", "splash hide skipped: webview not ready atMs=" + shownFor);
                    return;
                }
                string result = await webView.CoreWebView2.ExecuteScriptAsync(SplashBridge.HideScript);
                log.Log("info", "splash hide result=" + (result ?? "null") + " atMs=" + shownFor);
            }
            catch (Exception ex) { log.Error("splash-hide", ex); }
        }

        /**
         * v0.4.8: cancels the splash (teardown, or a failed navigation that will never paint).
         * Idempotent: safe to call from OnFormClosing and from the navigation-failure path.
         */
        private void DisposeSplash()
        {
            if (!splashShown || splashRevealed) return;
            splashRevealed = true;
            log.Log("info", "splash cancelled reason=teardown");
        }

        private void EnsureTransparencyHotkey()

        {
            if (!IsHandleCreated) return;
            // v0.1.8: registered for the whole lifetime, and it *toggles* (see WndProc), so the
            // keyboard can also switch transparency back on after an auto-advance or a hotkey exit.
            if (transparencyHotkeyRegistered) return;
            for (int i = 0; i < HotkeyVks.Length && !transparencyHotkeyRegistered; i++)
            {
                transparencyHotkeyRegistered = RegisterHotKey(Handle, TransparencyHotkeyId, HotkeyMods[i], HotkeyVks[i]);
                if (transparencyHotkeyRegistered)
                {
                    log.Log("info", "transparency hotkey=registered mods=0x" + HotkeyMods[i].ToString("X")
                        + " vk=0x" + HotkeyVks[i].ToString("X"));
                }
            }
            if (!transparencyHotkeyRegistered) log.Log("info", "transparency hotkey=failed");
        }

        /// <summary>
        /// A colour-key layered window is click-through: once the player background is transparent the
        /// user can no longer click the page, so the host registers a global hotkey as the way back to
        /// an opaque window. The page is told about it so the setting (and its persistence) stays in sync.
        /// </summary>
        protected override void WndProc(ref Message m)
        {
            const int WM_HOTKEY = 0x0312;
            // unchecked: IntPtr.ToInt32() is a *checked* narrowing conversion on x64 .NET; a param whose
            // low dword has bit 31 set would throw OverflowException out of WndProc (see
            // TransparencyInputCatcher.Forward for the same fix and the v0.1.9 crash it caused).
            if (m.Msg == WM_HOTKEY && unchecked((int)m.WParam.ToInt64()) == TransparencyHotkeyId)
            {
                // v0.4.9: with the colour key disabled there is no transparency to toggle — the window
                // is opaque by construction. Swallow the hotkey instead of flipping a state that would
                // make the debug run look like a transparent session.
                if (colourKeyDisabled) return;
                // Toggle: transparency is display-only (the layered colour-key window swallows the
                // mouse), so the keyboard must be able to leave *and* re-enter the mode.
                if (transparencyActive) ExitTransparentMode("hotkey");
                else EnterTransparentMode("hotkey");
                return;
            }
            if (m.Msg == WM_EXITSIZEMOVE)
            {
                base.WndProc(ref m);
                // Alt+drag finished: snap the fullscreen window to the monitor it was dropped on.
                SafeBeginInvoke(SnapToMonitorAfterMove);
                return;
            }
            base.WndProc(ref m);
        }

        /// <summary>Keyboard path back into transparent mode; mirrors the page switch on.</summary>
        private void EnterTransparentMode(string source)
        {
            // v0.4.9: a debug run must stay opaque; entering here would repaint the key colour.
            if (colourKeyDisabled)
            {
                log.Log("info", "transparency enter source=" + source + " skipped colour-key=off");
                return;
            }
            log.Log("info", "transparency enter source=" + source);
            SetTransparency(true);
            SyncPageTransparency(true);
        }

        /// <summary>
        /// The colour-key player window cannot receive clicks, so transparency is left either with the
        /// global hotkey or by clicking the badge window. Both paths land here: restore the opaque
        /// window and push the switch back to off so the setting (and its persistence) stays in sync.
        /// </summary>
        private void ExitTransparentMode(string source)
        {
            log.Log("info", "transparency exit source=" + source
                + " hotkey=" + (transparencyHotkeyRegistered ? "on" : "off"));
            SetTransparency(false);
            SyncPageTransparency(false);
        }

        // ------------------------------------------------------------ v0.1.8b: click-through fix

        // A colour-key layered window is click-through for the whole client area, so real mouse input
        // never reaches the page. A separate layered overlay window (alpha 1/255, not colour-keyed) sits
        // on top of the player window, receives the mouse, and forwards every event into the WebView2
        // input child window. The transparent page therefore behaves like a normal window while the
        // desktop still shows through wherever the page paints transparent.
        private TransparencyInputCatcher inputCatcher;

        private IntPtr TargetInputHandle()
        {
            return FindWebViewInputWindow();
        }

        private void ShowInputCatcher()
        {
            try
            {
                if (inputCatcher == null)
                {
                    inputCatcher = new TransparencyInputCatcher(TargetInputHandle);
                    // v0.2.2: region-based pass-through — the catcher only receives what the page
                    // claims, and reports button holds so a drag can expand to the whole window.
                    inputCatcher.DragStateChanged = OnCatcherDragStateChanged;
                    // issue #24: own the catcher by the player window. An owned window is always kept
                    // above its owner, so the catcher cannot be pushed behind the player by a later
                    // TopMost/geometry pass — which is what made every click land on the WebView2
                    // child instead of the catcher and left passthrough doing nothing at all.
                    try { inputCatcher.Owner = this; }
                    catch (Exception ex) { log.Error("transparency-mouse", ex); }
                }
                ApplyInputCatcherBounds();
                // issue #24: Show() FIRST, then raise. The old order asked BringToFront() while the
                // window was still hidden (Visible == false), so the raise was a silent no-op and the
                // catcher stayed *below* the player window for its whole life. Every click then hit
                // the player's WebView2 child instead — the page looked clickable while passthrough
                // did nothing at all, which is exactly the reported "点击仍被置顶窗口吞掉".
                if (!inputCatcher.Visible) inputCatcher.Show();
                inputCatcher.RaiseAboveSiblings();
                if (transparencyActive && inputCatcher.Visible)
                {
                    log.Log("info", "transparency mouse=catcher raised bounds=" + inputCatcher.Bounds);
                }
                log.Log("info", "transparency mouse=catcher shown bounds=" + inputCatcher.Bounds);
            }
            catch (Exception ex) { log.Error("transparency-mouse", ex); }
        }

        private void SyncInputCatcherBounds()
        {
            if (!transparencyActive || inputCatcher == null || !inputCatcher.Visible) return;
            try
            {
                if (inputCatcher.Bounds != Bounds)
                {
                    inputCatcher.Bounds = Bounds;
                    ApplyInputCatcherRegion();
                    inputCatcher.RaiseAboveSiblings();
                    log.Log("info", "transparency mouse=catcher synced bounds=" + inputCatcher.Bounds);
                }
            }
            catch (Exception ex) { log.Error("transparency-mouse", ex); }
        }

        private void ApplyInputCatcherBounds()
        {
            if (inputCatcher == null) return;
            try
            {
                inputCatcher.Bounds = Bounds;
                // v0.2.2: the region scales with the window — rebuild it alongside the bounds.
                ApplyInputCatcherRegion();
            }
            catch (Exception) { }
        }

        private void HideInputCatcher()
        {
            try
            {
                if (inputCatcher != null && inputCatcher.Visible)
                {
                    inputCatcher.Hide();
                    log.Log("info", "transparency mouse=catcher hidden");
                }
            }
            catch (Exception ex) { log.Error("transparency-mouse", ex); }
        }

        private void DisposeInputCatcher()
        {
            try
            {
                if (inputCatcher == null) return;
                inputCatcher.Dispose();
                inputCatcher = null;
            }
            catch (Exception ex) { log.Error("transparency-mouse", ex); }
        }

        private IntPtr FindWebViewInputWindow()
        {
            IntPtr found = IntPtr.Zero;
            if (!IsHandleCreated) return found;
            try
            {
                EnumChildWindows(Handle, delegate(IntPtr h, IntPtr param)
                {
                    StringBuilder cls = new StringBuilder(128);
                    GetClassName(h, cls, 128);
                    string name = cls.ToString();
                    if (name == "Chrome_WidgetWin_1") { found = h; return false; }
                    if (found == IntPtr.Zero && name == "Chrome_RenderWidgetHostHWND") found = h;
                    return true;
                }, IntPtr.Zero);
            }
            catch (Exception ex) { log.Error("transparency-mouse", ex); }
            return found;
        }

        // ------------------------------------------------------------ v0.1.9: desktop mouse passthrough

        /// <summary>
        /// The page reports its interactive chrome rectangles in CSS pixels: the bottom-right round
        /// button, the top-right gear, the open player panel and the full-screen settings overlay.
        /// While "鼠标穿透" is on only those rectangles keep receiving clicks; every other press is
        /// replayed onto whatever window sits below the transparent player window.
        /// </summary>
        private void UpdateHitRegions(Dictionary<string, object> msg)
        {
            // issue #24 defence in depth: WebMessageReceived already arrives on the UI thread, so this
            // is a no-op in practice — but every consumer below (SetWindowRgn, ex-styles, the catcher
            // window) is UI-thread-only, and a wrong-thread call would fail silently inside the
            // catch-all, leaving a stale region. Marshal instead of trusting the caller.
            if (InvokeRequired)
            {
                SafeBeginInvoke(delegate { UpdateHitRegions(msg); });
                return;
            }
            try
            {
                double vw = JsonUtil.GetDouble(msg, "vw", 0);
                double vh = JsonUtil.GetDouble(msg, "vh", 0);
                List<RectangleF> next = new List<RectangleF>();
                object rectsObject;
                if (msg.TryGetValue("rects", out rectsObject))
                {
                    object[] rects = rectsObject as object[];
                    if (rects != null)
                    {
                        for (int i = 0; i < rects.Length; i++)
                        {
                            Dictionary<string, object> item = rects[i] as Dictionary<string, object>;
                            if (item == null) continue;
                            float x = (float)JsonUtil.GetDouble(item, "x", 0);
                            float y = (float)JsonUtil.GetDouble(item, "y", 0);
                            float w = (float)JsonUtil.GetDouble(item, "w", 0);
                            float h = (float)JsonUtil.GetDouble(item, "h", 0);
                            if (w > 1 && h > 1) next.Add(new RectangleF(x, y, w, h));
                        }
                    }
                }
                hitViewportWidth = vw;
                hitViewportHeight = vh;
                hitRegionsCss.Clear();
                hitRegionsCss.AddRange(next);
                // issue #24: "passthrough=on rects=0 -> catcher shown" was the user's log and it was
                // the whole diagnosis we had. Record what the page claims, de-duplicated: the page
                // re-posts on every layout change and an unthrottled line would drown the log.
                if (next.Count != lastHitboxLogRects || vw != lastHitboxLogVw || vh != lastHitboxLogVh)
                {
                    lastHitboxLogRects = next.Count;
                    lastHitboxLogVw = vw;
                    lastHitboxLogVh = vh;
                    log.Log("info", "hitbox rects=" + hitRegionsCss.Count + " viewport=" + vw + "x" + vh);
                }
                // v0.2.2: page rects changed — rebuild the catcher window region (= hit test).
                ApplyInputCatcherRegion();
            }
            catch (Exception ex) { log.Error("hitbox", ex); }
        }

        /// <summary>
        /// v0.2.2 (SPW-island shaped-input-peer model): the catcher window's region IS the hit test.
        /// The page's interactive rectangles are scaled from CSS pixels to window pixels, inflated by
        /// the same ±4 CSS px of slop the v0.1.9 point test used, and unioned into a window region via
        /// SetWindowRgn. Windows then delivers input only inside those rectangles and hands everything
        /// outside — clicks, wheel, hover, drags — to the window below at OS hit-test level. No
        /// synthetic input any more, so elevated windows and anti-cheat games work too.
        ///
        /// issue #24: this used to be fail-*open*. When passthrough was on but the page had not
        /// reported a hot zone yet (persisted `mousePassthrough` takes effect the moment stdin
        /// settings arrive, long before WebView2 is ready), the region was set to null, and
        /// SetWindowRgn(hwnd, IntPtr.Zero) *removes* the region — the catcher became a full-window
        /// topmost surface that swallowed every click. Now a passthrough catcher is always given a
        /// region: the page's hot zones when they exist, plus two corner anchors that exist before the
        /// page can say anything, and an explicitly empty HRGN (not null, not an empty list) when even
        /// those get clipped away.
        /// </summary>
        private void ApplyInputCatcherRegion()
        {
            // issue #24 defence in depth: a layered topmost window that is hit-test transparent
            // overall lets clicks reach the desktop even where the catcher has no region yet. Hot
            // zones are unaffected — they forward by SendMessage, not by hit testing.
            ApplyMainWindowHitTestStyle(mousePassthrough);
            if (inputCatcher == null) return;
            try
            {
                if (!mousePassthrough || catcherDragActive)
                {
                    // Passthrough off (ordinary clickable window) or a button is held: whole window.
                    inputCatcher.ApplyWholeWindowRegion();
                    return;
                }
                // PR #25 (Neko520nya) found this one: the catcher's own ClientSize is not a reliable
                // geometry source. It is a borderless form whose Bounds we assign from this form, so
                // in steady state the two agree — but while its handle is being created (and on the
                // very first apply, which happens before the page has reported anything) it can read
                // back zero or a stale size, and every page rectangle then got clipped away. The host
                // Form's ClientSize is the rectangle WebView2 is actually laid out into and is always
                // valid, so it is the single source for BOTH the clip rectangle and the CSS -> window
                // scale. Falls back to Bounds when the client area is not resolved yet.
                Size regionSize = ClientSize;
                if (regionSize.Width <= 0 || regionSize.Height <= 0) regionSize = Bounds.Size;
                int clientW = regionSize.Width;
                int clientH = regionSize.Height;
                if (clientW <= 0 || clientH <= 0)
                {
                    inputCatcher.ApplyEmptyRegion();
                    return;
                }
                // issue #24: s = clientW / hitViewportWidth (one DPI ratio for both axes; the page
                // reports CSS pixels so the ratio is the same in x and y). Unknown viewport -> 1.
                //
                // Why a ratio at all, and why it is not "double scaling" (PR #25's premise): the page
                // reports getBoundingClientRect() in CSS px, i.e. the same space as window.innerWidth.
                // Measured on this machine at DSF 1.802: innerWidth=1776 while the window is 3200 px
                // wide, and the gear reports x=1712 with x+w=1752 <= 1776 — unambiguously CSS px, and
                // 2496 (the number PR #25 quotes as "window px") exceeds innerWidth, so it cannot be a
                // value the page produced. vw/vh and the rects always arrive in the SAME `hitbox`
                // message, so the pair is self-consistent even across the webview-scale transition.
                bool viewportOk = hitViewportWidth > 0 && hitViewportHeight > 0;
                double scale = 0;
                double scaleY = 0;
                if (viewportOk)
                {
                    scale = clientW / hitViewportWidth;
                    scaleY = clientH / hitViewportHeight;
                    if (!(scale > 0) || !(scaleY > 0)) viewportOk = false;
                }
                if (!viewportOk) { scale = 1; scaleY = 1; }

                Rectangle clip = new Rectangle(Point.Empty, regionSize);
                List<Rectangle> rects = new List<Rectangle>();
                bool pageRects = false;
                if (viewportOk && hitRegionsCss.Count > 0)
                {
                    for (int i = 0; i < hitRegionsCss.Count; i++)
                    {
                        RectangleF r = hitRegionsCss[i];
                        Rectangle rect = Rectangle.Round(new RectangleF(
                            (float)((r.Left - 4) * scale), (float)((r.Top - 4) * scaleY),
                            (float)((r.Width + 8) * scale), (float)((r.Height + 8) * scaleY)));
                        rect.Intersect(clip);
                        if (rect.Width > 0 && rect.Height > 0) { rects.Add(rect); pageRects = true; }
                    }
                }
                // issue #24: the two chrome floats are always clickable in passthrough mode, even
                // before the page has reported anything. Both are anchored to the right/bottom edge,
                // so an imprecise `s` can only move them along that edge — never out of the window.
                AddCornerRegion(rects, clip, clientW - 64 * scale, 24 * scale, scale);
                AddCornerRegion(rects, clip, clientW - 72 * scale, clientH - 96 * scale, scale);
                inputCatcher.ApplyHitRegion(rects);
                // PR #25's diagnostic shape, kept: the clip rectangle and the scale are the two inputs
                // that decide whether a page rectangle lands inside the window, so a report can settle
                // "the page never reported" vs "we mapped it wrong" without another round trip.
                string sig = rects.Count + "/" + (pageRects ? "page" : "corner") + "/" + clientW + "x" + clientH
                    + "/" + JsonUtil.Num(scale);
                if (sig != lastHitboxApplySig)
                {
                    lastHitboxApplySig = sig;
                    log.Log("info", "hitbox apply rects=" + rects.Count + (pageRects ? "" : " fallback=corner")
                        + " clip=" + clientW + "x" + clientH + " scale=" + JsonUtil.Num(scale)
                        + " page=" + hitRegionsCss.Count + " viewport=" + JsonUtil.Num(hitViewportWidth)
                        + "x" + JsonUtil.Num(hitViewportHeight));
                }
            }
            catch (Exception ex) { log.Error("transparency-mouse", ex); }
        }

        /// <summary>
        /// issue #24: adds one 40*s square chrome anchor (the gear / the round button) to `rects`,
        /// clipped to the window. A square that a very small window clipped away entirely is skipped —
        /// the other corner, or the explicit empty region, keeps the result fail-closed.
        /// </summary>
        private static void AddCornerRegion(List<Rectangle> rects, Rectangle clip, double x, double y, double scale)
        {
            double size = 40 * scale;
            if (size < 1) size = 1;
            Rectangle rect = Rectangle.Round(new RectangleF((float)x, (float)y, (float)size, (float)size));
            rect.Intersect(clip);
            if (rect.Width > 0 && rect.Height > 0) rects.Add(rect);
        }

        /// <summary>
        /// issue #24: keeps WS_EX_TRANSPARENT on the *main* window in sync with passthrough.
        /// A layered window with WS_EX_TRANSPARENT is skipped by hit testing altogether, so even if the
        /// catcher had no region (or was not raised yet) a click over an empty area goes to whatever is
        /// underneath instead of being eaten by this always-on-top player window. The page's chrome is
        /// still clickable: the catcher window (a separate HWND, not transparent) takes those clicks
        /// and forwards them into the WebView2 input child with SendMessage, which never consults the
        /// main window's hit test. Style writes copy ApplyTransparencyVisual's Get/SetWindowLongPtr +
        /// SetWindowPos(SWP_FRAMECHANGED) shape.
        /// </summary>
        private void ApplyMainWindowHitTestStyle(bool transparent)
        {
            if (!IsHandleCreated) return;
            try
            {
                IntPtr hwnd = Handle;
                long style = GetWindowLongPtr(hwnd, GWL_EXSTYLE).ToInt64();
                bool has = (style & WS_EX_TRANSPARENT) != 0;
                if (transparent == has) return;
                long next = transparent ? (style | WS_EX_TRANSPARENT) : (style & ~(long)WS_EX_TRANSPARENT);
                SetWindowLongPtr(hwnd, GWL_EXSTYLE, new IntPtr(next));
                SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
                log.Log("info", "window hit-test transparent=" + (transparent ? "on" : "off"));
            }
            catch (Exception ex) { log.Error("window-hittest", ex); }
        }

        /// <summary>Catcher drag bookkeeping: expand to the whole window while a button is held.</summary>
        private void OnCatcherDragStateChanged(bool dragging)
        {
            try
            {
                if (catcherDragActive == dragging) return;
                catcherDragActive = dragging;
                // Every click inside the passthrough hot zones raises on+off, so this is `debug`:
                // at `info` a single click wrote two lines and a session log filled with
                // "catcher drag=on/off" (104 of them in one real run) instead of actual problems.
                log.Log("debug", "transparency mouse=catcher drag=" + (dragging ? "on" : "off"));
                ApplyInputCatcherRegion();
            }
            catch (Exception ex) { log.Error("transparency-mouse", ex); }
        }
        private void SyncPageTransparency(bool on)
        {
            try
            {
                if (webView == null || webView.CoreWebView2 == null) return;
                webView.CoreWebView2.ExecuteScriptAsync(
                    "window.__spwFoliaSetTransparent && window.__spwFoliaSetTransparent(" + (on ? "true" : "false") + ");");
            }
            catch (Exception ex) { log.Error("transparency-sync-page", ex); }
        }

        // ------------------------------------------------------------ task-9: window geometry/DPI

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            ApplyWindowGeometry("handle-created");
            // v0.4.0: when the persisted settings asked for a transparent player page, key the window
            // in the same message that creates it (see SetTransparency's handle-less path), so the first
            // presented frame is transparent instead of an opaque key-colour surface.
            if (pendingTransparencyApply)
            {
                pendingTransparencyApply = false;
                try
                {
                    ApplyTransparencyVisual(transparencyTarget);
                    transparencyActive = transparencyTarget;
                    if (transparencyActive) ShowInputCatcher();
                }
                catch (Exception ex) { log.Error("transparency", ex); }
            }
            // issue #24: a recreated handle starts without WS_EX_TRANSPARENT, exactly like it starts
            // without the layered style — restore it from the live passthrough state, and re-assert the
            // catcher region so the window is never briefly a full-window click sink.
            ApplyMainWindowHitTestStyle(mousePassthrough);
            ApplyInputCatcherRegion();
            EnsureTransparencyHotkey();
            // v0.4.8: the opening animation is Folia's own page splash, shown for every Folia open
            // (not only transparency sessions). Arming the clock as early as the handle exists keeps
            // the shortest-visible window honest: the page installs the splash while parsing, so by
            // the time this runs it is already on screen.
            ShowSplashIfNeeded();
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            if (!geometryApplied) ApplyWindowGeometry("shown");
            SyncWebViewBounds("shown");
            // v0.4.8: in an opaque session the player is shown after the page splash was installed;
            // TickSplash only needs the elapsed clock, but running it here closes the gap between the
            // window becoming visible and the first 60 Hz tick.
            TickSplash();
        }

        protected override void OnActivated(EventArgs e)
        {
            base.OnActivated(e);
            // v0.4.8: nothing to do for the splash — it is a page element inside the player window,
            // so activation re-ordering cannot cover it (the old WinForms veil was a second topmost
            // window and had to be re-raised here).
        }

        protected override void OnDpiChanged(DpiChangedEventArgs e)
        {
            base.OnDpiChanged(e);
            log.Log("info", "dpi-changed old=" + e.DeviceDpiOld + " new=" + e.DeviceDpiNew
                + " suggested=" + e.SuggestedRectangle.Width + "x" + e.SuggestedRectangle.Height
                + " dragging=" + dragging);
            // While Alt+drag crosses monitors Windows owns the geometry; re-applying our fullscreen
            // rectangle here would fight the move loop. The post-drag snap re-applies it.
            if (!dragging) ApplyWindowGeometry("dpi-changed");
            SyncWebViewBounds("dpi-changed");
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            SyncWebViewBounds("resize");
        }

        /// <summary>
        /// Applies the requested window mode using live monitor metrics. A fullscreen request that
        /// resolves to something implausibly small (the reported plugin-spawned "8x6" viewport case)
        /// falls back to the monitor work area / default window size instead of showing a sliver.
        ///
        /// Multi-monitor: the monitor is the one hosting the SPW window that spawned this helper
        /// (resolved from the parent PID), not the system primary. Once the user has dragged the
        /// window (Alt+drag), later geometry passes - DPI change, tiny-viewport recovery - keep the
        /// monitor the window is on instead of pulling it back to SPW.
        /// </summary>
        private void ApplyWindowGeometry(string reason)
        {
            try
            {
                Screen monitor = userMoved
                    ? Screen.FromRectangle(Bounds)
                    : MonitorSupport.ScreenForProcess(DpiSupport.ParentProcessId());
                if (monitor == null) monitor = Screen.PrimaryScreen;
                if (monitor == null) return;
                Rectangle mon = monitor.Bounds;
                Rectangle work = monitor.WorkingArea;
                Rectangle target;
                if (args.Fullscreen)
                {
                    target = mon;
                    if (target.Width < mon.Width / 2 || target.Height < mon.Height / 2
                        || target.Width < 320 || target.Height < 240)
                    {
                        log.Log("warn", "geometry-fallback reason=" + reason
                            + " requested=" + target.Width + "x" + target.Height
                            + " screen=" + mon.Width + "x" + mon.Height);
                        int fw = Math.Min(work.Width, 1600);
                        int fh = Math.Min(work.Height, 900);
                        target = new Rectangle(work.X + (work.Width - fw) / 2, work.Y + (work.Height - fh) / 2, fw, fh);
                    }
                }
                else
                {
                    int w = Math.Min(Math.Max(64, args.WindowWidth), work.Width);
                    int h = Math.Min(Math.Max(64, args.WindowHeight), work.Height);
                    target = new Rectangle(work.X + (work.Width - w) / 2, work.Y + (work.Height - h) / 2, w, h);
                }
                Bounds = target;
                TopMost = args.TopMost;
                ShowInTaskbar = !args.Fullscreen;
                Cursor = Cursors.Default;
                geometryApplied = true;
                log.Log("info", "geometry reason=" + reason
                    + " mode=" + (args.Fullscreen ? "fullscreen" : "windowed")
                    + " bounds=" + Bounds.X + "," + Bounds.Y + " " + Bounds.Width + "x" + Bounds.Height
                    + " client=" + ClientSize.Width + "x" + ClientSize.Height
                    + " screen=" + mon.Width + "x" + mon.Height
                    + " screenAt=" + mon.X + "," + mon.Y
                    + " primary=" + (Screen.PrimaryScreen != null && Screen.PrimaryScreen.Bounds == mon ? "yes" : "no")
                    + " anchor=" + (userMoved ? "dragged" : "spw-window")
                    + " workarea=" + work.Width + "x" + work.Height
                    + " dpi=" + DpiValue()
                    + " winDpi=" + DpiSupport.DpiForWindow(Handle)
                    + " awareness=" + DpiSupport.DescribeAwareness());
                SyncWebViewBounds("geometry:" + reason);
                ApplyInputCatcherBounds();
                // issue #24: `TopMost = args.TopMost` above re-raises the player window, which drops
                // the catcher below it again (that is why geometry could re-break a working passthrough
                // session). Re-assert the catcher's z-order after every geometry pass.
                if (inputCatcher != null && inputCatcher.Visible) inputCatcher.RaiseAboveSiblings();
            }
            catch (Exception ex) { log.Error("geometry", ex); }
        }

        /// <summary>
        /// Alt+drag from the page: hand the window to Windows' native caption-move loop so it can be
        /// dragged to another monitor exactly like a normal window. The page posts
        /// <c>{"type":"windowDrag"}</c> on Alt+left-mouse-down (Shim.js); no JavaScript drag math and
        /// no per-monitor coordinate translation is needed.
        /// </summary>
        private void BeginWindowDrag()
        {
            if (!IsHandleCreated || closing) return;
            try
            {
                // Mark first: a DPI change fires mid-drag, and ApplyWindowGeometry must then keep the
                // monitor the window is being dragged to instead of re-anchoring to SPW's monitor.
                userMoved = true;
                dragging = true;
                log.Log("info", "window-drag start bounds=" + Bounds.X + "," + Bounds.Y
                    + " " + Bounds.Width + "x" + Bounds.Height);
                ReleaseCapture();
                SendMessage(Handle, WM_NCLBUTTONDOWN, (IntPtr)HTCAPTION, IntPtr.Zero);
            }
            catch (Exception ex) { log.Error("window-drag", ex); }
        }

        /// <summary>
        /// After a drag, a fullscreen window fills the monitor it was dropped on (same rule as the
        /// opening geometry, just anchored to the window instead of SPW).
        /// </summary>
        private void SnapToMonitorAfterMove()
        {
            dragging = false;
            if (closing || IsDisposed || !userMoved) return;
            try
            {
                Screen target = Screen.FromRectangle(Bounds);
                if (target == null) return;
                log.Log("info", "window-drag end bounds=" + Bounds.X + "," + Bounds.Y
                    + " " + Bounds.Width + "x" + Bounds.Height
                    + " screenAt=" + target.Bounds.X + "," + target.Bounds.Y
                    + " fullscreen=" + args.Fullscreen);
                if (!args.Fullscreen) return;
                if (Bounds == target.Bounds) return;
                Bounds = target.Bounds;
                SyncWebViewBounds("drag-snap");
                ApplyInputCatcherBounds();
                log.Log("info", "window-drag snap bounds=" + Bounds.X + "," + Bounds.Y
                    + " " + Bounds.Width + "x" + Bounds.Height);
            }
            catch (Exception ex) { log.Error("window-drag-snap", ex); }
        }

        /// <summary>
        /// Tracks physical cursor movement (the WebView2 child owns mouse input, so we poll the OS
        /// cursor position from the 15 ms host tick). Shows the pointer on movement and while the
        /// settings overlay is open; hides it after a short idle period in fullscreen for immersion.
        /// </summary>
        private void TrackCursor()
        {
            try
            {
                if (!args.Fullscreen)
                {
                    SetCursorVisible(true);
                    return;
                }
                if (transparencyActive && mousePassthrough)
                {
                    // operating the desktop underneath needs a visible pointer all the time
                    SetCursorVisible(true);
                    return;
                }
                Point pos = Cursor.Position;
                long now = clock.ElapsedMilliseconds;
                if (lastCursorMoveAt < 0 || pos != cursorPos)
                {
                    cursorPos = pos;
                    lastCursorMoveAt = now;
                }
                bool idle = now - lastCursorMoveAt >= CursorIdleMs;
                SetCursorVisible(settingsOverlayOpen || !idle);
            }
            catch (Exception ex) { log.Error("cursor-track", ex); }
        }

        private void ShowCursorNow()
        {
            try
            {
                lastCursorMoveAt = clock.ElapsedMilliseconds;
                SetCursorVisible(true);
            }
            catch (Exception) { }
        }

        private void SetCursorVisible(bool visible)
        {
            if (cursorVisible == visible) return;
            cursorVisible = visible;
            try
            {
                if (visible) Cursor.Show(); else Cursor.Hide();
                log.Log("info", "cursor " + (visible ? "show" : "hide")
                    + " overlay=" + (settingsOverlayOpen ? "open" : "closed")
                    + " idleMs=" + (clock.ElapsedMilliseconds - lastCursorMoveAt));
            }
            catch (Exception ex) { log.Error("cursor", ex); }
        }

        /// <summary>Keeps the WebView2 control exactly on the client rectangle after geometry/DPI changes.</summary>
        private void SyncWebViewBounds(string reason)
        {
            try
            {
                if (webView == null) return;
                Rectangle client = ClientRectangle;
                if (webView.Bounds != client) webView.Bounds = client;
                if (!layoutLogged)
                {
                    layoutLogged = true;
                    log.Log("info", "layout reason=" + reason
                        + " client=" + client.Width + "x" + client.Height
                        + " webview=" + webView.Bounds.Width + "x" + webView.Bounds.Height);
                }
                ApplyRasterizationScale(reason);
            }
            catch (Exception ex) { log.Error("layout", ex); }
        }

        /// <summary>
        /// Pins WebView2's rasterization scale to the window's real monitor DPI.
        ///
        /// docs/protocol.md §8 has always required this ("宿主按目标屏 DPI 设置 WebView2
        /// `RasterizationScale`/`Bounds`，避免模糊"), but only `Bounds` was ever set. Without an
        /// explicit scale WebView2 derives one from the *initial* window size, and a fullscreen
        /// borderless Form is resized in `OnHandleCreated`/`ApplyWindowGeometry` before the controller
        /// exists — so the page ended up rendered at a 1.0 device-pixel ratio on a 173-DPI monitor:
        /// `page-viewport w=1776 h=1110 dpr=1 client=3200x2000` (the real log). The whole Folia canvas
        /// was drawn at 1776x1110 and stretched over 3200x2000, i.e. visibly soft.
        ///
        /// The controller exposes `RasterizationScale` directly; the WinForms wrapper keeps it in a
        /// private `_coreWebView2Controller` field and does not surface it, so read it reflectively.
        /// Every failure path is non-fatal: a missing controller simply keeps the previous scale.
        /// </summary>
        private void ApplyRasterizationScale(string reason)
        {
            try
            {
                if (webView == null) return;
                object controller = webViewControllerField == null ? null : webViewControllerField.GetValue(webView);
                if (controller == null)
                {
                    log.Log("debug", "webview-scale skip reason=no-controller at=" + reason);
                    return;
                }
                double target = MonitorScale();
                if (target <= 0.5 || target > 4.0)
                {
                    log.Log("warn", "webview-scale skip reason=bad-target target=" + JsonUtil.Num(target));
                    return;
                }
                PropertyInfo scaleProperty = controller.GetType().GetProperty("RasterizationScale");
                if (scaleProperty == null)
                {
                    log.Log("warn", "webview-scale skip reason=no-property type=" + controller.GetType().Name);
                    return;
                }
                object current = scaleProperty.GetValue(controller, null);
                double currentScale = current == null ? 0 : Convert.ToDouble(current, Inv);
                if (Math.Abs(currentScale - target) < 0.001)
                {
                    log.Log("info", "webview scale=" + JsonUtil.Num(target) + " unchanged reason=" + reason);
                    return;
                }
                scaleProperty.SetValue(controller, target, null);
                log.Log("info", "webview scale=" + JsonUtil.Num(target)
                    + " was=" + JsonUtil.Num(currentScale)
                    + " reason=" + reason
                    + " winDpi=" + DpiSupport.DpiForWindow(Handle)
                    + " deviceDpi=" + DpiValue());
            }
            catch (Exception ex) { log.Error("webview-scale", ex); }
        }

        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            if (!geometryApplied) ApplyWindowGeometry("load");
            Screen host = MonitorSupport.ScreenForProcess(DpiSupport.ParentProcessId());
            if (host == null) host = Screen.PrimaryScreen;
            Rectangle mon = host != null ? host.Bounds : Rectangle.Empty;
            Rectangle work = host != null ? host.WorkingArea : Rectangle.Empty;
            log.Log("info", "host-start pid=" + Process.GetCurrentProcess().Id
                + " parentPid=" + DpiSupport.ParentProcessId()
                + " fullscreen=" + args.Fullscreen
                + " window=" + Bounds.X + "," + Bounds.Y + " " + Bounds.Width + "x" + Bounds.Height
                + " client=" + ClientSize.Width + "x" + ClientSize.Height
                + " dpi=" + DpiValue()
                + " winDpi=" + DpiSupport.DpiForWindow(Handle)
                + " awareness=" + DpiSupport.DescribeAwareness()
                + " screen=" + mon.Width + "x" + mon.Height
                + " workarea=" + work.Width + "x" + work.Height
                + " audio=" + audio.Name);
            StartStdinReader();
            timer.Start();
            InitializeWebViewAsync();
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            // v0.1.11: mark the teardown first. `closing` makes PostToPage / CloseWith / stdin handlers
            // no-ops, so no background thread can start a new WebView2 call while it is being disposed
            // (that race is a native-crash candidate: the other device saw the process die with
            // -805306369 / 0xCFFFFFFF during teardown, without reaching the host-exit log line).
            closing = true;
            try { ShowCursorNow(); } catch (Exception) { }
            timer.Stop();
            // issue #22 (3): SetThreadExecutionState is thread state, so the clear must run on the same
            // (UI) thread that set it. ES_CONTINUOUS alone restores the normal power policy; the process
            // exiting also clears it, this just makes the intent explicit and immediate.
            try { if (keepAwakeOn) { keepAwakeOn = false; SetThreadExecutionState(ES_CONTINUOUS); } }
            catch (Exception ex) { log.Error("keep-awake", ex); }
            exitTimer.Stop();
            if (transparencyHotkeyRegistered)
            {
                UnregisterHotKey(Handle, TransparencyHotkeyId);
                transparencyHotkeyRegistered = false;
            }
            try { DisposeInputCatcher(); } catch (Exception) { }
            try { DisposeSplash(); } catch (Exception) { }

            SendClosed();
            log.Log("info", "host-exit code=" + exitCode + " reason=" + closeReason
                + " framesPosted=" + totalFramesPosted
                + " statesReceived=" + Interlocked.Read(ref stateCount)
                + " lastFps=" + JsonUtil.Num(lastFps)
                + " dropped=" + log.DroppedLines()
                + " modsServed=" + Interlocked.Read(ref modsServed)
                + " modsMisses=" + Interlocked.Read(ref modsMisses)
                + " modsDropped=" + Interlocked.Read(ref modsDropped)
                + " modActions=" + Interlocked.Read(ref modActionsForwarded)
                + " modActionsDropped=" + Interlocked.Read(ref modActionsDropped)
                + " atMs=" + clock.ElapsedMilliseconds);
            try { if (webView != null) webView.Dispose(); } catch (Exception ex) { log.Error("webview-dispose", ex); }
            try { audio.Dispose(); } catch (Exception ex) { log.Error("audio-dispose", ex); }
            base.OnFormClosing(e);
        }

        protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
        {
            ShowCursorNow();
            if (keyData == Keys.Escape && args.EscapeCloses)
            {
                CloseWith("user", 0);
                return true;
            }
            return base.ProcessCmdKey(ref msg, keyData);
        }

        // ---------------------------------------------------------------- webview bring-up

        private async void InitializeWebViewAsync()
        {
            try
            {
                string runtime = null;
                try { runtime = CoreWebView2Environment.GetAvailableBrowserVersionString(); }
                catch (Exception ex)
                {
                    log.Log("error", "WebView2 Runtime not found: " + ex.GetType().Name + ": " + ex.Message);
                    Stop(3);
                    return;
                }
                log.Log("info", "webview2 runtime=" + runtime);

                string userData = args.UserDataDir;
                if (string.IsNullOrEmpty(userData))
                {
                    userData = Path.Combine(
                        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "spw-folia"),
                        "webview");
                }
                Directory.CreateDirectory(userData);
                string browserArgs = "--autoplay-policy=no-user-gesture-required "
                    + "--disable-background-timer-throttling --disable-renderer-backgrounding "
                    + "--disable-backgrounding-occluded-windows --disable-features=CalculateNativeWinOcclusion";
                if (args.ForceDsf > 0)
                {
                    browserArgs += " --force-device-scale-factor=" + args.ForceDsf.ToString(Inv);
                }
                CoreWebView2EnvironmentOptions options = new CoreWebView2EnvironmentOptions(browserArgs);
                CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, userData, options);
                await webView.EnsureCoreWebView2Async(env);
                if (webView.CoreWebView2 == null)
                {
                    log.Log("error", "CoreWebView2 is null after EnsureCoreWebView2Async");
                    Stop(1);
                    return;
                }
                CoreWebView2 core = webView.CoreWebView2;
                CoreWebView2Settings settings = core.Settings;
                settings.AreDefaultContextMenusEnabled = false;
                settings.AreDevToolsEnabled = args.DevTools;
                settings.IsStatusBarEnabled = false;
                settings.IsZoomControlEnabled = false;
                settings.IsSwipeNavigationEnabled = false;
                settings.AreBrowserAcceleratorKeysEnabled = args.DevTools;
                settings.IsScriptEnabled = true;

                if (!string.IsNullOrEmpty(args.Bundle))
                {
                    core.SetVirtualHostNameToFolderMapping(Program.BundleHost, args.Bundle, CoreWebView2HostResourceAccessKind.Allow);
                }
                if (!string.IsNullOrEmpty(args.AssetsDir))
                {
                    string assets = Path.GetFullPath(args.AssetsDir);
                    Directory.CreateDirectory(assets);
                    core.SetVirtualHostNameToFolderMapping(Program.AssetsHost, assets, CoreWebView2HostResourceAccessKind.Allow);
                }
                if (!string.IsNullOrEmpty(args.SettingsDir) && Directory.Exists(args.SettingsDir))
                {
                    core.SetVirtualHostNameToFolderMapping(Program.SettingsHost, Path.GetFullPath(args.SettingsDir), CoreWebView2HostResourceAccessKind.Allow);
                }

                // issue #23: mod files live outside the static bundle mapping (the plugin owns
                // <pluginPath>/mods and it changes at runtime), so they are served by a request
                // interceptor.
                //
                // They are NOT served under the bundle host, and that is measured, not stylistic:
                // SetVirtualHostNameToFolderMapping takes PRECEDENCE over WebResourceRequested for
                // its host, so every request under https://spw-folia.local/ (including /__mods/…)
                // is answered by the folder mapping and the handler never runs — the page then sees
                // "Failed to fetch dynamically imported module", exactly like a missing file. So the
                // mods get their own UNMAPPED virtual host; the handler answers it with
                // Access-Control-Allow-Origin, and a cross-origin `import()` of a mod entry then
                // works (measured: default export resolves to a function).
                MountModsInterceptor(core);

                // 旧版残留的 Service Worker 必须在这里清掉，而不是等页面脚本去清。
                //
                // v0.1–v0.3 的本地安装直接把 Folia 原始 dist 拷进 web/，那份 bundle 注册了 PWA
                // service worker（sw.js）。用户的 WebView2 配置目录（%LOCALAPPDATA%\spw-folia\webview）
                // 是按插件安装目录之外的固定路径复用的，所以升级到 v0.4+（不再分发 sw.js）之后，
                // 那条 SW 注册仍然留在 profile 里并继续控制 https://spw-folia.local/：
                // 它的 NavigationRoute 会把任何导航（包括预览 iframe 的 /preview.html）重新导回
                // index.html —— 预览框里跑的是 OBS 页、拿不到子帧垫片，于是永远收不到 ready，
                // 4 秒后回退成静态图（现象就是“预览框不显示/显示不全”）。
                //
                // Shim.js 里的清理只能对**已经加载完的页面**生效：它在新页面加载后才执行，而
                // 那次 /preview.html 的导航已经被旧 SW 劫持了。所以必须在这一步、页面第一次
                // 导航之前清，并且要等清理真正完成（ClearBrowsingDataAsync 返回）再 Navigate。
                await PurgeStaleServiceWorkersAsync(core);

                core.WebMessageReceived += OnWebMessageReceived;
                core.NavigationCompleted += OnNavigationCompleted;
                core.ProcessFailed += OnProcessFailed;
                // issue #12 增加日志功能: with --verbose-log the host records navigation transitions.
                // (The page's own console is mirrored by Shim.js, which has no SDK-version dependency:
                // `CoreWebView2.ConsoleMessageReceived` does not exist in the bundled WebView2 SDK.)
                if (args.VerboseLog)
                {
                    try
                    {
                        core.NavigationStarting += delegate(object s, CoreWebView2NavigationStartingEventArgs ev)
                        {
                            log.Log("verbose", "nav-start uri=" + (ev != null ? ev.Uri : "?")
                                + " redirect=" + (ev != null && ev.IsRedirected ? "yes" : "no"));
                        };
                    }
                    catch (Exception ex) { log.Error("verbose-hooks", ex); }
                }

                // v0.4.10: no frame-rate script any more — the 配置 page option is gone and the host
                // always runs uncapped. Shim.js still clears any `visualizer_frame_rate` value left in
                // localStorage by an older build, so an upgrade cannot keep throttling silently.
                await core.AddScriptToExecuteOnDocumentCreatedAsync(Program.ShimScript());
                if (!args.NoOverlay && string.IsNullOrEmpty(args.SettingsDir))
                {
                    // Placeholder settings HUD (replaced by the real settings UI bundle once available).
                    await core.AddScriptToExecuteOnDocumentCreatedAsync(Program.OverlayScript());
                }
                if (!string.IsNullOrEmpty(args.SettingsDir) && !string.IsNullOrEmpty(args.SettingsEntry))
                {
                    // Cache-buster: the settings UI is served from a stable virtual host URL, so without a
                    // version query WebView2's HTTP disk cache can keep serving a stale settings-ui.js
                    // after a plugin upgrade. Tie the URL to the plugin version (protocol hello.bundleVersion).
                    string bundleVersion = string.IsNullOrEmpty(args.BundleVersion) ? "dev" : args.BundleVersion;
                    // v0.4.0: when the settings island lives inside the bundle (always true for the packaged
                    // plugin) serve it from the bundle host instead of the separate settings host. The island
                    // and the Folia page then share one origin, so the staging dedupe can point duplicated
                    // style images at the absolute /assets/<name> URL (see packaging/tools/stage-web.mjs).
                    string entryUrl;
                    string settingsFull = Path.GetFullPath(args.SettingsDir);
                    string bundleFull = string.IsNullOrEmpty(args.Bundle) ? null : Path.GetFullPath(args.Bundle);
                    bool settingsInsideBundle = !string.IsNullOrEmpty(bundleFull)
                        && settingsFull.StartsWith(bundleFull + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
                    if (settingsInsideBundle)
                    {
                        string rel = settingsFull.Substring(bundleFull.Length + 1);
                        entryUrl = "https://" + Program.BundleHost + "/" + EncodeBundleRelativePath(rel) + "/"
                            + Uri.EscapeDataString(args.SettingsEntry) + "?v=" + Uri.EscapeDataString(bundleVersion);
                    }
                    else
                    {
                        // External --settings-dir: keep the dedicated settings host (fresh origin, no shared
                        // /assets tree), which is only used by custom dev setups.
                        entryUrl = "https://" + Program.SettingsHost + "/" + Uri.EscapeDataString(args.SettingsEntry) + "?v=" + Uri.EscapeDataString(bundleVersion);
                    }
                    // Iframe guard: AddScriptToExecuteOnDocumentCreated runs in every frame, so without
                    // the top-window check the settings UI would mount a second time inside the live
                    // preview iframe (double overlay / React-root conflict).
                    string inject = "(function(){if(window.top!==window)return;var s=document.createElement('script');s.type='module';s.src='"
                        + JsonUtil.Escape(entryUrl)
                        + "';document.head?document.head.appendChild(s):document.addEventListener('DOMContentLoaded',function(){document.head.appendChild(s)});})();";
                    log.Log("info", "settings-inject url=" + entryUrl);
                    await core.AddScriptToExecuteOnDocumentCreatedAsync(inject);
                }

                webviewReady = true;
                currentUrl = ResolveUrl();
                log.Log("info", "webview-ready url=" + currentUrl + " shim=" + Encoding.UTF8.GetByteCount(Program.ShimScript()) + "B");
                core.Navigate(currentUrl);
            }
            catch (Exception ex)
            {
                log.Error("webview-init", ex);
                Stop(1);
            }
        }

        private static string EncodeBundleRelativePath(string rel)
        {
            string[] parts = rel.Split('/', '\\');
            for (int i = 0; i < parts.Length; i++) parts[i] = Uri.EscapeDataString(parts[i]);
            return string.Join("/", parts);
        }

        // ------------------------------------------------------------- issue #23: /__mods/ (mods root)

        /// <summary>The URL prefix mod files are served under; same origin as the page.</summary>
        private const string ModsUrlPrefix = "/__mods/";

        /// <summary>
        /// issue #23: serves `--mods-dir` under `https://spw-folia.local/__mods/&lt;modId&gt;/&lt;file&gt;`.
        ///
        /// Why an interceptor instead of SetVirtualHostNameToFolderMapping: that mapping is static
        /// (one folder, fixed at bring-up), while the mods root is owned by the plugin and appears,
        /// grows and shrinks at runtime. And the files must be SAME ORIGIN with the page — a second
        /// virtual host makes `import()` and `fetch()` fail outright (FEASIBILITY §2), and a mod entry
        /// can only be imported as a module.
        ///
        /// The filter is only installed when a usable mods root was passed: with no root the page's
        /// `/__mods/...` requests fall through to the normal bundle handler and 404 on their own.
        /// </summary>
        private void MountModsInterceptor(CoreWebView2 core)
        {
            try
            {
                if (string.IsNullOrEmpty(args.ModsDir))
                {
                    log.Log("info", "mods-dir none (mod files are not served)");
                    return;
                }
                Directory.CreateDirectory(args.ModsDir); // first run: the plugin may not have made it yet
                // Only the /__mods/ prefix on the BUNDLE host is filtered even though it can never be
                // answered (see the note at the call site): keeping the filter costs nothing, and it
                // documents the contract for a runtime where mapping precedence may differ.
                core.AddWebResourceRequestedFilter("https://" + Program.BundleHost + ModsUrlPrefix + "*",
                    CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
                // The host that actually answers. Must be UNMAPPED and every source kind must be
                // requested: the 2-argument overload defaults to Document (top-level navigation only),
                // which never matches a module import or a fetch.
                core.AddWebResourceRequestedFilter("https://" + Program.ModsHost + "/*",
                    CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
                core.WebResourceRequested += OnModsWebResourceRequested;
                modsRoot = args.ModsDir;
                log.Log("info", "mods-serve root=" + modsRoot + " host=https://" + Program.ModsHost + "/");
            }
            catch (Exception ex) { log.Error("mods-serve", ex); }
        }

        /// <summary>
        /// Answers one intercepted request. Runs on the UI thread (WebView2 requirement); a throw here
        /// would surface as a failed request in the page, so everything is wrapped and failures become
        /// an explicit 404/500 response instead of an exception escaping into the event pump.
        /// </summary>
        private void OnModsWebResourceRequested(object sender, CoreWebView2WebResourceRequestedEventArgs e)
        {
            try
            {
                CoreWebView2 core = webView == null ? null : webView.CoreWebView2;
                if (core == null || core.Environment == null)
                {
                    // No environment means there is no way to build a response; say so, because an
                    // unhandled request surfaces only as "Failed to fetch dynamically imported
                    // module" in the page and looks exactly like a missing file.
                    log.Log("warn", "mods-serve no-environment");
                    return;
                }
                CoreWebView2Environment env = core.Environment;
                string uri = e.Request == null ? null : e.Request.Uri;
                string method = e.Request == null ? null : e.Request.Method;
                if (args.VerboseLog) log.Log("verbose", "mods-serve hit method=" + (method ?? "?") + " uri=" + LogUri(uri));

                // Read-only surface: a mod file is fetched/imported, never uploaded.
                if (!string.Equals(method, "GET", StringComparison.OrdinalIgnoreCase))
                {
                    modsDropped++;
                    e.Response = TextResponse(env, 405, "Method Not Allowed", "method-not-allowed");
                    log.Log("warn", "mods-serve method=" + (method ?? "?") + " rejected uri=" + LogUri(uri));
                    return;
                }

                string rel = ModsRelativePath(uri);
                if (rel == null)
                {
                    modsDropped++;
                    e.Response = TextResponse(env, 404, "Not Found", "bad-path");
                    log.Log("warn", "mods-serve bad-path uri=" + LogUri(uri));
                    return;
                }

                string full = ResolveModFile(modsRoot, rel);
                if (full == null)
                {
                    // Traversal, rooted path, or an unnormalisable segment. This is the security
                    // boundary the acceptance criterion checks with /__mods/../../index.html.
                    modsDropped++;
                    e.Response = TextResponse(env, 404, "Not Found", "path-traversal");
                    log.Log("warn", "mods-serve traversal uri=" + LogUri(uri) + " rel=" + rel);
                    return;
                }
                if (!File.Exists(full))
                {
                    modsMisses++;
                    e.Response = TextResponse(env, 404, "Not Found", "missing");
                    return;
                }

                byte[] bytes = File.ReadAllBytes(full);
                string contentType = ModContentType(full);
                MemoryStream stream = new MemoryStream(bytes, false);
                // CORS is not decoration here. Mod files are served from their own virtual host
                // (SetVirtualHostNameToFolderMapping on the bundle host takes precedence over this
                // handler, so /__mods/ under it would never be intercepted), which makes every mod
                // request CROSS-ORIGIN from the page. Without ACAO the browser refuses the dynamic
                // import outright — measured as "Failed to fetch dynamically imported module", the
                // same message a missing file produces.
                e.Response = env.CreateWebResourceResponse(stream, 200, "OK",
                    "Content-Type: " + contentType + "\r\n"
                    + "Access-Control-Allow-Origin: *\r\n"
                    + "Cross-Origin-Resource-Policy: cross-origin\r\n"
                    + "Cache-Control: no-cache\r\n");
                modsServed++;
                // Per-file lines would flood the log on a big mod; report the count at exit instead.
                if (args.VerboseLog) log.Log("verbose", "mods-serve 200 rel=" + rel + " bytes=" + bytes.Length + " type=" + contentType);
            }
            catch (Exception ex)
            {
                try
                {
                    CoreWebView2 c2 = webView == null ? null : webView.CoreWebView2;
                    if (c2 != null && c2.Environment != null)
                    {
                        e.Response = TextResponse(c2.Environment, 500, "Internal Server Error", "serve-failed");
                    }
                }
                catch (Exception) { }
                log.Error("mods-serve", ex);
            }
        }

        /// <summary>
        /// `/__mods/a/b.mjs` -> `a/b.mjs`, or null when the URI does not carry the prefix / is not a
        /// syntactically usable path. Percent-decoding happens here, BEFORE normalisation, so an
        /// encoded `..` (`%2e%2e`) is caught by the traversal check rather than slipping through as a
        /// literal directory name.
        /// </summary>
        private static string ModsRelativePath(string uri)
        {
            if (string.IsNullOrEmpty(uri)) return null;
            Uri parsed;
            if (!Uri.TryCreate(uri, UriKind.Absolute, out parsed)) return null;
            // Two URL shapes are understood, because the serving host is a deployment detail while the
            // acceptance contract is about traversal: the dedicated (unmapped) mods host uses the path
            // as-is, and the bundle host uses the /__mods/ prefix.
            if (string.Equals(parsed.Host, Program.ModsHost, StringComparison.OrdinalIgnoreCase))
            {
                string direct = parsed.AbsolutePath;
                if (!string.IsNullOrEmpty(direct) && direct.Length > 1) direct = direct.Substring(1);
                if (string.IsNullOrEmpty(direct)) return null;
                try { return Uri.UnescapeDataString(direct); }
                catch (Exception) { return null; }
            }
            string path = parsed.AbsolutePath; // already percent-decoded once by Uri for the path part
            if (path == null || !path.StartsWith(ModsUrlPrefix, StringComparison.Ordinal)) return null;
            string rest = path.Substring(ModsUrlPrefix.Length);
            // A second decode: `Uri.AbsolutePath` keeps %2e%2e escaped in some parser versions.
            try { rest = Uri.UnescapeDataString(rest); }
            catch (Exception) { return null; }
            if (rest.Length == 0) return null;
            // Query/fragment never reach here (AbsolutePath strips them), but a raw `?` inside the
            // decoded text would be a malformed name; reject anything with control chars or NUL.
            for (int i = 0; i < rest.Length; i++)
            {
                char ch = rest[i];
                if (ch < 0x20 || ch == '\u007f') return null;
            }
            return rest;
        }

        /// <summary>
        /// Maps a relative mod path onto the mods root, or null when it escapes. Two independent
        /// guards: reject any segment that is `..`/`.` or rooted, then require the fully normalised
        /// path to still live under the (itself normalised) root.
        /// </summary>
        private static string ResolveModFile(string root, string rel)
        {
            if (string.IsNullOrEmpty(root) || string.IsNullOrEmpty(rel)) return null;
            string normalRoot = Path.GetFullPath(root);
            if (!normalRoot.EndsWith(Path.DirectorySeparatorChar.ToString(), StringComparison.Ordinal))
            {
                normalRoot += Path.DirectorySeparatorChar;
            }
            string[] segments = rel.Replace('\\', '/').Split('/');
            for (int i = 0; i < segments.Length; i++)
            {
                string seg = segments[i];
                if (seg.Length == 0) return null;                    // `//` in the path
                if (seg == "." || seg == "..") return null;
                // A drive-qualified or rooted segment (C:, \; UNC) can never be a mod file name.
                if (seg.IndexOf(':') >= 0) return null;
            }
            string candidate;
            try { candidate = Path.GetFullPath(Path.Combine(normalRoot, rel.Replace('/', Path.DirectorySeparatorChar))); }
            catch (Exception) { return null; }
            // GetFullPath resolves `..`; the prefix test is what actually proves containment.
            if (!candidate.StartsWith(normalRoot, StringComparison.OrdinalIgnoreCase)) return null;
            return candidate;
        }

        /// <summary>
        /// Content types the page needs to be exactly right: `import()` is refused unless the response
        /// is a JavaScript MIME type (the module loader does not sniff), and images must not be
        /// octet-stream or the <img> previews fail.
        /// </summary>
        private static string ModContentType(string full)
        {
            string ext = Path.GetExtension(full);
            if (ext == null) return "application/octet-stream";
            switch (ext.ToLowerInvariant())
            {
                case ".mjs":
                case ".js": return "text/javascript; charset=utf-8";
                case ".json": return "application/json; charset=utf-8";
                case ".map": return "application/json; charset=utf-8";
                case ".jpg":
                case ".jpeg": return "image/jpeg";
                case ".png": return "image/png";
                case ".webp": return "image/webp";
                case ".gif": return "image/gif";
                case ".svg": return "image/svg+xml";
                case ".css": return "text/css; charset=utf-8";
                case ".html":
                case ".htm": return "text/html; charset=utf-8";
                case ".txt":
                case ".md": return "text/plain; charset=utf-8";
                case ".woff": return "font/woff";
                case ".woff2": return "font/woff2";
                case ".ttf": return "font/ttf";
                case ".otf": return "font/otf";
                case ".mp3": return "audio/mpeg";
                case ".ogg": return "audio/ogg";
                case ".wav": return "audio/wav";
                case ".mp4": return "video/mp4";
                case ".webm": return "video/webm";
                default: return "application/octet-stream";
            }
        }

        /// <summary>
        /// Small plain-text response used for every refusal. CORS headers are included because the
        /// mods host is cross-origin to the page: without them a refusal is indistinguishable from a
        /// network failure ("Failed to fetch"), and the page could not even read the status code.
        /// </summary>
        private static CoreWebView2WebResourceResponse TextResponse(CoreWebView2Environment env, int status, string reason, string message)
        {
            byte[] body = Encoding.UTF8.GetBytes(message);
            return env.CreateWebResourceResponse(new MemoryStream(body, false), status, reason,
                "Content-Type: text/plain; charset=utf-8\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Cross-Origin-Resource-Policy: cross-origin\r\n"
                + "Cache-Control: no-store\r\n");
        }

        /// <summary>Log-safe URI: the path only (a mod path can carry a huge digest query).</summary>
        private static string LogUri(string uri)
        {
            if (string.IsNullOrEmpty(uri)) return "?";
            int q = uri.IndexOf('?');
            return q < 0 ? uri : uri.Substring(0, q);
        }

        private string ResolveUrl()
        {            if (args.DemoConfig && string.IsNullOrEmpty(args.DevUrl) && string.IsNullOrEmpty(args.Url) && !string.IsNullOrEmpty(args.Bundle))
            {
                return Program.WithSplashParam(Program.DefaultBundleUrl, SplashEnabled());
            }
            return Program.WithSplashParam(Program.BundleUrl(args.DevUrl ?? args.Url), SplashEnabled());
        }

        private void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            navDone = true;
            navDoneAt = clock.ElapsedMilliseconds;
            shotAtTick = navDoneAt + args.ShotAtMs;
            // The controller only exists once WebView2 has initialised, and every earlier geometry
            // pass ran before that — so the rasterization scale is pinned here, after the page is up.
            ApplyRasterizationScale("nav-done");
            log.Log(e.IsSuccess ? "info" : "error",
                "nav-done success=" + e.IsSuccess + " status=" + e.WebErrorStatus
                + " atMs=" + navDoneAt
                + " client=" + ClientSize.Width + "x" + ClientSize.Height
                + " dpi=" + DpiValue()
                + " winDpi=" + DpiSupport.DpiForWindow(Handle)
                + " awareness=" + DpiSupport.DescribeAwareness()
                + " url=" + currentUrl);
            if (!e.IsSuccess) return;

            // §2 ready: WebView2 + bundle are up, the plugin may start streaming state.
            log.WriteLine("{\"t\":\"ready\",\"protocol\":" + Program.ProtocolVersion
                + ",\"pid\":" + Process.GetCurrentProcess().Id
                + ",\"webviewVersion\":\"" + JsonUtil.Escape(CoreWebView2Environment.GetAvailableBrowserVersionString()) + "\""
                + ",\"bundle\":\"" + JsonUtil.Escape(args.Bundle ?? "") + "\""
                + ",\"startedAtMs\":" + clock.ElapsedMilliseconds + "}");

            SendHelloToPage();
            SendSettingsToPage();
            // Replay lyrics/track that arrived over stdin before the page was ready (protocol §1
            // allows them early; dropping them would leave the settings preview and page inputs empty).
            if (lastLyricsPayload != null) PostToPage(lastLyricsPayload);
            if (lastTrackPayload != null) PostToPage(lastTrackPayload);
            // v0.3.0: same replay for the queue snapshot (protocol §1 allows `queue` before the page).
            if (lastQueuePayload != null) PostToPage(lastQueuePayload);
            // issue #23: the plugin pushes `mods` early (right after hello); replay it here so a page
            // that came up late still receives the current list instead of an empty shelf.
            if (lastModsArray != null)
            {
                PostToPage("{\"type\":\"mods\",\"mods\":" + lastModsArray + "}");
                log.Log("info", "mods-replay count=" + CountJsonArrayItems(lastModsArray));
            }
            if (configDirty) SendConfigIfNeeded();
        }

        /// <summary>
        /// 清掉旧版本安装遗留在 WebView2 profile 里的 Service Worker / Cache Storage。
        ///
        /// 背景（v0.4.7 修复）：v0.1–v0.3 的本地安装把 Folia 原始 dist 直接拷进 web/，其中
        /// `sw.js` 是 PWA service worker；而 host 的 WebView2 profile 目录是固定的
        /// （%LOCALAPPDATA%\spw-folia\webview，与插件版本无关）。升级后 web/ 里不再分发 sw.js，
        /// 但旧注册仍在 profile 里，继续控制 https://spw-folia.local/ —— 它的 NavigationRoute
        /// 会把预览 iframe 的 /preview.html 导航重新导回 index.html，预览框于是拿不到子帧垫片
        /// （永远不 ready → 4 s 后回退静态图，表现为“预览框空白/显示不全”）。
        ///
        /// 必须在**第一次 Navigate 之前**完成：页面一旦加载，导航就已经被旧 SW 接管，页面里的
        /// 清理（Shim.js 里那段）只对后续加载有效。这里按 origin 精确清理，只动我们自己的虚拟
        /// 主机数据，不碰用户其他站点；清不掉也不算致命（记 warn 继续导航）。
        /// </summary>
        private async System.Threading.Tasks.Task PurgeStaleServiceWorkersAsync(CoreWebView2 core)
        {
            if (args.NoServiceWorkerPurge) return;
            try
            {
                CoreWebView2Profile profile = core.Profile;
                if (profile == null) { log.Log("warn", "sw-purge skipped: no profile"); return; }
                // ServiceWorkers | CacheStorage | DiskCache —— 只有这三类是我们自己的虚拟主机产物。
                // 不选 AllProfile：那会连设置（localStorage 里的 settings island 快照）一起清掉。
                CoreWebView2BrowsingDataKinds kinds =
                    CoreWebView2BrowsingDataKinds.ServiceWorkers
                    | CoreWebView2BrowsingDataKinds.CacheStorage
                    | CoreWebView2BrowsingDataKinds.DiskCache;
                System.Threading.Tasks.Task purge = profile.ClearBrowsingDataAsync(kinds);
                // 上限 3 s：清理只是“自愈”，不能把宿主启动拖死（冷 profile 上实测 < 200 ms）。
                System.Threading.Tasks.Task timeout = System.Threading.Tasks.Task.Delay(3000);
                System.Threading.Tasks.Task finished = await System.Threading.Tasks.Task.WhenAny(purge, timeout);
                if (finished == timeout)
                {
                    log.Log("warn", "sw-purge timeout (3s); navigating anyway");
                    return;
                }
                log.Log("info", "sw-purge done kinds=" + kinds);
            }
            catch (Exception ex)
            {
                // SDK 版本过老（没有 CoreWebView2Profile）或 profile 正在初始化：记一条日志即可，
                // 页面侧 Shim.js 的清理解释仍然会兜住“之后的加载”。
                log.Log("warn", "sw-purge unavailable: " + ex.GetType().Name + ": " + ex.Message);
            }
        }

        private int DpiValue()
        {
            try { return DeviceDpi; } catch (Exception) { return 0; }
        }

        private void OnProcessFailed(object sender, CoreWebView2ProcessFailedEventArgs e)
        {
            /* 崩溃取证：只记 kind/reason 不足以定位根因（真机连续两次 BrowserProcessExited /
             * reason=Unexpected，而崩溃前 fps 与内存都正常，说明不是 JS 层问题）。
             *
             * 补上三样能区分的证据：
             *  - `kind` 决定是谁死的：`BrowserProcessExited` 是整个浏览器进程（含 GPU 进程）没了，
             *    `RenderProcessExited` 只是渲染进程，`GpuProcessExited` 是 GPU 进程 —— 三者根因完全不同；
             *  - `ExitCode` 是原生退出码：0xC0000005 是访问违例、0x80000003 是断点、0xC0000409 是
             *    栈溢出/快速失败（Chromium 的 CHECK 失败常见），比 `Unexpected` 具体得多；
             *  - `ProcessDescription` 在 SDK 支持时给出崩溃进程的可读名（GPU / 渲染 / 实用程序）。
             *
             * 都用 try/catch 包住：这几个属性在老 SDK 上不存在，取证代码本身绝不能让日志路径抛异常。 */
            string detail = string.Empty;
            try
            {
                /* 只在 SDK 提供时才写；用反射读，避免把一个可选属性变成编译期依赖。 */
                System.Reflection.PropertyInfo exitProp = e.GetType().GetProperty("ExitCode");
                if (exitProp != null)
                {
                    object value = exitProp.GetValue(e, null);
                    if (value != null) detail += " exitCode=" + Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture);
                }
                System.Reflection.PropertyInfo descProp = e.GetType().GetProperty("ProcessDescription");
                if (descProp != null)
                {
                    object value = descProp.GetValue(e, null);
                    string text = value as string;
                    if (!string.IsNullOrEmpty(text)) detail += " process=" + text;
                }
            }
            catch (Exception)
            {
            }
            log.Log("error", "webview process-failed kind=" + e.ProcessFailedKind + " reason=" + e.Reason + detail);
            CloseWith("error", 1);
        }

        // ---------------------------------------------------------------- page -> host (§3.1)

        private void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            string raw = null;
            try { raw = e.WebMessageAsJson; } catch (Exception) { }
            if (string.IsNullOrEmpty(raw)) return;
            raw = raw.Trim();
            if (!raw.StartsWith("{", StringComparison.Ordinal)) return;

            Dictionary<string, object> msg = null;
            try { msg = json.DeserializeObject(raw) as Dictionary<string, object>; } catch (Exception) { }
            if (msg == null) return;
            string type = JsonUtil.GetString(msg, "type");

            if (type == "ready")
            {
                log.Log("info", "page-ready source=" + (JsonUtil.GetString(msg, "source") ?? "?"));
                // v0.4.10: the shim reports what it removed from localStorage (a cap left behind by an
                // older build). Logged so a run can prove an upgrade really lifted the cap.
                string cleared = JsonUtil.ExtractRawValue(raw, "frameRateCleared");
                if (!string.IsNullOrEmpty(cleared) && cleared != "null")
                {
                    log.Log("info", "legacy frame-rate cap cleared " + cleared);
                }
            }
            else if (type == "bridgeReady")
            {
                // Settings-UI bundle initialized: safe to ask it to open (first-run flow, --open-settings).
                if (args.OpenSettings && !settingsAutoOpened) OpenSettingsOnce();
                // v0.3.0: the settings UI mounts after navigation, so replay the cached queue snapshot
                // once more here; the PlaybackBar reads inputs.queue as its late-mount initial value.
                if (lastQueuePayload != null) PostToPage(lastQueuePayload);
                // NOTE (issue #23 配置页入口): this branch never runs. MEASURED 2026-11-15 — the settings
                // bundle emits `bridgeReady` only as a LOCAL event (its `emitLocally`, which fans out to
                // same-page listeners and never reaches `chrome.webview.postMessage`), so the host logs
                // no such message on a real start. Nothing new may be hung off it; the mod-market
                // replay lives in `DeliverPendingModMarket` (driven from OnTick on `navDone`).
            }
            else if (type == "settingsUI" || type == "ui-state")
            {
                // Settings UI reports open/close transitions so the host can keep the system cursor
                // visible while the overlay is open (protocol §7.5).
                string st = JsonUtil.GetString(msg, "state");
                if (st != null && st.Length > 0)
                {
                    settingsOverlayOpen = st == "open";
                    log.Log("info", "settings-ui state=" + st);
                    TrackCursor();
                }
            }
            else if (type == "settings")
            {
                string settingsValue = JsonUtil.ExtractRawValue(raw, "settings");
                if (settingsValue != null)
                {
                    settingsRaw = settingsValue;
                    ApplyTransparencyFromSettings();
                    log.WriteLine("{\"t\":\"settings\",\"settings\":" + settingsValue + "}");
                }
            }
            else if (type == "control")
            {
                // v0.3.0 playback bar (protocol §3.1 -> §2 `control`, see docs/playback-controls.md
                // §1/§3.2): the host only relays. Rename `type`->`t`, whitelist the action and emit the
                // action's protocol fields; no local playback semantics live here.
                string action = JsonUtil.GetString(msg, "action");
                if (action == "toggle" || action == "previous" || action == "next"
                    || action == "seek" || action == "shuffle" || action == "queue-play")
                {
                    StringBuilder sb = new StringBuilder(96);
                    sb.Append("{\"t\":\"control\",\"action\":\"").Append(JsonUtil.Escape(action)).Append('"');
                    if (action == "seek")
                    {
                        double positionMs = JsonUtil.GetDouble(msg, "positionMs", 0);
                        if (positionMs < 0) positionMs = 0;
                        sb.Append(",\"positionMs\":").Append(JsonUtil.Num(positionMs));
                    }
                    else if (action == "queue-play")
                    {
                        double index = JsonUtil.GetDouble(msg, "index", 0);
                        if (index < 0) index = 0;
                        sb.Append(",\"index\":").Append(JsonUtil.Num(index));
                        sb.Append(",\"random\":").Append(JsonUtil.GetBool(msg, "random", false) ? "true" : "false");
                    }
                    sb.Append('}');
                    log.WriteLine(sb.ToString());
                }
                else
                {
                    log.Log("warn", "control-drop action=" + (action ?? "?"));
                }
            }
            else if (type == "hitbox")
            {
                UpdateHitRegions(msg);
            }
            else if (type == "modAction")
            {
                // issue #23 (protocol §3.1 `modAction` -> §2 `modAction`): the page asks the plugin to
                // install/uninstall/enable/disable/open the folder. The host validates the shape and
                // relays; it never touches the mods directory itself (the plugin is the only writer).
                RelayModAction(msg);
            }
            else if (type == "windowDrag")
            {
                // Alt+drag on the visualizer (Shim.js) -> native move loop, so the window can be
                // dragged to another monitor and snaps to it on release.
                SafeBeginInvoke(delegate { BeginWindowDrag(); });
            }
            else if (type == "action")
            {
                string name = JsonUtil.GetString(msg, "name");
                log.WriteLine("{\"t\":\"action\",\"name\":\"" + JsonUtil.Escape(name ?? "") + "\"}");
                if (name == "close") CloseWith("user", 0);
                else if (name == "reload" && webviewReady) SafeBeginInvoke(delegate { try { webView.CoreWebView2.Reload(); } catch (Exception) { } });
                else if (name == "openDevTools" && webviewReady) SafeBeginInvoke(delegate { try { webView.CoreWebView2.OpenDevToolsWindow(); } catch (Exception) { } });
            }
            else if (type == "log")
            {
                log.WriteLine("{\"t\":\"log\",\"level\":\"" + JsonUtil.Escape(JsonUtil.GetString(msg, "level") ?? "info")
                    + "\",\"msg\":\"" + JsonUtil.Escape(JsonUtil.GetString(msg, "msg") ?? "") + "\"}");
            }
            else if (type == "splash")
            {
                // v0.4.8: page-side timeline of the opening splash (shown / hiding / removed). These
                // are the evidence lines an acceptance run checks: "did the wordmark appear, and was
                // it the page's own DOM element, not something this process painted".
                string splashState = JsonUtil.GetString(msg, "state") ?? "?";
                log.Log("info", "splash page-state=" + splashState
                    + " atMs=" + JsonUtil.Num(JsonUtil.GetDouble(msg, "atMs", 0)));
            }
            // v0.4.9 (M2): the real first painted frame, reported by Shim.js from its first rAF
            // callback. This used to be inferred from the first `fps` message, which is only sent once
            // a full 1 s window has elapsed — so it was ~850 ms late (measured 853-863 ms across
            // windowed/fullscreen runs) and the splash reveal gate that adds SplashFrameGraceMs on top
            // kept the opening splash up far longer than configured.
            if (type == "first-frame")
            {
                if (firstPageFrameAt == 0)
                {
                    firstPageFrameAt = clock.ElapsedMilliseconds;
                    log.Log("info", "page first-frame atMs=" + firstPageFrameAt);
                }
            }
            else if (type == "fps")
            {
                lastFps = JsonUtil.GetDouble(msg, "fps", lastFps);
                if (firstPageFrameAt == 0)
                {
                    // Fallback: an older page bundle (or a shim that failed to install) still reports
                    // fps. Late, but better than leaving the splash waiting for its fallback timeout.
                    firstPageFrameAt = clock.ElapsedMilliseconds;
                    log.Log("info", "page first-frame atMs=" + firstPageFrameAt + " source=fps-window");
                }
                if (!pageViewportLogged)
                {
                    pageViewportLogged = true;
                    int pw = (int)JsonUtil.GetDouble(msg, "w", 0);
                    int ph = (int)JsonUtil.GetDouble(msg, "h", 0);
                    log.Log("info", "page-viewport w=" + pw + " h=" + ph
                        + " dpr=" + JsonUtil.Num(JsonUtil.GetDouble(msg, "dpr", 0))
                        + " canvases=" + (int)JsonUtil.GetDouble(msg, "canvases", 0)
                        + " client=" + ClientSize.Width + "x" + ClientSize.Height);
                    if (pw > 0 && ph > 0 && (pw < 64 || ph < 64))
                    {
                        log.Log("warn", "page-viewport-tiny w=" + pw + " h=" + ph
                            + " client=" + ClientSize.Width + "x" + ClientSize.Height
                            + " bounds=" + Bounds.Width + "x" + Bounds.Height);
                        // Recover: re-apply geometry once and reload so the page re-measures itself.
                        ApplyWindowGeometry("tiny-viewport-recover");
                        SafeBeginInvoke(delegate
                        {
                            try { if (webviewReady) webView.CoreWebView2.Reload(); } catch (Exception) { }
                        });
                    }
                }
                WriteFpsSample(msg);
            }
            else if (type == "key")
            {
                string key = JsonUtil.GetString(msg, "key");
                if (key == "Escape" && args.EscapeCloses) CloseWith("user", 0);
            }
            else if (type == "eval-result")
            {
                log.Log("info", "eval-result " + (JsonUtil.GetString(msg, "value") ?? "null"));
            }
            else if (type == "modsReady")
            {
                // issue #23: the page finished bringing its active mods in line with the last `mods`
                // list. Logged only — the plugin learns the outcome from the mods/settings it pushes,
                // and the page is the one that knows what actually activated.
                log.Log("info", "page-mods-ready count=" + (int)JsonUtil.GetDouble(msg, "count", 0)
                    + " active=" + (int)JsonUtil.GetDouble(msg, "active", 0)
                    + " errors=" + (int)JsonUtil.GetDouble(msg, "errors", 0));
            }
            else if (type == "envCheck")
            {
                // issue #12: the settings UI's 「出现问题」 flow asks the host for the half of the
                // environment only a native process can see (WebView2 runtime, .NET, the native
                // files, the bundle, the writable user-data dir, GPU). Reply as `envReport`; the
                // page merges it with what the plugin reported.
                string report = BuildEnvReport();
                log.Log("info", "env-check requested -> " + report.Length + "B");
                PostToPage("{\"type\":\"envReport\",\"report\":" + report + "}");
            }
            else if (type == "openLogFolder")
            {
                // issue #12: Explorer in the plugin dir with the log selected. The plugin owns the
                // canonical log dir, but the host knows the bundle/user-data paths, and the button
                // must also work when the plugin side is unavailable.
                OpenLogFolder(JsonUtil.GetString(msg, "path"));
            }
            else if (type == "openUrl")
            {
                // issue #12: open the pre-filled feedback page in the default browser. Only http(s)
                // is accepted — the page is untrusted input from a web bundle.
                OpenExternalUrl(JsonUtil.GetString(msg, "url"));
            }
        }

        // ------------------------------------------------------------- diagnostics (#12)

        /// <summary>
        /// The native half of the environment report, as a JSON object the settings UI can render.
        /// Never throws: every probe is wrapped, and an unavailable value reports as "unknown".
        /// </summary>
        private string BuildEnvReport()
        {
            StringBuilder sb = new StringBuilder(1024);
            sb.Append('{');
            sb.Append("\"hostVersion\":\"").Append(JsonUtil.Escape(args.BundleVersion ?? "dev")).Append('"');
            sb.Append(",\"pid\":").Append(Process.GetCurrentProcess().Id);
            sb.Append(",\"protocol\":").Append(Program.ProtocolVersion);
            sb.Append(",\"startedAtMs\":").Append(clock.ElapsedMilliseconds);
            string runtime = null;
            string runtimeError = null;
            try { runtime = CoreWebView2Environment.GetAvailableBrowserVersionString(); }
            catch (Exception ex) { runtimeError = ex.GetType().Name + ": " + ex.Message; }
            sb.Append(",\"webView2\":").Append(JsonUtil.Str(runtime));
            // v0.4.7: a null value is not 「没装」. Both of these carry the reason the read failed, so
            // the panel reports *无法判定* with the cause instead of inventing a missing dependency.
            sb.Append(",\"webView2Error\":").Append(JsonUtil.Str(runtimeError));
            string dotnetError;
            string dotnetRelease = ReadDotNetRelease(out dotnetError);
            sb.Append(",\"dotnet\":").Append(JsonUtil.Str(dotnetRelease));
            sb.Append(",\"dotnetError\":").Append(JsonUtil.Str(dotnetError));
            sb.Append(",\"os\":").Append(JsonUtil.Str(Environment.OSVersion.VersionString));
            // v0.4.7: the version the panel actually judges on, plus the same number the plugin side
            // reads from the registry, so both self-check entry points agree on one Windows identity.
            // `Environment.OSVersion` honours the app manifest, so its Build is the real build number
            // (Revision is always 0 there; UBR is separate).
            sb.Append(",\"windowsBuild\":").Append(Environment.OSVersion.Version.Build);
            sb.Append(",\"windowsRevision\":").Append(Environment.OSVersion.Version.Revision);
            sb.Append(",\"windowsVersion\":\"").Append(Environment.OSVersion.Version.ToString()).Append('"');
            sb.Append(",\"os64\":").Append(Environment.Is64BitOperatingSystem ? "true" : "false");
            sb.Append(",\"process64\":").Append(Environment.Is64BitProcess ? "true" : "false");
            sb.Append(",\"bundle\":").Append(JsonUtil.Str(args.Bundle));
            sb.Append(",\"bundleIndex\":").Append(File.Exists(Path.Combine(args.Bundle ?? "", "index.html")) ? "true" : "false");
            sb.Append(",\"settingsDir\":").Append(JsonUtil.Str(args.SettingsDir));
            sb.Append(",\"settingsEntry\":").Append(File.Exists(Path.Combine(args.SettingsDir ?? "", args.SettingsEntry ?? "")) ? "true" : "false");
            sb.Append(",\"userData\":").Append(JsonUtil.Str(DefaultUserDataDir()));
            sb.Append(",\"nativeFiles\":").Append(NativeFilesJson());
            sb.Append(",\"dpi\":").Append(DpiValue());
            sb.Append(",\"dpiAwareness\":").Append(JsonUtil.Str(DpiSupport.DescribeAwareness()));
            sb.Append(",\"screen\":\"").Append(ClientSize.Width).Append('x').Append(ClientSize.Height).Append('"');
            sb.Append(",\"transparent\":").Append(transparencyActive ? "true" : "false");
            sb.Append(",\"audio\":").Append(JsonUtil.Str(audio.Name));
            sb.Append(",\"fps\":").Append(JsonUtil.Num(lastFps));
            sb.Append(",\"statesReceived\":").Append(Interlocked.Read(ref stateCount));
            sb.Append(",\"framesPosted\":").Append(totalFramesPosted);
            sb.Append(",\"droppedLogLines\":").Append(log.DroppedLines());
            sb.Append(",\"logPath\":").Append(JsonUtil.Str(Program.LogFilePath()));
            // issue #23: mod serving is a hard requirement of the module shelf, so the diagnostics
            // report proves whether the interceptor is mounted and what it actually answered. A
            // count is evidence; "root is set" alone would not tell a working mount from a broken one.
            sb.Append(",\"mods\":{");
            sb.Append("\"root\":").Append(JsonUtil.Str(modsRoot));
            sb.Append(",\"serving\":").Append(string.IsNullOrEmpty(modsRoot) ? "false" : "true");
            sb.Append(",\"served\":").Append(Interlocked.Read(ref modsServed));
            sb.Append(",\"misses\":").Append(Interlocked.Read(ref modsMisses));
            sb.Append(",\"dropped\":").Append(Interlocked.Read(ref modsDropped));
            sb.Append(",\"listCount\":").Append(lastModsArray == null ? 0 : CountJsonArrayItems(lastModsArray));
            sb.Append(",\"actions\":").Append(Interlocked.Read(ref modActionsForwarded));
            sb.Append(",\"actionsDropped\":").Append(Interlocked.Read(ref modActionsDropped));
            sb.Append('}');
            sb.Append('}');
            return sb.ToString();
        }

        private static string DefaultUserDataDir()
        {
            return Path.Combine(
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "spw-folia"),
                "webview");
        }

        /// <summary>.NET Framework 4.x `Release` from the registry (4.8 = 528040, 4.8.1 = 533320+).</summary>
        private static string ReadDotNetRelease()
        {
            string error;
            return ReadDotNetRelease(out error);
        }

        /// <summary>
        /// Same read, with the reason on failure.
        ///
        /// v0.4.7: null alone cannot tell 「没装 .NET」 from 「读不到注册表」, and the panel used to
        /// treat both as a missing dependency. The caller now ships the reason alongside the value so
        /// the page can report *unknown* instead of inventing a verdict.
        /// </summary>
        private static string ReadDotNetRelease(out string error)
        {
            error = null;
            try
            {
                using (Microsoft.Win32.RegistryKey key = Microsoft.Win32.Registry.LocalMachine
                    .OpenSubKey("SOFTWARE\\Microsoft\\NET Framework Setup\\NDP\\v4\\Full"))
                {
                    if (key == null)
                    {
                        error = "注册表键 HKLM\\SOFTWARE\\Microsoft\\NET Framework Setup\\NDP\\v4\\Full 不存在";
                        return null;
                    }
                    object value = key.GetValue("Release");
                    if (value == null)
                    {
                        error = "该键没有 Release 值";
                        return null;
                    }
                    return Convert.ToString(value, Inv);
                }
            }
            catch (Exception ex)
            {
                error = ex.GetType().Name + ": " + ex.Message;
                return null;
            }
        }

        /// <summary>The five files that must sit beside the helper, and whether each one is there.</summary>
        private string NativeFilesJson()
        {
            string exeDir = null;
            try { exeDir = Path.GetDirectoryName(Process.GetCurrentProcess().MainModule.FileName); }
            catch (Exception) { }
            if (string.IsNullOrEmpty(exeDir)) return "null";
            string[] names = new string[] {
                "spw-folia-host.exe",
                "spw-folia-host.exe.config",
                "Microsoft.Web.WebView2.Core.dll",
                "Microsoft.Web.WebView2.WinForms.dll",
                "WebView2Loader.dll",
            };
            StringBuilder sb = new StringBuilder(256);
            sb.Append("{\"dir\":").Append(JsonUtil.Str(exeDir)).Append(",\"present\":[");
            bool first = true;
            for (int i = 0; i < names.Length; i++)
            {
                if (!File.Exists(Path.Combine(exeDir, names[i]))) continue;
                if (!first) sb.Append(',');
                first = false;
                sb.Append(JsonUtil.Str(names[i]));
            }
            sb.Append("],\"missing\":[");
            first = true;
            for (int i = 0; i < names.Length; i++)
            {
                if (File.Exists(Path.Combine(exeDir, names[i]))) continue;
                if (!first) sb.Append(',');
                first = false;
                sb.Append(JsonUtil.Str(names[i]));
            }
            sb.Append("]}");
            return sb.ToString();
        }

        /// <summary>
        /// Explorer in the log directory with the log file selected (issue #12).
        ///
        /// The page passes `logPath` from the env report, which is a **file** (`--log-file`); treating
        /// it as a directory produced `dir=…\spw-folia-host.stdout.log selected=False` and Explorer
        /// opened nothing. Accept either a file or a directory: a file is selected in its parent, a
        /// directory is opened and its first known log file selected when present.
        /// </summary>
        private void OpenLogFolder(string path)
        {
            try
            {
                if (string.IsNullOrEmpty(path))
                {
                    string exeDir = null;
                    try { exeDir = Path.GetDirectoryName(Process.GetCurrentProcess().MainModule.FileName); }
                    catch (Exception) { }
                    path = exeDir;
                }
                if (string.IsNullOrEmpty(path)) { log.Log("warn", "open-log-folder: no path"); return; }

                string dir;
                string select = null;
                if (File.Exists(path))
                {
                    dir = Path.GetDirectoryName(path);
                    select = path;
                }
                else if (Directory.Exists(path))
                {
                    dir = path;
                    // Prefer the plugin log, then the host mirror this helper itself writes.
                    string[] candidates = new string[] { "spw-folia.log", "spw-folia-host.stdout.log" };
                    for (int i = 0; i < candidates.Length; i++)
                    {
                        string candidate = Path.Combine(dir, candidates[i]);
                        if (File.Exists(candidate)) { select = candidate; break; }
                    }
                }
                else
                {
                    log.Log("warn", "open-log-folder: path missing " + path);
                    return;
                }

                string arguments = select != null
                    ? "/select,\"" + select + "\""
                    : "\"" + dir + "\"";
                Process.Start("explorer.exe", arguments);
                log.Log("info", "open-log-folder dir=" + dir + " selected=" + (select ?? "none"));
            }
            catch (Exception ex) { log.Error("open-log-folder", ex); }
        }

        // -------------------------------------------------- issue #23: mod actions (§3.1 -> §2)

        /// <summary>
        /// Relays one page-requested mod action to the plugin as `{"t":"modAction",...}`.
        ///
        /// The host is a validator and a pipe here, nothing else: it never downloads, never writes
        /// into the mods directory and never decides what is installed (protocol §1: the plugin is
        /// the single writer). The `action` whitelist mirrors the `control` discipline — an action a
        /// newer page sends is dropped with a warning rather than forwarded blind.
        ///
        /// Every field is read with JsonUtil.GetString and re-appended as an escaped literal. The
        /// page-supplied `download` object in particular is NEVER spliced in as raw JSON: it comes
        /// from a web document, so an unescaped splice would be an injection into the plugin's stdin.
        /// </summary>
        private void RelayModAction(Dictionary<string, object> msg)
        {
            string action = JsonUtil.GetString(msg, "action");
            if (action != "install" && action != "uninstall" && action != "setEnabled" && action != "openFolder")
            {
                modActionsDropped++;
                log.Log("warn", "mod-action-drop action=" + (action ?? "?"));
                return;
            }
            string modId = JsonUtil.GetString(msg, "modId");
            if (string.IsNullOrEmpty(modId) && action != "openFolder")
            {
                modActionsDropped++;
                log.Log("warn", "mod-action-drop action=" + action + " reason=no-mod-id");
                return;
            }
            // mod ids are namespaced into registry ids (`modId:name`), so the upstream manifest
            // pattern applies here too: a colon or a space would cross namespaces.
            if (!string.IsNullOrEmpty(modId) && !IsSafeModId(modId))
            {
                modActionsDropped++;
                log.Log("warn", "mod-action-drop action=" + action + " reason=bad-mod-id id=" + modId);
                return;
            }

            StringBuilder sb = new StringBuilder(160);
            sb.Append("{\"t\":\"modAction\",\"action\":\"").Append(JsonUtil.Escape(action)).Append('"');
            if (!string.IsNullOrEmpty(modId)) sb.Append(",\"modId\":\"").Append(JsonUtil.Escape(modId)).Append('"');
            // Correlates this action with the plugin's reply; the page mints it, the host echoes it.
            string actionId = JsonUtil.GetString(msg, "actionId");
            if (!string.IsNullOrEmpty(actionId)) sb.Append(",\"actionId\":\"").Append(JsonUtil.Escape(actionId)).Append('"');
            if (action == "setEnabled")
            {
                sb.Append(",\"enabled\":").Append(JsonUtil.GetBool(msg, "enabled", false) ? "true" : "false");
            }

            if (action == "install")
            {
                object downloadRaw;
                Dictionary<string, object> download = null;
                if (msg.TryGetValue("download", out downloadRaw)) download = downloadRaw as Dictionary<string, object>;
                string url = download == null ? null : JsonUtil.GetString(download, "url");
                if (string.IsNullOrEmpty(url))
                {
                    modActionsDropped++;
                    log.Log("warn", "mod-action-drop action=install reason=no-download-url");
                    return;
                }
                // Only https escapes into the plugin's downloader; the plugin re-checks the host.
                if (url.Length < 8 || !url.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                {
                    modActionsDropped++;
                    log.Log("warn", "mod-action-drop action=install reason=not-https");
                    return;
                }
                string sha256 = JsonUtil.GetString(download, "sha256");
                string fileName = JsonUtil.GetString(download, "fileName");
                // Field by field, escaped: never `,"download":<raw sub-JSON>`.
                sb.Append(",\"download\":{\"url\":\"").Append(JsonUtil.Escape(url)).Append('"');
                if (!string.IsNullOrEmpty(sha256)) sb.Append(",\"sha256\":\"").Append(JsonUtil.Escape(sha256)).Append('"');
                if (!string.IsNullOrEmpty(fileName)) sb.Append(",\"fileName\":\"").Append(JsonUtil.Escape(fileName)).Append('"');
                sb.Append('}');
            }
            sb.Append('}');

            log.WriteLine(sb.ToString());
            modActionsForwarded++;
            log.Log("info", "mod-action action=" + action + " id=" + (modId ?? "-")
                + " actionId=" + (actionId ?? "-"));
        }

        /// <summary>Upstream's manifest id pattern (`electron/modSystem/manifest.cjs:55`).</summary>
        private static bool IsSafeModId(string modId)
        {
            if (string.IsNullOrEmpty(modId) || modId.Length > 128) return false;
            for (int i = 0; i < modId.Length; i++)
            {
                char c = modId[i];
                bool ok = (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-';
                if (i == 0 && !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9'))) return false;
                if (!ok) return false;
            }
            // A trailing separator is legal in the pattern but never a real mod id.
            return modId[modId.Length - 1] != '-';
        }

        /// <summary>Opens an http(s) URL in the user's default browser; anything else is rejected.</summary>
        private void OpenExternalUrl(string url)
        {
            try
            {
                Uri uri;
                if (string.IsNullOrEmpty(url) || !Uri.TryCreate(url, UriKind.Absolute, out uri)
                    || (uri.Scheme != "https" && uri.Scheme != "http"))
                {
                    log.Log("warn", "open-url rejected: " + (url ?? "null"));
                    return;
                }
                Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
                log.Log("info", "open-url " + uri.AbsoluteUri.Length + " chars host=" + uri.Host);
            }
            catch (Exception ex) { log.Error("open-url", ex); }
        }

        // ---------------------------------------------------------------- 60 Hz drive loop (§3.2)

        private void OnTick(object sender, EventArgs e)
        {
            SyncInputCatcherBounds();
            TrackCursor();
            TickSplash();
            long now = clock.ElapsedMilliseconds;
            // issue #22 (3): re-assert the display-awake state once a second. ES_CONTINUOUS is
            // per-thread and any other process (or a media/ACPI transition) can clear the effective
            // state, so the open player page keeps saying "do not sleep" for as long as it is open.
            if (keepAwakeOn && now - lastKeepAwakeAt >= 1000)
            {
                lastKeepAwakeAt = now;
                try { SetThreadExecutionState(ES_CONTINUOUS | ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED); }
                catch (Exception ex) { log.Error("keep-awake", ex); }
            }
            long elapsed = now - lastTick;
            if (lastTick == 0) elapsed = 16;
            lastTick = now;

            if (!webviewReady || !navDone) return;

            PostState(now, elapsed);
            PostAudio(now);

            if (args.AudioLog && now - lastAudioLogAt >= 2000)
            {
                lastAudioLogAt = now;
                AudioFrame af = audio.GetFrame(now);
                audioLogCount++;
                log.WriteLine("{\"t\":\"audio-stats\",\"n\":" + audioLogCount
                    + ",\"power\":" + JsonUtil.Num(af.Power)
                    + ",\"bass\":" + JsonUtil.Num(af.Bass)
                    + ",\"lowMid\":" + JsonUtil.Num(af.LowMid)
                    + ",\"mid\":" + JsonUtil.Num(af.Mid)
                    + ",\"vocal\":" + JsonUtil.Num(af.Vocal)
                    + ",\"treble\":" + JsonUtil.Num(af.Treble)
                    + ",\"spectrumLen\":" + (af.Spectrum == null ? 0 : af.Spectrum.Length)
                    + ",\"silent\":" + (af.Silent ? "true" : "false")
                    + ",\"source\":\"" + JsonUtil.Escape(audio.Name) + "\""
                    + ",\"atMs\":" + now + "}");
            }

            if (!shotTaken && args.ScreenshotPath != null && now >= shotAtTick)
            {
                shotTaken = true;
                CaptureScreenshotAsync();
            }
            // Fallback for settings-UI bundles that never emit bridgeReady: open once, briefly after nav.
            if (args.OpenSettings && !settingsAutoOpened && now - navDoneAt >= 2500) OpenSettingsOnce();
            // issue #23 配置页入口: a 「模组市场」 request that arrived before the page finished
            // navigating. Cheap (one bool) and idempotent; see DeliverPendingModMarket's docs for why
            // this is not hung off the bridgeReady branch.
            DeliverPendingModMarket();
            if (args.DurationMs > 0 && now >= args.DurationMs)
            {
                CloseWith("plugin", 0);
            }
        }

        private void PostState(long now, long elapsed)
        {
            double posMs;
            double dur;
            double rt;
            bool play;
            double offset;
            bool fresh;
            lock (stateGate)
            {
                fresh = haveState && (now - stateReceivedTick) <= 500;
                if (fresh)
                {
                    posMs = anchorPosMs;
                    if (playing && elapsed > 0) posMs += (now - anchorAtTick) * rate;
                    dur = durationMs > 0 ? durationMs : 240000;
                    rt = rate;
                    play = playing;
                    offset = lyricOffsetMs;
                }
                else
                {
                    freePosMs += elapsed * rate;
                    if (durationMs > 0 && freePosMs > durationMs) freePosMs = 0;
                    posMs = freePosMs;
                    dur = durationMs > 0 ? durationMs : 240000;
                    rt = rate;
                    play = true;
                    offset = 0;
                }
            }
            StringBuilder sb = new StringBuilder(320);
            sb.Append("{\"type\":\"state\",\"posMs\":").Append(JsonUtil.Num(posMs));
            sb.Append(",\"durationMs\":").Append(JsonUtil.Num(dur));
            sb.Append(",\"playing\":").Append(play ? "true" : "false");
            sb.Append(",\"rate\":").Append(JsonUtil.Num(rt));
            sb.Append(",\"lyricOffsetMs\":").Append(JsonUtil.Num(offset));
            sb.Append(",\"tsMs\":").Append(EpochMs());
            sb.Append('}');
            PostToPage(sb.ToString());
            Interlocked.Increment(ref totalFramesPosted);
            if (fresh) Interlocked.Increment(ref stateCount);
        }

        private void PostAudio(long now)
        {
            AudioFrame frame = audio.GetFrame(now);
            bool paused;
            lock (stateGate) { paused = haveState && !playing; }
            // protocol §5: paused / no signal -> breath on power + all five bands, empty spectrum.
            bool breathMode = paused || frame.Silent;
            double breath = (Math.Sin(EpochMs() / 2000.0) + 1.0) * 20.0;
            StringBuilder sb = new StringBuilder(512 + (frame.Spectrum == null ? 0 : frame.Spectrum.Length * 4));
            sb.Append("{\"type\":\"audio\",\"power\":").Append(JsonUtil.Num(breathMode ? breath : frame.Power));
            sb.Append(",\"bass\":").Append(JsonUtil.Num(breathMode ? breath : frame.Bass));
            sb.Append(",\"lowMid\":").Append(JsonUtil.Num(breathMode ? breath : frame.LowMid));
            sb.Append(",\"mid\":").Append(JsonUtil.Num(breathMode ? breath : frame.Mid));
            sb.Append(",\"vocal\":").Append(JsonUtil.Num(breathMode ? breath : frame.Vocal));
            sb.Append(",\"treble\":").Append(JsonUtil.Num(breathMode ? breath : frame.Treble));
            sb.Append(",\"spectrum\":[");
            if (!breathMode && frame.Spectrum != null)
            {
                for (int i = 0; i < frame.Spectrum.Length; i++)
                {
                    if (i > 0) sb.Append(',');
                    sb.Append(frame.Spectrum[i].ToString(Inv));
                }
            }
            sb.Append("],\"tsMs\":").Append(now).Append('}');
            PostToPage(sb.ToString());
        }

        /// <summary>
        /// Posts one protocol message into the page. Caller-agnostic: safe from any thread.
        ///
        /// v0.1.11/v0.2.0: WebView2's managed wrapper throws
        /// <c>InvalidOperationException("CoreWebView2 can only be accessed from the UI thread.")</c>
        /// when its members are touched from any other thread (WebView2 Runtime 155 enforces this;
        /// Runtime 150 happened to let the same off-thread COM call pass). The stdin pump calls this
        /// through HandleStdinLine for lyrics/track/command lines, so the marshalling and the
        /// readiness checks (including the <c>CoreWebView2</c> property read) must live on the UI
        /// thread, inside a try/catch: anything else used to kill the whole stdin pump.
        /// </summary>
        private void PostToPage(string payload)
        {
            if (payload == null || closing || IsDisposed) return;
            if (InvokeRequired)
            {
                // Already marshalling with BeginInvoke keeps stdin ordering intact (queued FIFO).
                SafeBeginInvoke(delegate { PostCore(payload); });
                return;
            }
            PostCore(payload);
        }

        /// <summary>UI-thread half of <see cref="PostToPage"/>: every WebView2 touch lives here.</summary>
        private void PostCore(string payload)
        {
            if (closing || IsDisposed) return;
            try
            {
                if (!webviewReady || webView == null)
                {
                    // Never let early stdin (allowed by §1) surface as a NullReferenceException: before
                    // WebView2 is created there is simply no page to post to yet. Settings/config/lyrics/
                    // track are cached by their callers and flushed on navigation completion.
                    log.Log("debug", "post-page-skip reason=not-ready bytes=" + Encoding.UTF8.GetByteCount(payload));
                    return;
                }
                CoreWebView2 core = webView.CoreWebView2;
                if (core == null)
                {
                    log.Log("debug", "post-page-skip reason=no-core bytes=" + Encoding.UTF8.GetByteCount(payload));
                    return;
                }
                core.PostWebMessageAsJson(payload);
            }
            catch (Exception ex) { log.Error("post-page", ex); }
        }

        // First-run / explicit open of the injected settings UI. Called once the bundle announces
        // bridgeReady, with a timer fallback for bundles that do not announce it.
        private void OpenSettingsOnce()
        {
            if (settingsAutoOpened) return;
            settingsAutoOpened = true;
            settingsOpenRequested = true;
            PostToPage("{\"type\":\"ui\",\"action\":\"open-settings\"}");
            log.Log("info", "open-settings requested auto=" + (args.OpenSettings ? "true" : "false"));
        }

        /// <summary>
        /// issue #23 配置页入口: posts the pending 「模组市场」 action once the page can receive it.
        ///
        /// The signal is <see cref="navDone"/>, NOT `bridgeReady`: measured on this machine (2026-11-15),
        /// the settings bundle emits `bridgeReady` only as a local page event, so the host's branch for
        /// it never executes. `navDone` is a fact this process owns (it is set in
        /// <c>OnNavigationCompleted</c>, right before the host starts replaying lyrics/track/queue), and
        /// `PostToPage` already no-ops safely before that — the flag stays set and this retries on the
        /// next tick.
        ///
        /// Only ever called on the UI thread (HandleCommand's SafeBeginInvoke and OnTick).
        /// </summary>
        private void DeliverPendingModMarket()
        {
            if (!modMarketRequested || closing || IsDisposed) return;
            if (!webviewReady || !navDone)
            {
                // Exactly the case this method exists for: the plugin can press its 配置-page button
                // before WebView2 has navigated (measured: ~0.7 s), and `PostToPage` would drop the
                // message with `post-page-skip reason=not-ready` — silently, with no way to resend.
                // Logged once per request (this runs on every tick, so a per-tick line would flood).
                if (!modMarketDeferLogged)
                {
                    modMarketDeferLogged = true;
                    log.Log("info", "open-mod-market deferred: page not ready (nav-done=" + navDone
                        + " webview-ready=" + webviewReady + "); will post when it is");
                }
                return;
            }
            modMarketRequested = false;
            modMarketDeferLogged = false;
            PostToPage("{\"type\":\"ui\",\"action\":\"open-mod-market\"}");
            log.Log("info", "open-mod-market posted action=open-mod-market nav-done=" + navDone);
        }

        private static long EpochMs()
        {
            return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        }

        // ---------------------------------------------------------------- stdin (§1)

        private void StartStdinReader()
        {
            Thread thread = new Thread(StdinLoop);
            thread.IsBackground = true;
            thread.Name = "spw-folia-stdin";
            thread.Start();
        }

        private void StdinLoop()
        {
            try
            {
                try { Console.InputEncoding = new UTF8Encoding(false); } catch (Exception) { }
                StreamReader reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    if (line.Length == 0) continue;
                    // v0.1.11: a single malformed line, or any exception reached from a handler, used to
                    // be fatal: it fell into the outer catch, which started the 2 s exit timer and closed
                    // the host with code 0 (observed on the user's other device for the stdin-thread
                    // WebView2 thread-affinity throw). stdin is the plugin's lifeline; log and continue.
                    try { HandleStdinLine(line); }
                    catch (Exception ex)
                    {
                        log.Error("stdin-line", ex);
                        log.Log("info", "stdin-line-skip bytes=" + Encoding.UTF8.GetByteCount(line));
                    }
                }
                log.Log("info", "stdin-eof");
                if (args.ExitOnStdinClose) ScheduleExitOnUiThread();
            }
            catch (Exception ex)
            {
                // Only a reader-level failure (broken/dead stdin pipe) can land here now.
                log.Error("stdin-reader", ex);
                if (args.ExitOnStdinClose) ScheduleExitOnUiThread();
            }
        }

        private void ScheduleExitOnUiThread()
        {
            try { BeginInvoke((Action)ScheduleExitFromStdinEof); } catch (Exception) { }
        }

        private void ScheduleExitFromStdinEof()
        {
            if (IsDisposed || closing) return;
            exitTimer.Start();
        }

        private void OnExitTimerTick(object sender, EventArgs e)
        {
            exitTimer.Stop();
            CloseWith("plugin", 0);
        }

        private void HandleStdinLine(string line)
        {
            if (closing) return;
            Dictionary<string, object> msg = null;
            try { msg = json.DeserializeObject(line) as Dictionary<string, object>; } catch (Exception) { }
            string t = msg == null ? null : JsonUtil.GetString(msg, "t");
            if (t == null) return;

            if (t == "hello")
            {
                log.Log("info", "stdin-hello pluginVersion=" + (JsonUtil.GetString(msg, "pluginVersion") ?? "?")
                    + " spwVersion=" + (JsonUtil.GetString(msg, "spwVersion") ?? "?"));
                string devUrl = JsonUtil.GetString(msg, "devUrl");
                if (!string.IsNullOrEmpty(devUrl))
                {
                    // Navigation is WebView2 work: run the whole check/navigate block on the UI thread.
                    SafeBeginInvoke(delegate
                    {
                        if (closing || !webviewReady || webView == null) return;
                        string target = Program.BundleUrl(devUrl);
                        if (target == currentUrl) return;
                        currentUrl = target;
                        log.Log("info", "hello devUrl override -> " + currentUrl);
                        try { webView.CoreWebView2.Navigate(currentUrl); } catch (Exception) { }
                    });
                }
            }
            else if (t == "settings")
            {
                string settingsValue = JsonUtil.ExtractRawValue(line, "settings");
                if (settingsValue != null)
                {
                    settingsRaw = settingsValue;
                    // ApplyTransparencyFromSettings touches the form/WebView2 (window key, hotkey,
                    // DefaultBackgroundColor) and SendSettingsToPage posts into the page: both must be
                    // UI-thread work even though the message arrived on the stdin thread.
                    SafeBeginInvoke(delegate
                    {
                        if (closing) return;
                        ApplyTransparencyFromSettings();
                        SendSettingsToPage();
                    });
                }
            }
            else if (t == "state")
            {
                ApplyState(msg);
            }
            else if (t == "lyrics")
            {
                string lyricsRaw = JsonUtil.ExtractRawValue(line, "lines");
                SendLyricsToPage(msg, line);
                if (args.DemoConfig && lyricsRaw != null && lyricsRaw != lastLyricsRaw)
                {
                    lastLyricsRaw = lyricsRaw;
                    PatchDemoLyrics(lyricsRaw);
                }
            }
            else if (t == "track")
            {
                SendTrackToPage(msg);
                if (args.DemoConfig) PatchDemoTrack(msg);
            }
            else if (t == "queue")
            {
                // v0.3.0 playback queue snapshot (protocol §1 `queue` -> §3.2 `queue`).
                SendQueueToPage(msg, line);
            }
            else if (t == "mods")
            {
                // issue #23 (protocol §1 `mods` -> §3.2 `mods`): the plugin's full installed-mod list.
                // The array is relayed VERBATIM — re-serialising the entries would risk mangling the
                // escapes inside `name`/`description` (the single-line rule, protocol §1). Only the
                // shape is validated here: it must be a JSON array.
                SendModsToPage(line);
            }
            else if (t == "modProgress")
            {
                // issue #23 (second round): one throttled install-progress tick. Unlike `log` (which is
                // file-only by design, see the branch below) this one IS for the page: it is live state
                // the user watches, not an outcome.
                SendModProgressToPage(msg);
            }
            else if (t == "config")
            {
                string configRaw = JsonUtil.ExtractRawValue(line, "config");
                if (configRaw != null)
                {
                    baseConfigJson = configRaw;
                    configDirty = true;
                    SafeBeginInvoke(SendConfigIfNeeded);
                }
            }
            else if (t == "audio")
            {
                AudioFrame frame = new AudioFrame();
                frame.Power = (float)JsonUtil.GetDouble(msg, "power", 0);
                frame.Bass = (float)JsonUtil.GetDouble(msg, "bass", 0);
                frame.LowMid = (float)JsonUtil.GetDouble(msg, "lowMid", 0);
                frame.Mid = (float)JsonUtil.GetDouble(msg, "mid", 0);
                frame.Vocal = (float)JsonUtil.GetDouble(msg, "vocal", 0);
                frame.Treble = (float)JsonUtil.GetDouble(msg, "treble", 0);
                frame.Silent = JsonUtil.GetBool(msg, "silent", false);
                object spectrumObj;
                if (msg.TryGetValue("spectrum", out spectrumObj) && spectrumObj is object[])
                {
                    object[] values = (object[])spectrumObj;
                    int count = values.Length > 1024 ? 1024 : values.Length;
                    frame.Spectrum = new byte[count];
                    for (int i = 0; i < count; i++)
                    {
                        double v = ToDouble(values[i]);
                        frame.Spectrum[i] = (byte)(v < 0 ? 0 : (v > 255 ? 255 : (int)v));
                    }
                }
                audio.Stdin.Submit(frame, clock.ElapsedMilliseconds);
            }
            else if (t == "audioMode")
            {
                string mode = JsonUtil.GetString(msg, "mode");
                audio.SetMode(mode);
                log.Log("info", "audio-mode " + (mode ?? "?") + " active=" + audio.Name);
            }
            else if (t == "quit")
            {
                CloseWith("plugin", 0);
            }
            else if (t == "log")
            {
                // protocol §2 `log` from the plugin: mirrored into the host's own log stream so both
                // sides of a mod action sit on one timeline. Not forwarded to the page — the page
                // learns the outcome from the refreshed `mods`/`settings` push, not from log lines.
                // The level is carried through as-is (info|warn|error), so a plugin warning stays a
                // warning in the host log instead of being flattened to info.
                string pluginLevel = JsonUtil.GetString(msg, "level");
                if (pluginLevel != "info" && pluginLevel != "warn" && pluginLevel != "error") pluginLevel = "info";
                log.Log(pluginLevel, "plugin-log msg=" + (JsonUtil.GetString(msg, "msg") ?? ""));
            }
            else if (t == "command")
            {
                HandleCommand(msg);
            }
        }

        private void HandleCommand(Dictionary<string, object> msg)
        {
            string command = JsonUtil.GetString(msg, "command");
            if (command == "close") CloseWith("plugin", 0);
            else if (command == "screenshot")
            {
                string path = JsonUtil.GetString(msg, "path");
                SafeBeginInvoke(delegate { CaptureScreenshotAsync(path); });
            }
            else if (command == "settings")
            {
                SafeBeginInvoke(delegate
                {
                    if (closing) return;
                    settingsOverlayOpen = !settingsOverlayOpen;
                    PostToPage("{\"type\":\"ui\",\"action\":\"toggle-settings\"}");
                });
            }
            else if (command == "open-settings")
            {
                SafeBeginInvoke(delegate
                {
                    if (closing) return;
                    settingsOverlayOpen = true;
                    PostToPage("{\"type\":\"ui\",\"action\":\"open-settings\"}");
                });
            }
            else if (command == "close-settings")
            {
                SafeBeginInvoke(delegate
                {
                    if (closing) return;
                    settingsOverlayOpen = false;
                    PostToPage("{\"type\":\"ui\",\"action\":\"close-settings\"}");
                });
            }
            // issue #23 配置页入口: 「模组 → 模组市场」 in SPW's 配置 page. The plugin owns the click
            // but not the page, so it asks for this over stdin. Two halves, both required:
            //   1. remember the request, because a page that is not ready drops the post silently
            //      (`post-page-skip reason=not-ready`) and there is no acknowledgement to resend on;
            //   2. try NOW, because the common case is a window that is already open and running.
            // `DeliverPendingModMarket` (OnTick, gated on navDone) finishes a request that arrived too
            // early. The Shim also holds the action until the settings island subscribes, so this is
            // belt and braces at both ends of the same failure: "the message reached nobody".
            else if (command == "open-mod-market")
            {
                SafeBeginInvoke(delegate
                {
                    if (closing) return;
                    modMarketRequested = true;
                    DeliverPendingModMarket();
                    // Deliberately does NOT touch `settingsOverlayOpen`: the market is a sibling modal,
                    // not the settings overlay (App.tsx renders two independent states), and claiming
                    // the overlay is open here would pin the system cursor visible forever.
                });
            }
            else if (command == "eval")
            {
                string script = JsonUtil.GetString(msg, "script");
                if (!string.IsNullOrEmpty(script)) SafeBeginInvoke(delegate { TryExec(script); });
            }
        }

        private void ApplyState(Dictionary<string, object> msg)
        {
            lock (stateGate)
            {
                anchorPosMs = JsonUtil.GetDouble(msg, "posMs", anchorPosMs);
                durationMs = JsonUtil.GetDouble(msg, "durationMs", durationMs);
                rate = JsonUtil.GetDouble(msg, "rate", 1);
                playing = JsonUtil.GetBool(msg, "playing", true);
                lyricOffsetMs = JsonUtil.GetDouble(msg, "lyricOffsetMs", 0);
                anchorAtTick = clock.ElapsedMilliseconds;
                stateReceivedTick = anchorAtTick;
                haveState = true;
            }
        }

        private static double ToDouble(object raw)
        {
            if (raw == null) return 0;
            try
            {
                if (raw is double) return (double)raw;
                if (raw is int) return (int)raw;
                if (raw is long) return (long)raw;
                if (raw is decimal) return (double)(decimal)raw;
                double parsed;
                if (double.TryParse(Convert.ToString(raw, Inv), NumberStyles.Float, Inv, out parsed)) return parsed;
            }
            catch (Exception) { }
            return 0;
        }

        // ---------------------------------------------------------------- host -> page (§3.2)

        private void SendHelloToPage()
        {
            PostToPage("{\"type\":\"hello\",\"protocol\":" + Program.ProtocolVersion
                + ",\"bundleVersion\":\"" + JsonUtil.Escape(args.BundleVersion ?? "dev") + "\"}");
        }

        private void SendSettingsToPage()
        {
            if (settingsRaw == null) return;
            PostToPage("{\"type\":\"settings\",\"settings\":" + settingsRaw + "}");
        }

        private void SendLyricsToPage(Dictionary<string, object> msg, string line)
        {
            object lines, offset, mode;
            string payload = "{\"type\":\"lyrics\"";
            if (msg.TryGetValue("lines", out lines))
            {
                string raw = JsonUtil.ExtractRawValue(line, "lines");
                if (raw != null) payload += ",\"lines\":" + raw;
            }
            if (msg.TryGetValue("offsetMs", out offset)) payload += ",\"offsetMs\":" + JsonUtil.Num(ToDouble(offset));
            if (msg.TryGetValue("translationMode", out mode)) payload += ",\"translationMode\":\"" + JsonUtil.Escape(Convert.ToString(mode, Inv)) + "\"";
            payload += "}";
            lastLyricsPayload = payload;
            PostToPage(payload);
        }

        private void SendTrackToPage(Dictionary<string, object> msg)
        {
            StringBuilder sb = new StringBuilder("{\"type\":\"track\"");
            string[] keys = new string[] { "id", "title", "artist", "album", "coverDataUrl", "coverUrl", "coverPath" };
            // The plugin reports the cover as `coverDataUrl` (a data: URL); the injected settings
            // page and Folia's own config type read `coverUrl`. Emit both spellings from one value so
            // the cover reaches the page under either name — this drives the 封面取色 theme derivation
            // and every style that draws the cover.
            string coverForPage = null;
            for (int i = 0; i < keys.Length; i++)
            {
                object value;
                if (!msg.TryGetValue(keys[i], out value) || value == null) continue;
                string text = Convert.ToString(value, Inv);
                if (keys[i] == "coverDataUrl" || keys[i] == "coverUrl") coverForPage = text;
                if (keys[i] == "coverDataUrl" || keys[i] == "coverUrl" || keys[i] == "coverPath" || keys[i] == "title" || keys[i] == "artist" || keys[i] == "album" || keys[i] == "id")
                {
                    sb.Append(",\"").Append(keys[i]).Append("\":\"").Append(JsonUtil.Escape(text)).Append('"');
                }
            }
            if (coverForPage != null && !msg.ContainsKey("coverUrl"))
            {
                sb.Append(",\"coverUrl\":\"").Append(JsonUtil.Escape(coverForPage)).Append('"');
            }
            object duration;
            if (msg.TryGetValue("durationMs", out duration)) sb.Append(",\"durationMs\":").Append(JsonUtil.Num(ToDouble(duration)));
            sb.Append('}');
            lastTrackPayload = sb.ToString();
            PostToPage(lastTrackPayload);
        }

        // protocol §1 `queue` -> §3.2 `queue` (v0.3.0, docs/playback-controls.md §3.2). The host only
        // relays the snapshot: `items` is copied as raw JSON (never re-serialized) and the scalar
        // fields are normalised (mode whitelist, non-negative index). Cached for replay after
        // navigation and on a late settings-UI bridgeReady.
        private void SendQueueToPage(Dictionary<string, object> msg, string line)
        {
            string mode = JsonUtil.GetString(msg, "mode");
            if (mode != "circle" && mode != "circle-end" && mode != "repeat-one" && mode != "random") mode = "circle";
            string items = JsonUtil.ExtractRawValue(line, "items");
            if (string.IsNullOrEmpty(items) || items[0] != '[') items = "[]";
            StringBuilder sb = new StringBuilder(items.Length + 96);
            sb.Append("{\"type\":\"queue\",\"mode\":\"").Append(JsonUtil.Escape(mode)).Append('"');
            sb.Append(",\"random\":").Append(JsonUtil.GetBool(msg, "random", false) ? "true" : "false");
            double index = JsonUtil.GetDouble(msg, "index", 0);
            if (index < 0) index = 0;
            sb.Append(",\"index\":").Append(JsonUtil.Num(index));
            sb.Append(",\"items\":").Append(items);
            sb.Append('}');
            lastQueuePayload = sb.ToString();
            PostToPage(lastQueuePayload);
        }

        // issue #23: relay the plugin's mods array verbatim (protocol §1 `mods` -> §3.2 `mods`).
        // The payload is validated to be a JSON array and forwarded byte-for-byte: every entry keeps
        // the plugin's own escaping, so a mod.json `name` with quotes/backslashes cannot corrupt the
        // envelope. Cached for replay after navigation and on a late settings-UI bridgeReady.
        private void SendModsToPage(string line)
        {
            string mods = JsonUtil.ExtractRawValue(line, "mods");
            if (string.IsNullOrEmpty(mods) || mods.Length == 0 || mods[0] != '[')
            {
                // Not an array (missing, an object, or a scalar): drop it and say so. Keeping the last
                // good list is the safe direction — an empty/wrong push must not blank the page's mods.
                log.Log("warn", "mods-drop reason=not-an-array bytes=" + (mods == null ? 0 : mods.Length));
                return;
            }
            lastModsArray = mods;
            string payload = "{\"type\":\"mods\",\"mods\":" + mods + "}";
            log.Log("info", "mods-recv count=" + CountJsonArrayItems(mods) + " ids=[" + ModIdsFromArray(mods) + "]"
                + " bytes=" + Encoding.UTF8.GetByteCount(payload));
            PostToPage(payload);
        }

        /// <summary>
        /// Relays one install-progress tick to the page (issue #23, second round).
        ///
        /// Rebuilt field by field, never spliced: the same rule <see cref="RelayModAction"/> follows in
        /// the other direction. `phase` is whitelisted (an unknown phase is dropped, so a future plugin
        /// cannot put arbitrary text on the page), the two counters go through the numeric reader, and
        /// the two ids are escaped strings. No per-tick log line: at 5 Hz that would be a second file.
        /// </summary>
        private void SendModProgressToPage(Dictionary<string, object> msg)
        {
            string phase = JsonUtil.GetString(msg, "phase");
            if (phase != "download" && phase != "verify" && phase != "unpack" && phase != "done")
            {
                log.Log("warn", "mod-progress-drop reason=unknown-phase phase=" + (phase ?? "null"));
                return;
            }
            double received = JsonUtil.GetDouble(msg, "received", -1);
            double total = JsonUtil.GetDouble(msg, "total", -1);
            string actionId = JsonUtil.GetString(msg, "actionId");
            string modId = JsonUtil.GetString(msg, "modId");
            string payload = "{\"type\":\"modProgress\",\"phase\":\"" + JsonUtil.Escape(phase) + "\""
                + (string.IsNullOrEmpty(actionId) ? "" : ",\"actionId\":\"" + JsonUtil.Escape(actionId) + "\"")
                + (string.IsNullOrEmpty(modId) ? "" : ",\"modId\":\"" + JsonUtil.Escape(modId) + "\"")
                + ",\"received\":" + JsonUtil.Num(received)
                + ",\"total\":" + JsonUtil.Num(total) + "}";
            PostToPage(payload);
        }

        /// <summary>Number of top-level elements in a JSON array text (string-aware, no parsing).</summary>
        private static int CountJsonArrayItems(string arrayText)
        {
            if (string.IsNullOrEmpty(arrayText)) return 0;
            int count = 0;
            int depth = 0;
            bool inString = false;
            bool escaped = false;
            bool sawValue = false;
            for (int i = 0; i < arrayText.Length; i++)
            {
                char c = arrayText[i];
                if (inString)
                {
                    if (escaped) escaped = false;
                    else if (c == '\\') escaped = true;
                    else if (c == '"') inString = false;
                    continue;
                }
                if (c == '"') { inString = true; if (depth == 1) sawValue = true; continue; }
                if (c == '{' || c == '[') { depth++; if (depth == 2) sawValue = true; continue; }
                if (c == '}' || c == ']')
                {
                    depth--;
                    if (depth == 1 && sawValue) { count++; sawValue = false; }
                    if (depth == 0) return count;
                    continue;
                }
                if (c == ',' && depth == 1)
                {
                    if (sawValue) { count++; sawValue = false; }
                    continue;
                }
                if (depth == 1 && !char.IsWhiteSpace(c)) sawValue = true;
            }
            return count;
        }

        /// <summary>Comma-joined mod ids, for the log line only (truncated; a malformed entry is `?`).</summary>
        private static string ModIdsFromArray(string arrayText)
        {
            if (string.IsNullOrEmpty(arrayText)) return "";
            StringBuilder sb = new StringBuilder(96);
            string[] parts = arrayText.Split(new char[] { '{' }, StringSplitOptions.RemoveEmptyEntries);
            int shown = 0;
            for (int i = 0; i < parts.Length; i++)
            {
                int at = parts[i].IndexOf("\"id\"", StringComparison.Ordinal);
                if (at < 0) continue;
                int colon = parts[i].IndexOf(':', at);
                if (colon < 0) continue;
                int quoteStart = parts[i].IndexOf('"', colon);
                if (quoteStart < 0) continue;
                int quoteEnd = parts[i].IndexOf('"', quoteStart + 1);
                if (quoteEnd < 0) continue;
                if (sb.Length > 0) sb.Append(',');
                sb.Append(parts[i].Substring(quoteStart + 1, quoteEnd - quoteStart - 1));
                shown++;
                if (shown >= 32) { sb.Append(",…"); break; }
            }
            return sb.ToString();
        }

        // config is built page-side in production (settings publisher). The embedded demo config is a
        // standalone-run convenience and can be refined by stdin lyrics/track (--demo).
        private void SendConfigIfNeeded()
        {
            if (!webviewReady || !navDone || baseConfigJson == null) return;
            if (!configDirty && lastSentConfig == baseConfigJson) return;
            string payload = "{\"type\":\"config\",\"config\":" + baseConfigJson + "}";
            PostToPage(payload);
            lastSentConfig = baseConfigJson;
            configDirty = false;
            log.Log("info", "config-sent bytes=" + Encoding.UTF8.GetByteCount(payload));
        }

        // --demo only: keep the embedded config in sync with stdin lyrics/track so the standalone
        // demo shows the plugin's timeline. In production the page-side publisher builds the config.
        private void PatchDemoLyrics(string linesRaw)
        {
            if (baseConfigJson == null) return;
            try
            {
                Dictionary<string, object> cfg = json.DeserializeObject(baseConfigJson) as Dictionary<string, object>;
                if (cfg == null) return;
                object existing;
                Dictionary<string, object> lyrics = cfg.TryGetValue("lyrics", out existing)
                    ? existing as Dictionary<string, object> : null;
                if (lyrics == null)
                {
                    lyrics = new Dictionary<string, object>();
                    cfg["lyrics"] = lyrics;
                }
                lyrics["lines"] = ConvertProtocolLines(linesRaw);
                if (!lyrics.ContainsKey("isWordByWord")) lyrics["isWordByWord"] = true;
                baseConfigJson = json.Serialize(cfg);
                configDirty = true;
                log.Log("info", "demo-lyrics-patched bytes=" + linesRaw.Length);
                SafeBeginInvoke(SendConfigIfNeeded);
            }
            catch (Exception ex) { log.Error("patch-lyrics", ex); }
        }

        // protocol §1 lyrics {startMs,endMs,main,sub,cells[]} -> Folia LyricData lines
        // {words:[{text,startTime,endTime}], startTime, endTime, fullText, translation, isWordByWord}.
        // Time base changes from integer milliseconds to fractional seconds. The production path does
        // this conversion in the page-side publisher (folia-spec); the host only needs it for --demo.
        private List<object> ConvertProtocolLines(string linesRaw)
        {
            List<object> result = new List<object>();
            object parsed = json.DeserializeObject(linesRaw);
            object[] items = parsed as object[];
            if (items == null) return result;
            for (int i = 0; i < items.Length; i++)
            {
                Dictionary<string, object> src = items[i] as Dictionary<string, object>;
                if (src == null) continue;
                double startMs = JsonUtil.GetDouble(src, "startMs", 0);
                double endMs = JsonUtil.GetDouble(src, "endMs", startMs + 1000);
                string main = JsonUtil.GetString(src, "main");
                if (main == null) main = "";
                Dictionary<string, object> dst = new Dictionary<string, object>();
                dst["startTime"] = startMs / 1000.0;
                dst["endTime"] = endMs / 1000.0;
                dst["fullText"] = main;
                string sub = JsonUtil.GetString(src, "sub");
                if (!string.IsNullOrEmpty(sub)) dst["translation"] = sub;
                List<object> words = new List<object>();
                object cellsObj;
                if (src.TryGetValue("cells", out cellsObj) && cellsObj is object[])
                {
                    object[] cells = (object[])cellsObj;
                    for (int c = 0; c < cells.Length; c++)
                    {
                        Dictionary<string, object> cell = cells[c] as Dictionary<string, object>;
                        if (cell == null) continue;
                        Dictionary<string, object> word = new Dictionary<string, object>();
                        string text = JsonUtil.GetString(cell, "text");
                        word["text"] = text ?? "";
                        word["startTime"] = JsonUtil.GetDouble(cell, "startMs", startMs) / 1000.0;
                        word["endTime"] = JsonUtil.GetDouble(cell, "endMs", endMs) / 1000.0;
                        words.Add(word);
                    }
                }
                if (words.Count == 0)
                {
                    // fall back to per-character cells spread over the line
                    char[] chars = main.ToCharArray();
                    double span = chars.Length == 0 ? 0 : (endMs - startMs) / chars.Length;
                    for (int c = 0; c < chars.Length; c++)
                    {
                        Dictionary<string, object> word = new Dictionary<string, object>();
                        word["text"] = chars[c].ToString();
                        word["startTime"] = (startMs + c * span) / 1000.0;
                        word["endTime"] = (startMs + (c + 1) * span) / 1000.0;
                        words.Add(word);
                    }
                }
                dst["words"] = words;
                dst["isWordByWord"] = true;
                result.Add(dst);
            }
            return result;
        }

        private void PatchDemoTrack(Dictionary<string, object> msg)
        {
            if (baseConfigJson == null) return;
            try
            {
                Dictionary<string, object> cfg = json.DeserializeObject(baseConfigJson) as Dictionary<string, object>;
                if (cfg == null) return;
                string title = JsonUtil.GetString(msg, "title");
                string artist = JsonUtil.GetString(msg, "artist");
                string album = JsonUtil.GetString(msg, "album");
                string cover = JsonUtil.GetString(msg, "coverDataUrl");
                if (title != null || artist != null)
                {
                    object existing;
                    Dictionary<string, object> song = cfg.TryGetValue("song", out existing)
                        ? existing as Dictionary<string, object> : null;
                    if (song == null) { song = new Dictionary<string, object>(); cfg["song"] = song; }
                    if (title != null) song["name"] = title;
                    if (artist != null) cfg["songArtist"] = artist;
                    if (album != null) cfg["songAlbum"] = album;
                }
                if (!string.IsNullOrEmpty(cover)) cfg["coverUrl"] = cover;
                if (title != null) cfg["hasTrack"] = true;
                baseConfigJson = json.Serialize(cfg);
                configDirty = true;
                SafeBeginInvoke(SendConfigIfNeeded);
            }
            catch (Exception ex) { log.Error("patch-track", ex); }
        }

        // ---------------------------------------------------------------- diagnostics / lifecycle

        private void WriteFpsSample(Dictionary<string, object> msg)
        {
            string line = "{\"t\":\"fps\""
                + ",\"fps\":" + JsonUtil.Num(JsonUtil.GetDouble(msg, "fps", 0))
                + ",\"longFrames\":" + JsonUtil.Num(JsonUtil.GetDouble(msg, "longFrames", 0))
                + ",\"stallFrames\":" + JsonUtil.Num(JsonUtil.GetDouble(msg, "stallFrames", 0))
                + ",\"worstFrameMs\":" + JsonUtil.Num(JsonUtil.GetDouble(msg, "worstFrameMs", 0))
                + ",\"heapMB\":" + JsonUtil.Num(JsonUtil.GetDouble(msg, "heapMB", 0))
                + ",\"canvases\":" + JsonUtil.Num(JsonUtil.GetDouble(msg, "canvases", 0))
                + ",\"dpr\":" + JsonUtil.Num(JsonUtil.GetDouble(msg, "dpr", 0))
                + ",\"w\":" + JsonUtil.Num(JsonUtil.GetDouble(msg, "w", 0))
                + ",\"h\":" + JsonUtil.Num(JsonUtil.GetDouble(msg, "h", 0))
                // v0.4.10: `capped` stays as the single frame-rate diagnostic. It is upstream's own
                // limiter-installed marker (`window.__foliaNativeRequestAnimationFrame`), so `false`
                // is the positive proof that the deleted 配置 page cap — and any value a previous
                // build left in localStorage — is really gone. fps numbers alone cannot show that.
                + ",\"capped\":" + (JsonUtil.GetBool(msg, "capped", false) ? "true" : "false")
                + ",\"atMs\":" + clock.ElapsedMilliseconds + "}";
            log.WriteLine(line);
            // issue #12: a stall is what users report as "卡顿/掉帧"; one log line when a window had
            // frames over 100 ms makes it findable in spw-folia-host.stdout.log without the fps stream.
            double stalls = JsonUtil.GetDouble(msg, "stallFrames", 0);
            if (stalls > 0)
            {
                log.Log("warn", "page-stall frames=" + JsonUtil.Num(stalls)
                    + " worstFrameMs=" + JsonUtil.Num(JsonUtil.GetDouble(msg, "worstFrameMs", 0))
                    + " fps=" + JsonUtil.Num(JsonUtil.GetDouble(msg, "fps", 0))
                    + " atMs=" + clock.ElapsedMilliseconds);
            }
            if (!string.IsNullOrEmpty(args.FpsLogPath))
            {
                try
                {
                    File.AppendAllText(args.FpsLogPath, line + Environment.NewLine);
                }
                catch (Exception) { }
            }
            if (args.ExitAfterFps > 0 && JsonUtil.GetDouble(msg, "fps", 0) >= args.ExitAfterFps)
            {
                CloseWith("plugin", 0);
            }
        }

        private void CaptureScreenshotAsync()
        {
            CaptureScreenshotAsync(null);
        }

        private async void CaptureScreenshotAsync(string overridePath)
        {
            if (!webviewReady || webView.CoreWebView2 == null) return;
            string path = overridePath;
            if (string.IsNullOrEmpty(path)) path = args.ScreenshotPath;
            if (string.IsNullOrEmpty(path)) path = Path.Combine(Path.GetTempPath(), "spw-folia-shot.png");
            try
            {
                string directory = Path.GetDirectoryName(Path.GetFullPath(path));
                if (!string.IsNullOrEmpty(directory)) Directory.CreateDirectory(directory);
                using (FileStream stream = new FileStream(path, FileMode.Create, FileAccess.Write))
                {
                    await webView.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, stream);
                }
                FileInfo info = new FileInfo(path);
                log.Log("info", "screenshot path=" + Path.GetFullPath(path) + " bytes=" + info.Length + " atMs=" + clock.ElapsedMilliseconds);
            }
            catch (Exception ex) { log.Error("screenshot", ex); }
        }

        private async void TryExec(string script)
        {
            try
            {
                if (!webviewReady || webView.CoreWebView2 == null) return;
                string result = await webView.CoreWebView2.ExecuteScriptAsync(script);
                log.WriteLine("{\"t\":\"eval-result\",\"value\":\"" + JsonUtil.Escape(result ?? "null") + "\"}");
            }
            catch (Exception ex) { log.Error("execute-script", ex); }
        }

        private void SendClosed()
        {
            if (closedSent) return;
            closedSent = true;
            log.WriteLine("{\"t\":\"closed\",\"reason\":\"" + JsonUtil.Escape(closeReason) + "\"}");
        }

        private void CloseWith(string reason, int code)
        {
            if (closing) return; // teardown already running: keep the first reason/code
            closeReason = reason;
            exitCode = code;
            SafeBeginInvoke(delegate { try { if (!IsDisposed) Close(); } catch (Exception) { } });
        }

        private void Stop(int code)
        {
            CloseWith("error", code);
        }

        private void SafeBeginInvoke(Action action)
        {
            try
            {
                if (IsHandleCreated && !IsDisposed) BeginInvoke(action);
            }
            catch (Exception) { }
        }
    }
}

// ---------------------------------------------------------------------------
// v0.1.7b: player-page transparency escape hatch
// ---------------------------------------------------------------------------

    /// <summary>
    /// v0.1.8b: invisible (alpha 1/255) layered window that covers the transparent player window. It is
    /// NOT colour-keyed, so it still receives mouse input, and forwards every event into the WebView2
    /// input child window. That makes the transparent player page clickable while the desktop keeps
    /// showing through wherever the page paints transparent.
    ///
    /// v0.2.2 (SPW-island shaped input peer): the window region IS the hit test — ApplyHitRegion
    /// unions the page's interactive rectangles into a SetWindowRgn shape, so input outside them falls
    /// through to the window below natively (right-click, wheel, hover and drags included). While a
    /// button is held the region is dropped so a drag keeps receiving its moves and cannot be
    /// swallowed when the pointer leaves one rectangle.
    /// </summary>
    internal sealed class TransparencyInputCatcher : Form
    {
        /// <summary>issue #24: what the window region currently means. Three distinct states, because
        /// `null` used to mean both "whole window" and "nothing" and that ambiguity was the bug.</summary>
        private enum RegionMode
        {
            WholeWindow,
            HitRects
        }

        private const int WS_EX_LAYERED = 0x00080000;
        private const int WS_EX_NOACTIVATE = 0x08000000;
        private const int WS_EX_TOOLWINDOW = 0x00000080;
        private const int LWA_ALPHA = 0x00000002;
        private const int WM_MOUSEMOVE = 0x0200;
        private const int WM_LBUTTONDOWN = 0x0201;
        private const int WM_LBUTTONUP = 0x0202;
        private const int WM_RBUTTONDOWN = 0x0204;
        private const int WM_RBUTTONUP = 0x0205;
        private const int WM_MOUSEWHEEL = 0x020A;
        private const int WM_XBUTTONDOWN = 0x020B;
        private const int WM_XBUTTONUP = 0x020C;

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool SetLayeredWindowAttributes(IntPtr hWnd, uint colorKey, byte alpha, int flags);

        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool ScreenToClient(IntPtr hWnd, ref NativePoint pt);

        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        private struct NativePoint
        {
            public int X;
            public int Y;
        }

        private const int VK_LBUTTON = 0x01;
        private const int VK_RBUTTON = 0x02;
        private const int RGN_OR = 2;

        [System.Runtime.InteropServices.DllImport("gdi32.dll")]
        private static extern IntPtr CreateRectRgn(int x1, int y1, int x2, int y2);

        [System.Runtime.InteropServices.DllImport("gdi32.dll")]
        private static extern int CombineRgn(IntPtr hDest, IntPtr hSrc1, IntPtr hSrc2, int fnCombineMode);

        [System.Runtime.InteropServices.DllImport("gdi32.dll")]
        private static extern bool DeleteObject(IntPtr hObject);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern int SetWindowRgn(IntPtr hWnd, IntPtr hRgn, bool bRedraw);

        // issue #24: the catcher must sit above the player window, otherwise it never sees a click.
        private const uint SWP_NOSIZE = 0x0001;
        private const uint SWP_NOMOVE = 0x0002;
        private const uint SWP_NOACTIVATE = 0x0010;

        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint uFlags);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern short GetAsyncKeyState(int vKey);

        private readonly Func<IntPtr> target;
        private int buttonsDown;
        private bool dragActive;
        private List<Rectangle> lastRegionRects;
        // issue #24: the region's *meaning* is kept separately from the rects, so handle recreation and
        // every later Apply* call can never confuse "whole window" with "empty" (see ApplyHitRegion).
        private RegionMode regionMode = RegionMode.WholeWindow;

        /// <summary>Raised when the held-button state changes (true = drag in progress).</summary>
        public Action<bool> DragStateChanged;

        public TransparencyInputCatcher(Func<IntPtr> inputHandle)
        {
            target = inputHandle;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            TopMost = true;
            BackColor = Color.Black;
            AutoScaleMode = AutoScaleMode.None;
            TabStop = false;
            SetStyle(ControlStyles.Selectable, false);
        }

        protected override bool ShowWithoutActivation
        {
            get { return true; }
        }

        /// <summary>
        /// issue #24: puts this window at the top of its z-order band without activating it.
        /// `Form.BringToFront()` is not enough here: it is a no-op while the window is still hidden
        /// (which is how the caller used to invoke it) and it cannot lift the window above a sibling
        /// that was itself re-raised later by ApplyWindowGeometry's TopMost assignment. An explicit
        /// SetWindowPos(HWND_TOPMOST) is idempotent and works whether or not the window is visible.
        /// </summary>
        public void RaiseAboveSiblings()
        {
            if (!IsHandleCreated) return;
            try
            {
                // HWND_TOPMOST = -1, SWP_NOMOVE|SWP_NOSIZE|SWP_NOACTIVATE
                SetWindowPos(Handle, new IntPtr(-1), 0, 0, 0, 0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            }
            catch (Exception) { }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW;
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            // alpha 1/255 is invisible to the eye but keeps the window hit-testable
            SetLayeredWindowAttributes(Handle, 0, 1, LWA_ALPHA);
            // v0.2.2: handle recreation drops the window region — put the last shape back.
            // issue #24: a handle recreated *before* the first ApplyHitRegion has no remembered shape,
            // and the old `ApplyHitRegion(lastRegionRects)` call then passed null = whole window, i.e.
            // it reintroduced the very fail-open this fix removes. Replay the remembered shape when
            // there is one, otherwise stay fail-closed with an explicit empty region.
            if (lastRegionRects != null) ApplyHitRegion(lastRegionRects);
            else if (regionMode == RegionMode.HitRects) ApplyEmptyRegion();
        }

        protected override void WndProc(ref Message m)
        {
            if (Forward(ref m)) return;
            base.WndProc(ref m);
        }

        private bool Forward(ref Message m)
        {
            int msg = m.Msg;
            if (msg != WM_MOUSEMOVE && msg != WM_LBUTTONDOWN && msg != WM_LBUTTONUP
                && msg != WM_RBUTTONDOWN && msg != WM_RBUTTONUP && msg != WM_MOUSEWHEEL
                && msg != WM_XBUTTONDOWN && msg != WM_XBUTTONUP) return false;

            // v0.1.10: never narrow a message parameter with IntPtr.ToInt32(). On x64 .NET that is a
            // *checked* conversion and Win32 hands us WPARAM/LPARAM zero-extended to 64 bits, so any
            // param whose low dword has bit 31 set (a negative mouse-wheel delta, a negative screen
            // coordinate, ...) threw OverflowException straight out of WndProc - the v0.1.9 crash.
            // ToInt64() + unchecked cast keeps the low 32 bits and cannot throw.
            int lp = unchecked((int)m.LParam.ToInt64());
            NativePoint pt = new NativePoint();
            if (msg == WM_MOUSEWHEEL)
            {
                // WM_MOUSEWHEEL: LOWORD(wParam) = key state, HIWORD(wParam) = signed wheel delta,
                // lParam = *screen* coordinates (not client, and not the delta).
                pt.X = (short)(lp & 0xFFFF);
                pt.Y = (short)((lp >> 16) & 0xFFFF);
            }
            else
            {
                pt.X = (short)(lp & 0xFFFF);
                pt.Y = (short)((lp >> 16) & 0xFFFF);
                Point screen = PointToScreen(new Point(pt.X, pt.Y));
                pt.X = screen.X;
                pt.Y = screen.Y;
            }
            // v0.2.2: the window region already decided that this point belongs to the page, so
            // everything arriving here is forwarded — no software hit test, no synthetic replay.
            // v0.3.0: XBUTTON1/XBUTTON2 are forwarded too, so the page's window-level mousedown
            // handler sees the mouse side "back" button (DOM button 3) and can exit Folia mode.
            if (msg == WM_MOUSEMOVE) HealDragState();
            if (msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN) BeginDrag();
            bool up = msg == WM_LBUTTONUP || msg == WM_RBUTTONUP;
            IntPtr targetHandle = target();
            if (targetHandle != IntPtr.Zero)
            {
                if (msg == WM_MOUSEWHEEL)
                {
                    // Forward verbatim: the page's input window expects the cursor position in screen
                    // coordinates and the wheel delta in HIWORD(wParam), exactly as Windows wrote them.
                    SendMessage(targetHandle, (uint)msg, m.WParam, m.LParam);
                }
                else
                {
                    ScreenToClient(targetHandle, ref pt);
                    SendMessage(targetHandle, (uint)msg, m.WParam, MakeLParam(pt.X, pt.Y));
                }
            }
            if (up) EndDrag();
            return true;
        }

        /// <summary>First button down: keep the whole window until every button is back up.</summary>
        private void BeginDrag()
        {
            if (buttonsDown < 0) buttonsDown = 0;
            buttonsDown++;
            if (dragActive) return;
            dragActive = true;
            Action<bool> changed = DragStateChanged;
            if (changed != null) changed(true);
        }

        private void EndDrag()
        {
            if (buttonsDown > 0) buttonsDown--;
            if (!dragActive || buttonsDown > 0) return;
            dragActive = false;
            Action<bool> changed = DragStateChanged;
            if (changed != null) changed(false);
        }

        /// <summary>
        /// Self-heal for a lost button-up (e.g. the WebView2 input window took mouse capture and ate
        /// it): the next move checks the real button state and drops the drag when nothing is held,
        /// so the catcher region can never stay expanded forever.
        /// </summary>
        private void HealDragState()
        {
            if (!dragActive) return;
            bool held = (GetAsyncKeyState(VK_LBUTTON) & 0x8000) != 0
                || (GetAsyncKeyState(VK_RBUTTON) & 0x8000) != 0;
            if (held) return;
            buttonsDown = 0;
            dragActive = false;
            Action<bool> changed = DragStateChanged;
            if (changed != null) changed(false);
        }

        /// <summary>
        /// issue #24: the whole window is clickable again — passthrough is off, or a button is held and
        /// the drag must not be able to leave the window. This is the ONLY path that removes the region
        /// (SetWindowRgn with IntPtr.Zero); it is explicit so "no region" can no longer be produced by
        /// accident from an empty rect list.
        /// </summary>
        public void ApplyWholeWindowRegion()
        {
            regionMode = RegionMode.WholeWindow;
            lastRegionRects = null;
            if (!IsHandleCreated) return;
            try { SetWindowRgn(Handle, IntPtr.Zero, true); }
            catch (Exception) { }
        }

        /// <summary>
        /// issue #24: fail-closed. An *explicitly empty* HRGN (CreateRectRgn(0,0,0,0)) rather than
        /// null/IntPtr.Zero: SetWindowRgn with a real (empty) region makes the window hit-test
        /// nowhere, while IntPtr.Zero would remove the region and make it hit-test everywhere.
        /// Ownership: the HRGN handed to SetWindowRgn belongs to the system afterwards (MSDN), so it
        /// is not deleted here; only a failed hand-off is.
        /// </summary>
        public void ApplyEmptyRegion()
        {
            regionMode = RegionMode.HitRects;
            lastRegionRects = new List<Rectangle>();
            if (!IsHandleCreated) return;
            IntPtr empty = IntPtr.Zero;
            try
            {
                empty = CreateRectRgn(0, 0, 0, 0);
                if (empty == IntPtr.Zero) return;
                if (SetWindowRgn(Handle, empty, true) != 0) empty = IntPtr.Zero;
            }
            catch (Exception) { }
            finally
            {
                if (empty != IntPtr.Zero) DeleteObject(empty);
            }
        }

        /// <summary>
        /// v0.2.2: the window region IS the hit test (SPW-island's shaped input peer). rects is the
        /// union of the page's interactive rectangles in window pixels; input outside it falls through
        /// to the window below at OS hit-test level. null/empty = whole window (fail-open).
        /// Ownership: the HRGN handed to SetWindowRgn is owned by the system afterwards (MSDN), so it
        /// is never deleted here; only the temporary CombineRgn operands are.
        ///
        /// issue #24: an empty or all-clipped `rects` no longer degenerates into a full-window region.
        /// When no rectangle survives, this lands on the explicit empty region (fail-closed) instead of
        /// leaving `combined` at IntPtr.Zero — the second half of the same bug. Callers that really
        /// mean "whole window" now say so with ApplyWholeWindowRegion().
        /// </summary>
        public void ApplyHitRegion(List<Rectangle> rects)
        {
            regionMode = RegionMode.HitRects;
            lastRegionRects = rects;
            if (!IsHandleCreated) return;
            IntPtr combined = IntPtr.Zero;
            try
            {
                if (rects != null)
                {
                    for (int i = 0; i < rects.Count; i++)
                    {
                        Rectangle r = rects[i];
                        if (r.Width <= 0 || r.Height <= 0) continue;
                        IntPtr one = CreateRectRgn(r.Left, r.Top, r.Right, r.Bottom);
                        if (one == IntPtr.Zero) continue;
                        if (combined == IntPtr.Zero) { combined = one; continue; }
                        IntPtr next = CreateRectRgn(0, 0, 0, 0);
                        if (next != IntPtr.Zero)
                        {
                            CombineRgn(next, combined, one, RGN_OR);
                            DeleteObject(combined);
                            combined = next;
                        }
                        DeleteObject(one);
                    }
                }
                // issue #24: nothing survived -> hand over a real empty region, never IntPtr.Zero.
                if (combined == IntPtr.Zero)
                {
                    IntPtr empty = CreateRectRgn(0, 0, 0, 0);
                    if (empty != IntPtr.Zero)
                    {
                        if (SetWindowRgn(Handle, empty, true) != 0) empty = IntPtr.Zero;
                        if (empty != IntPtr.Zero) DeleteObject(empty);
                    }
                    return;
                }
                if (SetWindowRgn(Handle, combined, true) != 0) combined = IntPtr.Zero;
            }
            catch (Exception) { }
            finally
            {
                if (combined != IntPtr.Zero) DeleteObject(combined);
            }
        }
        private static IntPtr MakeLParam(int x, int y)
        {
            // MAKELPARAM: mask both halves so negative/large values cannot corrupt the high word.
            return (IntPtr)(((y & 0xFFFF) << 16) | (x & 0xFFFF));
        }
    }
