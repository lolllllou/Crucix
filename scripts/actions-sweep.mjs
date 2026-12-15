#!/usr/bin/env node
// GitHub Actions entry point: run one sweep, build a compact brief, and send it to Telegram.
// `npm run sweep` only prints JSON; Telegram sending normally lives in server.mjs (long-running).
// This script makes the scheduled workflow actually deliver the result.

import { mkdirSync, writeFileSync } from 'node:fs';
import { fullBriefing } from '../apis/briefing.mjs';
import { synthesize, generateIdeas } from '../dashboard/inject.mjs';
import { TelegramAlerter } from '../lib/alerts/telegram.mjs';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fmt = (v) => (v === undefined || v === null || v === '' ? '--' : v);

function buildBrief(raw, V2) {
  const m = raw.crucix || {};
  const lines = [];
  lines.push('📋 <b>CRUCIX BRIEF</b>');
  lines.push(`<i>${esc(new Date().toISOString().replace('T', ' ').substring(0, 16))} UTC</i>`);
  lines.push(`🛰 Sources: ${m.sourcesOk}/${m.sourcesQueried} OK`);
  if (raw.errors?.length) {
    lines.push(`⚠️ Failed: ${esc(raw.errors.map((e) => e.name).join(', '))}`);
  }
  lines.push('');

  const energy = V2.energy || {};
  const metals = V2.metals || {};
  const vix = Array.isArray(V2.fred) ? V2.fred.find((f) => f.id === 'VIXCLS') : null;
  lines.push(`📊 VIX: ${esc(fmt(vix?.value))} | WTI: $${esc(fmt(energy.wti))} | Brent: $${esc(fmt(energy.brent))}`);
  lines.push(`   Gold: $${esc(fmt(metals.gold))} | Silver: $${esc(fmt(metals.silver))} | NatGas: $${esc(fmt(energy.natgas))}`);
  lines.push('');

  const tg = V2.tg || {};
  if (tg.urgent?.length) {
    lines.push(`📡 <b>OSINT:</b> ${tg.urgent.length} urgent signals, ${tg.posts || 0} posts`);
    for (const p of tg.urgent.slice(0, 3)) lines.push(`  • ${esc((p.text || '').substring(0, 140))}`);
    lines.push('');
  }

  const feed = (V2.newsFeed || []).filter((n) => n.headline).slice(0, 5);
  if (feed.length) {
    lines.push('📰 <b>Headlines:</b>');
    for (const n of feed) lines.push(`  • ${esc(n.headline.substring(0, 120))} <i>(${esc(n.source)})</i>`);
    lines.push('');
  }

  const ideas = (V2.ideas || []).slice(0, 3);
  if (ideas.length) {
    lines.push('💡 <b>Signals:</b>');
    for (const i of ideas) lines.push(`  ${i.type === 'long' ? '📈' : i.type === 'hedge' ? '🛡️' : '👁️'} ${esc(i.title)}`);
  }

  return lines.join('\n').trim();
}

const raw = await fullBriefing();
mkdirSync('runs', { recursive: true });
writeFileSync('runs/latest.json', JSON.stringify(raw, null, 2));

let V2;
try {
  V2 = await synthesize(raw);
  try { V2.ideas = generateIdeas(V2) || []; } catch { V2.ideas = []; }
} catch (err) {
  console.error('[Actions] Synthesis failed:', err.message);
  V2 = { ideas: [] };
}

const text = buildBrief(raw, V2);
console.log(text);

// On-demand run from the Telegram bot: hand the brief back instead of sending it.
if (process.env.SWEEP_OUT) {
  writeFileSync(process.env.SWEEP_OUT, text);
  process.exit(0);
}

if (process.env.DRY_RUN === '1') process.exit(0);

const alerter = new TelegramAlerter({
  botToken: process.env.TELEGRAM_BOT_TOKEN,
  chatId: process.env.TELEGRAM_CHAT_ID,
});
if (!alerter.isConfigured) {
  console.error('[Actions] TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing.');
  process.exit(1);
}
const res = await alerter.sendMessage(text, { parseMode: 'HTML' });
if (!res.ok) {
  console.error('[Actions] Telegram send failed.');
  process.exit(1);
}
console.log('[Actions] Sent to Telegram, message id', res.messageId);
process.exit(0);
