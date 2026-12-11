# GitHub Actions 24/7 免费云端部署指南（5 分钟上线）

这套配置利用 **GitHub Actions 免费定时任务**，让 `01-meme-trading` 前端雷达（多源发现 + 链上筹码筛 + 72h 持久化观察池 + Volume Profile 拖底 + 纸面自动结算）在你电脑关机时也能 24 小时零 Token 自动运行。

---

## 额度说明
- 默认频率：`*/20 * * * *`（每 20 分钟跑一轮，单轮约 30–45 秒）。
- **私有仓库**：GitHub Free 每月送 2,000 分钟，每 20 分钟一轮每月仅消耗约 **1,100–1,400 分钟**，完全免费。
- **公开仓库**：无分钟数限制，可把 `.github/workflows/meme-radar.yml` 里的 cron 改成 `*/10 * * * *`（每 10 分钟一轮）。
- `.gitignore` 已自动排除 `history/`、`docs/`（你的私人历史对话切片）与临时缓存，**不会上传任何个人聊天记录**。

---

## 4 步上线

### 第 1 步：在 GitHub 新建一个仓库
- 登录 GitHub → 点击右上角 `+` → `New repository`
- 仓库名例如 `meme-twoleg-radar`，建议选 **Private（私有）**，**不要勾选**初始化 README/gitignore。

### 第 2 步：在本地推送 `01-meme-trading` 目录
在 `d:\软件安装\Antigravity项目\新建文件夹\01-meme-trading` 目录打开终端执行：

```powershell
git init
git branch -M main
git add .
git commit -m "init: meme two-leg radar v3.1"
git remote add origin https://github.com/<你的用户名>/meme-twoleg-radar.git
git push -u origin main
```

### 第 3 步（可选）：配置手机即时告警推送
在 GitHub 仓库页面打开 `Settings → Secrets and variables → Actions → New repository secret`，按需添加以下任意一种：
- **Telegram 推送**：添加 `TELEGRAM_BOT_TOKEN` 和 `TELEGRAM_CHAT_ID`
- **飞书机器人推送**：添加 `FEISHU_WEBHOOK_URL`
- **Discord 推送**：添加 `DISCORD_WEBHOOK_URL`

（不配也能正常运行，信号与纸面结果会自动回写到仓库的 `data/` 和 `reports/radar-dashboard.html`。）

### 第 4 步：手动点一次测试跑通
1. 打开仓库的 `Actions` 标签页 → 左侧点击 **`Meme Two-Leg Radar (Zero-Token 24/7)`**
2. 点击右侧 **`Run workflow`** → 等待约 40 秒变绿即上线成功！
3. 之后每 20 分钟它会自动运行，并把最新观察池、纸面台账与看板回写到仓库中。
