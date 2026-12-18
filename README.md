# chess-review

把国际象棋 PGN（Chess.com 等）变成**单文件、离线、可交互的胜率复盘 HTML**。

![主界面](screenshots/main.png)

## 亮点

- **复刻 Chess.com 的棋盘与 Neo 默认棋子**：绿白棋盘（`#ebecd0` / `#739552`）+ Chess.com Neo 棋子，木质配色主题
- **音效**：Lichess 开源 standard 音效（移动 / 吃子 / 将军 / 升变 / 终局），前进、回退都带音效
- **直观的胜率图**：左侧胜率条 + 实时胜率曲线（下方白色 = 白方胜率，上方深色 = 黑方胜率；翻转棋盘时上下随动），带关键转折标注，可悬停 / 拖动跳转
- **分支试走（branch）**：在棋盘任意局面直接点棋子走其他着法即开一条变着分支；变着局面由页面内嵌的 **Stockfish 19 Lite** 在浏览器里实时评估（约 0.65 秒/次：胜率条、分值、深度、引擎首选 PV 全活）；可切换 / 删除多条分支、点引擎 PV 一键进变着、顶部变着条逐步可点
- **Stockfish 19 逐手分析**：默认深度 18、4 个并行 worker；着法评价（最佳 / 不精确 / 失误 / 漏着）、关键转折、估算准确率
- **将杀动画**：被将死的王弹一下 + CHECKMATE 字样
- 输出为单个 HTML（约 2.7MB，资源全部内嵌），双击即可离线打开

**分支试走**

![分支试走](screenshots/branch.png)

**将杀动画**

![将杀动画](screenshots/mate.png)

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
