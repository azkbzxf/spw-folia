# 打包与发布

当前版本 **v1.0.0**（内嵌 Folia 0.8.6，20 种样式）。本文说明发布物组成、构建顺序、组装命令与发版检查表。

## 1. 发布物是什么

`.spmod` 是一个 zip，解开后就是 SPW 的插件目录：

```text
classes/ + lib/                 # Gradle 构建的插件 jar 与元数据
web/                            # 完整 Folia 0.8.6 产物 + 设置岛 + 许可证
native/                         # spw-folia-host.exe、exe.config 与三个 WebView2 dll
licenses/                       # AGPL-3.0、AUDIO-MIT、NOTICE、THIRD-PARTY、SOURCE-OFFER 等
```

本地安装布局：

```text
%APPDATA%\Salt Player for Windows\workshop\plugins\spw-folia\
  enabled.txt / permissions.json
  <插件元数据 + jar>            # 来自 spw-folia/（Gradle 构建）
  native\spw-folia-host.exe     # 必须与三个 dll、exe.config 同目录
  web\…  licenses\…
```

**不要**把 `packaging/tools/`、`packaging/out/`、`packaging/testdata/` 或任何报告打进 `.spmod`。

当前 v1.0.0 的 payload（解压后）：

| 区域 | 文件数 | 字节 |
| --- | --- | --- |
| `web/`（完整 Folia 0.8.6 产物 + 设置岛 + 脚本审计副本） | 3,976 | 38,655,273 |
| `native/` | 5 | 1,180,126 |
| `licenses/` | 7 | 50,657 |
| `classes/`（Gradle 构建的插件类与元数据） | 124 | 1,084,562 |
| **合计** | **4,112** | **40,970,618**（压缩后 17,270,077 B） |

`web/` 必须是**完整**的 Folia 产物：Folia 按样式动态 `import()` 渲染器 chunk，只拷冷启动闭包会让非默认样式黑屏。`packaging/tools/stage-web.mjs` 因此整树复制，并在缺少按样式 chunk 时硬失败；只排除 PWA 三件套与本地 `.bak`。

## 2. 构建前置

按顺序执行，顺序本身就是正确性：

```bash
# 1) 宿主 exe + dll（改过 poc/webview/host/** 才需要）
bash poc/webview/host/build.sh            # -> poc/webview/host/build/

# 2) 设置岛（改过 poc/settings-ui/** 才需要）
cd poc/settings-ui && pnpm build && cd ../..

# 3) Folia 产物：poc/webview/dist/dist（上游构建，见 docs/upstream-sync.md）
```

- `packaging/native` 与 `packaging/licenses` 是生成目录，只改真源：宿主来自 `poc/webview/host/build/`，声明文本来自 `packaging/licenses-src/`。
- **先刷新 `packaging/native`，再构建插件**；反了会把旧宿主装进包。
- `build.sh` 会改写 tracked 的 `DefaultConfig.json` 的 `updatedAt`，构建后还原。
- `csc.exe` 不是确定性编译器：同一份源码两次导出的 exe 可能差几十字节。装配、插件包与暂存树是可复现的，宿主 exe 不保证逐字节可复现。

## 3. 组装

```bash
bash packaging/build-package.sh          # 1. 暂存 web/native/licenses + 体积报告 + 校验和

cd spw-folia && ./gradlew.bat plugin     # 2. 插件类（含 META-INF 清单）

cd .. && python packaging/tools/assemble-release.py \
  --spmod spw-folia/build/libs/plugin-dev.spw.folia-1.0.0.spmod \
  --staging packaging --out dist/release --name spw-folia-1.0.0.spmod
```

`build-package.sh`（幂等）依次做：`stage-web.mjs` → `apply-image-overrides.mjs` → 拷 native → 拷 licenses → `size-report.json` → `SHA256SUMS.txt`。任何输入缺失都会硬失败。

`assemble-release.py` 把 Gradle 产物解包后与暂存树合并成确定性 zip，并写 `dist/release/<name>.json` 旁车（字节数、条目数、sha256、插件版本、权限），同时检查用户下载门限。

## 4. 体积门限

| 门限 | 位置 | 数值 |
| --- | --- | --- |
| 暂存目录（未压缩） | `packaging/tools/size-report.mjs` | 40 MB（超限只在报告里标 `OVER`，不中断） |
| 用户下载的 `.spmod` | `packaging/tools/assemble-release.py` | 18 MB（超限 `exit 1`，拒绝出包） |

数字对不上先看 `size-report.json` 的 `biggest`，别急着调大阈值——设置岛误引整个渲染器注册表一次就能多出约 7 MB。

## 5. 发布检查表

1. 构建输入是新的：宿主、设置岛、Folia 产物都按 §2 重新产出。
2. `bash packaging/build-package.sh` → 暂存干净、`size-report.json` 未超警戒线、`SHA256SUMS.txt` 已重写。
3. 用 `assemble-release.py` 出包，`licenses/` 必须留在包内；核对旁车里的字节数、条目数与 sha256。
4. 在真实 SPW 安装里冒烟组装好的 `.spmod`：菜单 → 全屏、首次运行设置、ESC、切歌、暂停 / 跳转、「出现问题」能打开日志文件夹。
5. 记录到 release notes：插件版本、宿主 exe 的 sha256、Folia 版本（当前 0.8.6）、WebView2 SDK 与实测 Runtime 版本、设置岛构建。
6. 三件资产上传（`.spmod` + `.spmod.json` + `SHA256SUMS-<tag>.txt`），然后显式把 Release 标为 Latest（`gh release edit <tag> --latest`）。**上传成功即闭环，不要再 `gh release download` 回读复算 sha256**；要留证据就用一次 `gh release view <tag> --json assets` 读 `digest` 与本地 sha256 比对。
7. 包内无凭据（`packaging/` 不含任何 token / cookie）。
8. 文档改动后人工核对本地链接没有指向已删除的文件。

> 版本号散落三处，一次升级要改全：`build.gradle.kts` 的 `version`、`PluginVersion`、`FoliaPlugin.PLUGIN_VERSION`。

## 6. 发布产物台账

| 版本 | `.spmod` 字节 | 条目 | sha256 | 发布状态 |
| --- | --- | --- | --- | --- |
| **v1.0.0** | **17,270,077** | **4,112** | `6ef20f7d68552c704fad7eabf075a3c59d9142b7a63b78a10693a2f1a66eb625` | **当前（2026-12-31 正式版；修复播放状态变化时歌词画面来回抽搐；内嵌 Folia 0.8.6，20 种样式）** |

历史版本的更新说明与产物信息见 GitHub Releases 与 Git 历史。
