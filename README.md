# 01 · Meme 市场交易（筹码与二段系统 v2）

## 项目定位
以 Solana 链上 Meme 代币为核心，基于 **三段形态 + 回调横盘缩量 + 筹码拖底（C/D 14% 承接线）** 构建**本地零 Token 扫描器、纸面自动结算台账与 15m K 线回测引擎**。

## v1 → v2 重构要点（基于 466 笔历史台账 EV 拆解）
1. **市值带收紧**：从 `$120K–$8M` 收紧至 **`$200K–$5M`**（实证：`$100K–$200K` 强信号 7 笔全败 `-7.00R`；`$200K–$500K` 为黄金带 `+14.00R`）。
2. **阶段铁律**：彻底砍掉「拉升中」执行（原拉升×非强 `-15.26R`，拉升试运行 `-1.17R`），**仅允许「回调横盘」**。
3. **剔除拥挤源**：显式排除 `both`（同时出现在 1h 与 6h 热搜，实证 42 笔 `-14.51R`）。
4. **止损距离护栏**：约束 `sd_pct ∈ [8%, 32%]`，防止过窄被插针扫损或过宽导致 1:3 目标远超前高。
5. **出场机制升级（核心）**：从 v1「全仓固定 1:3 死拿」升级为 **分批止盈 + 移动保本（BE）**（`+1.2R` 或 `+1.5R` 先平 50% 锁利，剩余 50% 止损移至入场保本博弈 `+3.0R/+3.5R`），大幅压缩最大回撤并提升正收益占比。
6. **零 Token 运行**：全部行情抓取（DexScreener + GeckoTerminal 15m OHLCV）、形态检测、纸面结算均由本地 Node.js 完成，彻底告别 Muse 每天 5,540 万 Token 的高额消耗。

## 目录结构
- [src/config.js](file:///d:/软件安装/Antigravity项目/新建文件夹/01-meme-trading/src/config.js) — v1 基准版 / v2 重构版 / v2 备选版参数配置
- [src/data/market-api.js](file:///d:/软件安装/Antigravity项目/新建文件夹/01-meme-trading/src/data/market-api.js) — DexScreener + GeckoTerminal 15m K 线免费抓取与本地缓存
- [src/data/extract-muse-ledger.js](file:///d:/软件安装/Antigravity项目/新建文件夹/01-meme-trading/src/data/extract-muse-ledger.js) — 从 Muse 历史对话还原台账（`data/muse_ledger.json` & `.csv`）
- [src/strategy/twoleg-detector.js](file:///d:/软件安装/Antigravity项目/新建文件夹/01-meme-trading/src/strategy/twoleg-detector.js) — 确定性三段形态、回调横盘、筹码 C/D 与硬过滤引擎
- [src/strategy/exit-simulator.js](file:///d:/软件安装/Antigravity项目/新建文件夹/01-meme-trading/src/strategy/exit-simulator.js) — 逐根 15m K 线撮合模拟器（支持固定 RR 与分批+保本）
- [src/backtest/run-backtest.js](file:///d:/软件安装/Antigravity项目/新建文件夹/01-meme-trading/src/backtest/run-backtest.js) — 历史台账拆解 + 真实 K 线回测引擎
- [src/scanner/run-scan.js](file:///d:/软件安装/Antigravity项目/新建文件夹/01-meme-trading/src/scanner/run-scan.js) — 本地零 Token 实时扫描器与纸面台账自动结算
- [reports/backtest-report-latest.md](file:///d:/软件安装/Antigravity项目/新建文件夹/01-meme-trading/reports/backtest-report-latest.md) — 最新回测对比报告

## 快速命令（在 `01-meme-trading/` 目录执行）
```powershell
# 1. 重新解析 Muse 历史台账
npm run extract

# 2. 运行历史台账 + 真实 15m K 线对比回测（可调 --max-ca 40 或 --offline）
node src/backtest/run-backtest.js --max-ca 40

# 3. 运行一次零 Token 实时扫描 + 开放纸面单自动结算
npm run scan

# 4. 对单个 Solana CA 进行即时 v2 形态体检
node src/scanner/run-scan.js --ca <Solana_CA>
```
