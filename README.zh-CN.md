<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong> · <a href="README.ja.md">日本語</a> · <a href="README.es.md">Español</a> · <a href="README.fa.md">فارسی</a> · <a href="https://irdcode.github.io/antigravity-context-monitor/">Docs Page</a>
</p>

<p align="center">
  <img src="assets/hero.svg" alt="Antigravity Context Monitor v2.1 — Google Antigravity Desktop 实时上下文窗口与自动压缩监控面板" width="100%">
</p>

# Antigravity Context Monitor

**适用于 Google Antigravity Desktop 的实时会话上下文窗口监控器、自动压缩（`CHECKPOINT`）预警守卫、7 类 Token 占用明细、Prompt Cache 命中率统计、子智能体隔离追踪与多模型切换防溢出守卫（`v2.1.1`）。**

不同于 Claude Code 等单循环终端工具，Google Antigravity 在 `Orchestrator` 模式下会在规划模型与执行模型之间切换，并通过 `invoke_subagent` 在独立子会话中执行检索和浏览器任务，同时在界面上隐藏了底层 Token 计数器。但 Antigravity 会在本地会话日志（`~/.gemini/antigravity/brain/<convId>/.system_generated/logs/transcript.jsonl`）中精确记录每一步的 `input_tokens`、`cache_read_tokens`、`output_tokens` 与压缩检查点。

**`antigravity-context-monitor`** 以完全只读、零网络请求的方式读取这些本地日志，在不篡改请求、不接触账号令牌的前提下提供原生的上下文监控视图。

<p align="center">
  <img src="assets/architecture.svg" alt="三阶段离线只读遥测架构图 v2.1" width="100%">
</p>

---

## v2.1.1 核心特性

- **自动更新重补丁 Windows 原生 Toast 通知（`v2.1.1`）：** 在 `before-quit-for-update` 更新周期中，当安装器结束后关闭新启动的原版实例的瞬间（若未出现新实例则在开始打补丁前），`src/post-update-repatch.mjs` 使用 Antigravity 自身已注册的应用身份发送一条静音原生 Windows 通知（`Antigravity is updating` / `Re-applying your mods. Antigravity will reopen automatically.`），采用有界分离等待，通知失败或超时绝不延迟关闭、重补丁与自动重启（repatcher 启动时、手动关闭、手动启动或跳过旧版 pending 时不触发）。

- **已在 Antigravity Desktop `v2.41.3` 实机验证（多锚点兼容）：** 实机验证适配 **`v2.41.3`** 并向后兼容 `v2.32.x`–`v2.41.3`（优先挂钩 `v2.34.0+` 的 `loadHubWindowUrl` 并兼容旧 `loadURL`），内置 `SHA-256` 载荷指纹校验以支持 `--if-needed` 自动平滑升级。
- **真实 API Token 计数 + 自动压缩守卫（`CHECKPOINT`）：** 直接读取最新 `PLANNER_RESPONSE` 的 `input_tokens + cache_read_tokens + output_tokens`；精准区分真实会话压缩与浏览器检查点，独立统计 `Compacts`（含压缩前后历史）与 `Rewinds`（`step_index` 回退重试），支持自适应压缩阈值（`1M` 默认 `~500k`、`claude-1m_840k` 为 `840k`、`200k`/`128k` 为 `85%`）与可调告警比例（`30–95%`）。
- **内置 36 个官方模型 + 未来模型自动发现 + 自定义上限：**
  - **GPT-OSS（`128k` 上限 / `80k` 注意力甜点）：** `gpt-oss-120b-medium`、`gpt-oss-20b`
  - **Claude 5.5（`200k` 上限 / `120k` 注意力甜点，动态识别 `1M`/`840k` 变体）：** `claude-opus-5-5-{max,high,medium,low}`、`claude-sonnet-5-5-{max,high,medium,low}`
  - **Gemini 4（`Neon` / `Carbon` / `Hydrogen` / `Argon`）、Gemini 3.x 与 Orchestrator（`1M` 上限 / `~500k` 自动压缩 / `150k` 甜点）**
  - 自动从会话日志与实时界面发现新模型，并可在折叠式 **Settings** 中配置任意模型的自定义上限。
