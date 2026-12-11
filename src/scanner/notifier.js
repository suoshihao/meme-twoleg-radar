/**
 * 轻量零依赖告警推送模块（支持 Telegram / 飞书 / Discord）
 * 全部凭据均从环境变量（GitHub Actions Secrets）读取，未配置时自动静默跳过。
 */

async function postJson(url, body) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } finally {
    clearTimeout(t);
  }
}

export async function sendAlert(title, lines = []) {
  const text = `${title}\n${lines.join('\n')}`;
  const tasks = [];

  // 1. Telegram Bot
  const tgToken = process.env.TELEGRAM_BOT_TOKEN;
  const tgChatId = process.env.TELEGRAM_CHAT_ID;
  if (tgToken && tgChatId) {
    tasks.push(
      postJson(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
        chat_id: tgChatId,
        text,
        disable_web_page_preview: true,
      }).catch(e => console.log(`  [Notify TG] failed: ${e.message}`))
    );
  }

  // 2. 飞书自定义机器人 Webhook
  const feishuUrl = process.env.FEISHU_WEBHOOK_URL;
  if (feishuUrl) {
    tasks.push(
      postJson(feishuUrl, {
        msg_type: 'text',
        content: { text },
      }).catch(e => console.log(`  [Notify Feishu] failed: ${e.message}`))
    );
  }

  // 3. Discord Webhook
  const discordUrl = process.env.DISCORD_WEBHOOK_URL;
  if (discordUrl) {
    tasks.push(
      postJson(discordUrl, { content: text })
        .catch(e => console.log(`  [Notify Discord] failed: ${e.message}`))
    );
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}
