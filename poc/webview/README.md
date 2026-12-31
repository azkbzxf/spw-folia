# WebView 宿主与上游产物

这个目录是 `spw-folia-host.exe` 的源码与上游 Folia 产物的本地暂存区。

| 路径 | 说明 |
| --- | --- |
| `host/` | 原生宿主 C# 源码（`Program.cs`、`HostForm.cs`、`Shim.js`、`Overlay.js` 等）与 `build.sh` |
| `host/audio/` | WASAPI 环回与 FFT 分析器源码，随宿主一起编译 |
| `host/build/` | `build.sh` 输出（exe、config 与三个 WebView2 dll），`packaging/build-package.sh` 的输入 |
| `shared/demoData.mjs` | `--demo` 用的合成歌词/曲目数据，`build.sh` 据此生成 `DefaultConfig.json` |
| `dist/` | 上游 Folia web 构建产物（不入库），`packaging/tools/stage-web.mjs` 的输入 |
| `tools/` | 本机 WebView2 SDK 等构建期工具（不入库） |

重新构建宿主：`bash poc/webview/host/build.sh`。协议与命令行参数见 [`docs/host-app.md`](../../docs/host-app.md) 与
[`docs/protocol.md`](../../docs/protocol.md)。