- **统一 UI 组件库、冷启动加载态、主题同步与登录防护：** 彻底替换原生 `<select>`（修复 Windows Electron 白色下拉框问题），支持搜索过滤与键盘导航，实时同步宿主浅色/深色主题；冷启动连接会话日志时先显示加载状态（`Ctx —` / `Syncing…`）而非虚假零值，新建空会话再干净显示 `0 / <tier> · Ready`；在登录界面自动隐藏，同时仅允许打开一个抽屉，点击外部或按 `Escape` 即可关闭。
- **7 类 Token 构成占比（严格对齐 100% 总量）：** 拆分展示 `System & Rules`、`MCP Servers & Tools`、`Skills & Plugins`、`Files & Codebase`、`Terminal & Tasks`、`Chat Messages` 与 `Reasoning & Subagents`。
- **双端原生展示：** 顶部标题栏实时胶囊 + 单列抽屉面板（快捷键 **`Alt+C`** / `⌥C`）以及官方 `sidecar_sdk` 侧边扩展面板。

---

## 快速开始（Windows）

1. 克隆或下载并解压到固定目录（例如 `C:\Tools\antigravity-context-monitor`），需预先安装 **Node.js `>= 20.0.0`**。
2. 双击 **`Launch-All-Antigravity-Mods.bat`**：首次运行自动检查 Node `>= 20`、安装 `@electron/asar`、创建未修改备份 `app.asar.bak`、注入或升级监控面板并同步 Sidecar 插件至 `~/.gemini/config/plugins/context-monitor`，随后启动 `Antigravity.exe`。
3. **独立模式与兄弟扩展联动（共 6 个启动器文件）：** 单独克隆本仓库即可独立运行，不依赖任何外部父目录套件（包含 `Launch-All-Antigravity-Mods.bat`、`Diagnose-All-Antigravity-Mods.bat`、`Restore-All-Antigravity-Mods.bat`、`Enable-AutoPatch.bat`、`Disable-AutoPatch.bat` 与 `launch-all-antigravity-mods.ps1`）；若同级目录旁存在兄弟仓库 **`antigravity-persian-rtl`**（`antigravity-rtl`），所有脚本会自动发现并按注册表顺序（先 RTL 后 Context Monitor）协同管理两个扩展。
4. **自动更新恢复、更新通知与可选备用层：** 打补丁时会内嵌 Electron 更新钩子（`before-quit-for-update` / `will-quit`）及后台重补丁脚本（`src/post-update-repatch.mjs`），在 `before-quit-for-update` 周期中关闭安装器启动的新原版实例时（若无新实例则在打补丁前）使用 Antigravity 应用身份发出一次静音 Windows 通知（失败不延迟关闭与重启，repatcher 启动时、手动关闭/手动启动或跳过旧 pending 不弹窗）；也可随时手动运行 **`Launch-All-Antigravity-Mods.bat`** 重新应用。静默快捷方式与 `AtLogon` 计划任务备用层**默认关闭（可选）**，仅在运行 **`Enable-AutoPatch.bat`**（可选 `--with-logon-task`）时开启，并通过 **`Disable-AutoPatch.bat`** 关闭还原。
5. 使用 **`Diagnose-All-Antigravity-Mods.bat`** 进行无损健康诊断，使用 **`Restore-All-Antigravity-Mods.bat`** 一键还原官方原版。
6. 快捷键：**`Alt+C`**（`⌥C`）打开/关闭上下文面板（点击面板外部或按 **`Escape`** 关闭）；配合 `antigravity-persian-rtl` 使用时，同一时间仅保留一个抽屉打开，**`Alt+R`** 打开 RTL 面板、**`Alt+Shift+R`** 即时切换 RTL。

---

## 命令行用法（Windows / macOS / Linux）

```bash
npm install --omit=dev
npm run doctor                 # 无损健康检查
npm run patch                  # 应用补丁并同步 Sidecar 插件
npm run sync                   # 仅同步 Sidecar 开发文件，不修改 app.asar
npm run analyze -- --json      # 在终端输出当前会话上下文 JSON 报告
node src/patcher.mjs autopatch status
node src/patcher.mjs autopatch enable   # 启用可选的静默快捷方式备用层（可选 --with-logon-task）
node src/patcher.mjs autopatch disable  # 禁用可选的静默快捷方式与 AtLogon 任务
npm run restore                # 安全还原 app.asar
npm test                       # 运行完整 31 项自动测试
```

## 开源许可

基于 **GPL-3.0-only** 开源，并附加署名条款（`Copyright (c) 2026 Kiarash Javanbakht (IRDcode)`）。任何副本和修改版本都必须以相同许可证保持开源、保留 [NOTICE](NOTICE) 文件与作者署名、标明已修改，且不得以本项目名称作为自己的名称。详见 [LICENSE](LICENSE)、[NOTICE](NOTICE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
