<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <strong>日本語</strong> · <a href="README.es.md">Español</a> · <a href="README.fa.md">فارسی</a> · <a href="https://irdcode.github.io/antigravity-context-monitor/">Docs Page</a>
</p>

<p align="center">
  <img src="assets/hero.svg" alt="Antigravity Context Monitor v2.1 — Google Antigravity Desktop 用リアルタイムコンテキストモニター" width="100%">
</p>

# Antigravity Context Monitor

**Google Antigravity Desktop 向けのリアルタイムコンテキストウィンドウ監視、自動圧縮（`CHECKPOINT`）ガード、7カテゴリ別トークン内訳、Prompt Cache 可視化、Subagent 分離追跡、およびマルチモデル切り替えガード（`v2.1.1`）。**

Google Antigravity は `Orchestrator` モードで Planning / Execution モデルを切り替え、`invoke_subagent` により重い処理を子セッションへ分離する非同期アーキテクチャを採用しているため、UI 上に生のトークン残量が表示されません。しかしローカルのセッションログ（`~/.gemini/antigravity/brain/<convId>/.system_generated/logs/transcript.jsonl`）には正確な `input_tokens`・`cache_read_tokens`・`output_tokens` と圧縮チェックポイントが記録されています。

**`antigravity-context-monitor`** はネットワーク通信を一切行わずローカルログを読み取るだけで、アカウントの安全性を保ったまま高精度なコンテキスト監視を提供します。

<p align="center">
  <img src="assets/architecture.svg" alt="3段階の完全オフライン読み取り専用テレメトリ構成 v2.1" width="100%">
</p>

---

## v2.1.1 の主な機能

- **自動再パッチ時の Windows ネイティブトースト通知（`v2.1.1`）:** `before-quit-for-update` 更新サイクルでインストーラー完了後に起動した新しい純正インスタンスを閉じる瞬間（新しいインスタンスが現れない場合はパッチ適用開始前）に、`src/post-update-repatch.mjs` が Antigravity 自身のアプリ ID で無音トースト（`Antigravity is updating` / `Re-applying your mods. Antigravity will reopen automatically.`）を1回だけ通知します（上限付き待機で終了・再パッチ・再起動を遅延させず、repatcher 開始時・手動終了・手動起動・古い pending スキップ時には表示されません）。

- **Antigravity Desktop `v2.41.3` 実機検証済み（マルチアンカー互換）:** **`v2.41.3`** で実機動作確認済み、`v2.32.x`–`v2.41.3` に対応（`loadHubWindowUrl` および旧 `loadURL` フック）。`SHA-256` ペイロード検証により `--if-needed` で自動アップグレードします。
- **正確な API 実測 + 自動圧縮（`CHECKPOINT`）ガード:** 最新の `PLANNER_RESPONSE`（`input_tokens + cache_read_tokens + output_tokens`）から実使用量を算出。ブラウザチェックポイントや `step_index` 巻き戻し（`Rewinds`）と本物の自動圧縮（`Compacts`・履歴付き）を厳密に区別し、圧縮閾値（`1M` は `~500k`、`claude-1m_840k` は `840k`、`200k`/`128k` は `85%`）と警告スライダー（`30–95%`）を提供します。
- **36公式モデル内蔵 + 自動検出 + カスタム上限:** `GPT-OSS 120B/20B`（`128k`）、`Claude 5.5`（`200k` / `Max`・動的 `1M`/`840k`）、`Gemini 4 Neon/Carbon/Hydrogen/Argon`、`Gemini 3.x`、各種 `Orchestrator`（`1M`）を収録。将来のモデルもログと UI から自動検出し、設定パネルから個別の上限をカスタマイズできます。
- **カスタム Combobox・コールドスタート読み込み表示・Light/Dark 同期・ログイン保護:** ネイティブ `<select>` を廃止し検索可能な ARIA Combobox を採用。Antigravity 本体の Light / Dark テーマへ自動追従し、コールドスタート時は偽のゼロではなく読み込み状態（`Ctx —` / `Syncing…`）を表示し、本物の新規チャットのみ `0 / <tier> · Ready` を表示します。ログイン画面では自動非表示になり、同時に開くドロワーは1つのみで、外側クリックまたは `Escape` で閉じます。
- **7カテゴリ別トークン内訳と2つの統一UI:** `System & Rules`、`MCP Servers & Tools`、`Skills & Plugins`、`Files & Codebase`、`Terminal & Tasks`、`Chat Messages`、`Reasoning & Subagents` へ合計 100% 配分。タイトルバー常駐メーター（**`Alt+C`** / `⌥C`）と公式 `sidecar_sdk` サイドパネルで同一UIキットを共有します。

