# chess-review

把国际象棋 PGN（Chess.com 等）变成**单文件、离线、可交互的胜率复盘 HTML**。

- Stockfish 19 逐手分析（默认深度 18、4 个并行 worker）
- 胜率条 + 实时胜率曲线、着法评价（最佳 / 不精确 / 失误 / 漏着）、引擎首选主变、关键转折
- 棋盘回放：滑动动画与音效、翻转随动、`#ply` 锚点
- **分支试走**：在任意局面直接点棋子走其他着法即开一条变着分支；变着局面由页面内嵌的 Stockfish 19 Lite 在浏览器里实时评估（约 0.65 秒/次），可切换 / 删除多条分支、点引擎 PV 一键进变着
- 将杀动画：被将死的王弹一下 + CHECKMATE 字样

生成结果是单个 HTML（约 2.7MB，所有资源内嵌），双击即可离线打开。

## 使用

需要 Node.js 18+。

```bash
npm install
node analyze.js game.pgn game.json     # Stockfish 19 分析（默认 DEPTH=18、WORKERS=4）
node build.js game.html game.json      # 生成单文件复盘页
```

- `DEPTH=13` 可加快分析，`WORKERS=1` 关闭并行。
- 昵称替换：编辑 `aliases.json`，把 PGN 里的用户名映射成显示名，如 `{"some_nick": "显示名"}`。

## 结构

| 文件 | 说明 |
|---|---|
| `analyze.js` | PGN → analysis JSON（Stockfish 19 WASM，worker_threads 并行） |
| `build.js` | analysis JSON + `template.html` + 素材 → 单文件 HTML（内嵌 chess.js、Stockfish 19 Lite、棋子、音效） |
| `template.html` | 复盘页本体（纯前端单文件，无外部依赖） |
| `pieces_neo_webp/`、`sounds/` | 棋子与音效素材 |
| `aliases.json` | 昵称映射 |

## 说明

- 仅供复盘、学习使用；请勿在对局中使用引擎辅助。
- 第三方组件：Stockfish 19（GPLv3，含内嵌的 lite single WASM）、chess.js（BSD-2-Clause）；棋子为 Chess.com Neo 主题素材、音效来自 Lichess 开源 standard 音效集，仅供个人学习使用。
