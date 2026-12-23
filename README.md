# chess-review

把国际象棋 PGN（Chess.com / Lichess 等）变成**单文件、离线、可交互的胜率复盘 HTML**，同时支持一键部署为**自托管在线复盘站**（内置中英双语界面与双语 AI 点评）。

> **在线体验（Demo）**：[https://chess.olgerx.dev](https://chess.olgerx.dev) · [历史对局档案](https://chess.olgerx.dev/archive)  
> （免口令直接体验：可公开浏览历史档案、打开复盘页、提交 PGN 在线分析与变着试走。）

![主界面](screenshots/main.png)

## 亮点

- **全站中英双语（i18n）与原生体验**：
  - 服务端按 `Accept-Language`（支持 `q` 权重）零闪烁输出 `<html lang>`、页面标题与 OpenGraph 分享卡片（`og:title` / `og:description`），响应带 `Vary: Accept-Language, Cookie`
  - 客户端按浏览器 `navigator.languages` 自动分流，支持右上角 / 品牌旁醒目语言切换胶囊（`中文` / `EN`），离线导出单文件 HTML 也内置语言切换开关
  - 所有日期时间按访客浏览器**本地时区**显示，档案页默认按**上传时间**排序并显式区分「上传时间」与「对局时间」
- **Chess.com 风格时制徽章与棋钟复盘**：
  - 自动解析 PGN `TimeControl` 并在复盘页与档案馆展示 4 档胶囊徽章（超快棋 Bullet / 快棋 Blitz / 中速棋 Rapid / 每日棋 Daily），支持实时搜索
  - 解析 PGN `[%clk]` 棋钟注释并在复盘页还原每一步剩余时间与用时
- **复刻 Chess.com 的棋盘与 Neo 默认棋子**：绿白棋盘（`#ebecd0` / `#739552`）+ Chess.com Neo 棋子，木质配色主题；已修复移动端棋子拖动与胜率图滑动被子元素 `lostpointercapture` 中断及小屏溢出抖动问题
- **音效**：Lichess 开源 standard 音效（移动 / 吃子 / 将军 / 升变 / 终局），前进、回退都带音效
- **直观的胜率图**：左侧胜率条 + 实时胜率曲线（下方白色 = 白方胜率，上方深色 = 黑方胜率；翻转棋盘时上下随动），带关键转折标注，可悬停 / 拖动跳转
- **分支试走（branch）**：在棋盘任意局面直接点棋子走其他着法即开一条变着分支；变着局面由 **Stockfish 19 Lite** 在浏览器里实时评估（胜率条、分值、深度、引擎首选 PV 全活）；可切换 / 删除多条分支、点引擎 PV 一键进变着、顶部变着条逐步可点；最佳着箭头默认关闭，可随时点击高亮按钮开关
- **Stockfish 19 逐手分析**：默认深度 18（自托管 Web 与 CLI 可选 `d14` / `d18` / `d20`）、多 worker 并行；Docker 镜像按 `TARGETARCH` 自动拉取原生 `arm64`/`amd64` Stockfish 19 二进制（未配置 `SF_BIN` 时自动回退 WASM）并启用单局面 `movetime` 上限防止复杂局面超时；传递完整走法历史以正确识别三次重复与 50 步和棋规则；着法评价（最佳 / 不精确 / 失误 / 漏着）、关键转折、估算准确率
- **AI 棋友深度点评（可选，后台异步，中英双语）**：接入任意 OpenAI 兼容大模型 API（如 DeepSeek），Stockfish 完成后立刻进入复盘页，点评在后台异步生成并自动无打扰刷新（保持滚动位置、自动播放与当前分支试走不被打断）；结合**时制与时间紧张度**（区分超快棋与慢棋思路、标注读秒失误），中英文点评并存存储（`commentaryByLang`），切换语种无该语种点评时以醒目横幅引导一键生成；提供整盘定调、关键回合点评跳转，以及**黑白双方二级展开的结构性改进建议**
- **将杀动画**：被将死的王弹一下 + CHECKMATE 字样
- **运维友好**：
  - `POST /api/analyze` 访问来源日志（IP、国家头、`Accept-Language`、结果，不含 PGN/密钥）持久化至 `data/analyze.log`（满 5 MB 自动轮转至 `analyze.log.1`）
  - `/api/health` 暴露 `activeJob`、`queueLength`、`activeCommentary`、`draining`
  - 内置 `SIGTERM` / `SIGINT` 优雅软排水（`stop_grace_period: 90s`）：空闲秒退，撞车时保持所有读请求与 SSE 不断流、新写请求返回 `503` + `Retry-After: 5`，待进行中任务落盘后退出
- **两种使用形态**：
  - **CLI 离线导出**：输出为单个 HTML（约 2.7 MB，资源全部内嵌，含离线引擎与双语切换），双击即可离线打开
  - **自托管 Web 服务**：支持网页上传 / 粘贴 PGN 在线分析（SSE 实时进度 + 断连轮询回退）、按棋局指纹自动去重（同/低深度直接复用，高深度原地升级并保留旧点评直至新点评完成）、默认归档 / 一次性临时分析、分类筛选与实时搜索、分析/管理口令分离、以及一键下载离线单文件 HTML

**分支试走**

![分支试走](screenshots/branch.png)

**将杀动画**

![将杀动画](screenshots/mate.png)

## CLI 使用（离线单文件）

需要 Node.js 20+。

```bash
npm install
node analyze.js game.pgn game.json     # Stockfish 19 分析（默认 DEPTH=18、WORKERS=4）
node build.js game.html game.json      # 生成单文件复盘页
```

- `DEPTH=14` 可加快分析，`WORKERS=1` 关闭并行。
- 昵称替换：编辑 `aliases.json`，把 PGN 里的用户名映射成显示名，如 `{"some_nick": "显示名"}`。

## 自托管 Web 服务（可选）

### 本地启动

```bash
npm install
ANALYZE_PASSCODE=your-analyze-pass ADMIN_PASSCODE=your-admin-pass npm start
# 访问 http://127.0.0.1:3000
```

- `ANALYZE_PASSCODE`（可选）：配置后提交在线分析与补录临时局需要口令；不配置则为免口令开放模式（内置提交限频保护）。
- `ADMIN_PASSCODE`（可选）：配置后档案管理（移动目录、删除对局）需要口令，也兼容分析与补录；若仅配置了 `ANALYZE_PASSCODE` 则回退到 `ANALYZE_PASSCODE`。
- `SF_BIN`（可选）：原生 Stockfish 二进制路径（Docker 镜像默认已内置 `/usr/local/bin/stockfish`）；留空时自动回退到 npm 包内嵌的 Stockfish 19 WASM。
- `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL_NAME` / `LLM_TIMEOUT_MS`（可选）：配置 `LLM_API_KEY` 后启用后台异步 AI 深度点评与黑白双方建议（兼容 OpenAI Chat Completions 接口，默认模型 `deepseek-flash`，超时 `90000ms`）；不配置则关闭点评功能。

### Docker 部署

```bash
cp .env.example .env       # 修改 ANALYZE_PASSCODE 与 ADMIN_PASSCODE
mkdir -p data
sudo chown -R 1000:1000 data
docker compose up -d --build --wait
```

如需通过 Caddy 配置 HTTPS 反向代理，可参考 `deploy/Caddyfile.example`。  
（容器默认开启 `read_only: true`、`stop_grace_period: 90s`、Worker 响应头携带 `'wasm-unsafe-eval'` CSP，网页端采用按请求生成的 CSP `nonce`。）

### 运行测试

```bash
npm test
```

## 结构

| 文件 | 说明 |
|---|---|
| `analyze.js` | CLI 入口：PGN → analysis JSON（调用 `src/analyzer.js`） |
| `build.js` | CLI 入口：analysis JSON → 离线单文件 HTML（调用 `src/renderer.js`） |
| `template.html` | 复盘页模板（CLI 与 Web 共用，含离线引擎 shim 与双语切换） |
| `src/` | Web 服务核心（`server.js`、`store.js`、`analyzer.js`、`analyze-worker.js`、`commentary.js`、`renderer.js`、`game-utils.js`、`i18n.js`） |
| `public/` | Web 前端页面、样式、国际化字典与站点图标（`i18n.js`、`app.js`、`archive.js`、`styles.css`、`favicon.*`） |
| `pieces_neo_webp/`、`sounds/` | 棋子与音效素材 |
| `aliases.json` | 昵称映射（默认 `{}`） |
| `Dockerfile`、`docker-compose.yml`、`deploy/` | Docker 部署与 Caddy 反向代理示例 |
| `test/smoke.test.js` | 自动化冒烟与回归测试 |

## 说明

- 仅供复盘、学习使用；请勿在对局中使用引擎辅助。
- 第三方组件：Stockfish 19（GPLv3，含内嵌的 lite single WASM）、chess.js（BSD-2-Clause）；棋子为 Chess.com Neo 主题素材、音效来自 Lichess 开源 standard 音效集，仅供个人学习使用。