---

## クイックスタート (Windows)

1. 本リポジトリをクローンまたはダウンロードし、**Node.js `>= 20.0.0`** が導入された環境で **`Launch-All-Antigravity-Mods.bat`** を実行します（Node `>= 20` 確認と `@electron/asar` 自動導入を含みます）。
2. **単体動作と兄弟リポジトリ連携（6つのランチャーファイル）:** 単体クローンで親フォルダのラッパーに依存せずそのまま動作します（`Launch-All-Antigravity-Mods.bat`、`Diagnose-All-Antigravity-Mods.bat`、`Restore-All-Antigravity-Mods.bat`、`Enable-AutoPatch.bat`、`Disable-AutoPatch.bat`、`launch-all-antigravity-mods.ps1`）。隣に兄弟リポジトリ **`antigravity-persian-rtl`**（`antigravity-rtl`）がある場合は、両方を自動検出し、レジストリ順（RTL → Context Monitor）で同時に管理します。
3. **`Diagnose-All-Antigravity-Mods.bat`** でヘルスチェック（`doctor`）、**`Restore-All-Antigravity-Mods.bat`** で純正状態への完全復元が可能です。
4. **自動再パッチ・更新トースト通知と任意のフォールバック層:** パッチ適用時に Electron 更新フック（`before-quit-for-update` / `will-quit`）およびバックグラウンド再パッチャー（`src/post-update-repatch.mjs`）が組み込まれ、`before-quit-for-update` サイクルでインストーラー後に開いた新規インスタンスを閉じるタイミング（新規インスタンスがない場合はパッチ直前）に Antigravity のアプリ ID で無音トーストを1回表示します（失敗時も終了・再パッチ・再起動を遅延させず、repatcher 開始時・手動終了・古い pending スキップ時は通知しません）。サイレントショートカットおよび `AtLogon` タスクのフォールバック層は**既定でオフ（任意）**であり、**`Enable-AutoPatch.bat`**（任意 `--with-logon-task`）でのみ有効化、**`Disable-AutoPatch.bat`** で無効化できます。
5. ショートカット: **`Alt+C`**（`⌥C`）で Context Monitor を開閉（外側クリックまたは **`Escape`** で閉じます）。`antigravity-persian-rtl` 併用時は同時に1つのドロワーのみ開き、**`Alt+R`** で RTL ドロワー開閉・**`Alt+Shift+R`** で RTL の即時切り替えが可能です。

## CLI コマンド (Windows / macOS / Linux)

```bash
npm install --omit=dev
npm run doctor                 # 非破壊ヘルスチェック
npm run patch                  # app.asar パッチ適用 + Sidecar 同期
npm run sync                   # Sidecar ファイルの即時同期
npm run analyze -- --json      # CLI 上でコンテキスト解析結果を出力
node src/patcher.mjs autopatch status
node src/patcher.mjs autopatch enable   # 任意のサイレントショートカット層を有効化（--with-logon-task 追加可）
node src/patcher.mjs autopatch disable  # サイレントショートカット層と AtLogon タスクを無効化
npm run restore                # 純正状態へ復元
npm test                       # 全31自動テストの実行
```

## ライセンス

**GPL-3.0-only**（作者表示に関する追加条項付き）— `Copyright (c) 2026 Kiarash Javanbakht (IRDcode)`。すべての複製物および改変版は同じライセンスでオープンソースのまま公開し、[NOTICE](NOTICE) ファイルと作者表示を保持し、改変したことを明示し、本プロジェクトの名称を自らの名称として使用してはなりません。[LICENSE](LICENSE)、[NOTICE](NOTICE)、[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を参照してください。
