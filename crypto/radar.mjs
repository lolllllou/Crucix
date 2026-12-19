#!/usr/bin/env node
// Crucix Crypto Radar — crypto-focused news scoring with Telegram delivery.
// Sources: Trump's Truth Social posts, breaking-news Telegram channels, war/OSINT channels,
// Wall Street and crypto RSS, whale alerts, live prices and Fear & Greed.
// Each item gets an impact score (0-100), a rough probability of a sharp BTC move, and a lean.
// High-impact items are sent at once; otherwise a digest goes out every 15 minutes.
//
// Env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, optional DRY_RUN=1, CRYPTO_STATE (path),
//      CRYPTO_FLASH_SCORE (default 70), CRYPTO_DIGEST_MINUTES (default 15).

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { TelegramAlerter } from '../lib/alerts/telegram.mjs';

const STATE_PATH = process.env.CRYPTO_STATE || '.state/crypto.json';
const FLASH_SCORE = Number(process.env.CRYPTO_FLASH_SCORE || 70);
const DIGEST_MIN = Number(process.env.CRYPTO_DIGEST_MINUTES || 15);
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';
const now = Date.now();

// ─── Sources ────────────────────────────────────────────────────────────────
// weight: how much this source matters for crypto (Trump highest, as requested).
const RSS_SOURCES = [
  { id: 'trump', label: 'Trump · Truth Social', url: 'https://www.trumpstruth.org/feed', kind: 'trump', weight: 1.35, base: 25 },
  { id: 'cointelegraph', label: 'Cointelegraph', url: 'https://cointelegraph.com/rss', kind: 'crypto', weight: 1.0, base: 0 },
  { id: 'decrypt', label: 'Decrypt', url: 'https://decrypt.co/feed', kind: 'crypto', weight: 1.0, base: 0 },
  { id: 'theblock', label: 'The Block', url: 'https://www.theblock.co/rss.xml', kind: 'crypto', weight: 1.0, base: 0 },
  { id: 'dlnews', label: 'DL News', url: 'https://www.dlnews.com/arc/outboundfeeds/rss/', kind: 'crypto', weight: 1.0, base: 0 },
  { id: 'defiant', label: 'The Defiant', url: 'https://thedefiant.io/api/feed', kind: 'web3', weight: 0.95, base: 0 },
  { id: 'btcmag', label: 'Bitcoin Magazine', url: 'https://bitcoinmagazine.com/.rss/full/', kind: 'crypto', weight: 0.9, base: 0 },
  { id: 'cryptoslate', label: 'CryptoSlate', url: 'https://cryptoslate.com/feed/', kind: 'crypto', weight: 0.9, base: 0 },
  { id: 'beincrypto', label: 'BeInCrypto', url: 'https://beincrypto.com/feed/', kind: 'crypto', weight: 0.85, base: 0 },
  { id: 'cryptopotato', label: 'CryptoPotato', url: 'https://cryptopotato.com/feed/', kind: 'crypto', weight: 0.85, base: 0 },
  { id: 'cnbc', label: 'CNBC Markets', url: 'https://www.cnbc.com/id/100003114/device/rss/rss.html', kind: 'wallst', weight: 0.95, base: 0 },
  { id: 'marketwatch', label: 'MarketWatch', url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories', kind: 'wallst', weight: 0.95, base: 0 },
];

const TG_SOURCES = [
  { id: 'WatcherGuru', label: 'Watcher Guru', kind: 'breaking', weight: 1.1, base: 0 },
  { id: 'BWEnews', label: 'BWE News', kind: 'breaking', weight: 1.1, base: 0 },
  { id: 'financialjuice', label: 'FinancialJuice', kind: 'wallst', weight: 1.0, base: 0 },
  { id: 'unfolded', label: 'Unfolded', kind: 'crypto', weight: 0.9, base: 0 },
  { id: 'unfolded_defi', label: 'Unfolded DeFi', kind: 'web3', weight: 0.9, base: 0 },
  { id: 'wublockchainenglish', label: 'Wu Blockchain', kind: 'crypto', weight: 1.0, base: 0 },
  { id: 'binance_announcements', label: 'Binance Announcements', kind: 'web3', weight: 0.95, base: 0 },
  { id: 'whale_alert_io', label: 'Whale Alert', kind: 'whale', weight: 0.8, base: 0 },
  { id: 'middleeastosint', label: 'Middle East OSINT', kind: 'war', weight: 0.9, base: 0 },
  { id: 'CIG_telegram', label: 'Conflict Intel Team', kind: 'war', weight: 0.9, base: 0 },
  { id: 'intelslava', label: 'Intel Slava', kind: 'war', weight: 0.85, base: 0 },
];

// ─── Impact rules ───────────────────────────────────────────────────────────
// [regex, points, lean (+1 bullish, -1 bearish, 0 unclear), tag]
const RULES = [
  // Trump / policy
  [/\btariffs?\b|trade war|\bduties\b|import tax/i, 30, -1, 'تعرفه'],
  [/pause (the )?tariffs|tariff (relief|exemption)|trade deal|deal with china|trade truce/i, 25, +1, 'توافق تجاری'],
  [/\bbitcoin\b|\bbtc\b|\bcrypto(currency)?\b|stablecoin|digital assets?|strategic (bitcoin )?reserve/i, 30, 0, 'کریپتو'],
  [/\bpowell\b|federal reserve|\bthe fed\b|\bfomc\b/i, 20, 0, 'فدرال رزرو'],
  [/rate cuts?|cut (interest )?rates|lower (interest )?rates|dovish/i, 25, +1, 'کاهش نرخ بهره'],
  [/rate hikes?|raise (interest )?rates|hawkish/i, 30, -1, 'افزایش نرخ بهره'],
  [/executive order/i, 15, 0, 'فرمان اجرایی'],
  // Crypto-specific
  [/etf (approval|approved|inflows?)|approves? .*etf|record inflows?/i, 40, +1, 'ETF'],
  [/etf outflows?|outflows? from .*etf/i, 20, -1, 'خروج از ETF'],
  [/\bsec\b.*(sues|charges|lawsuit)|crackdown|\bban(s|ned)?\b .*crypto|crypto .*\bban/i, 30, -1, 'فشار قانونی'],
  [/\bhack(ed)?\b|exploit|drained|stolen|breach/i, 35, -1, 'هک'],
  [/liquidat/i, 20, 0, 'لیکوئید'],
  [/(buys|bought|acquires?|adds) [\d,.]+ ?(btc|bitcoin)|microstrategy|strategy (buys|acquires)|saylor/i, 25, +1, 'خرید نهادی'],
  [/blackrock|fidelity|vanguard|jpmorgan|goldman/i, 10, +1, 'نهادی'],
  [/depeg|de-peg|tether .*(freeze|halt)|usdt .*(depeg|redemption)/i, 40, -1, 'استیبل‌کوین'],
  [/binance|coinbase|kraken/i, 8, 0, 'صرافی'],
  [/all[- ]time high|\bath\b|new record high/i, 20, +1, 'سقف تاریخی'],
  [/crash|plunge|tumbles?|sell-?off|dumps?/i, 20, -1, 'ریزش'],
  [/surge|soars?|rall(y|ies)|pumps?|jumps?/i, 15, +1, 'رشد'],
  // Web3 / altcoins
  [/will list|lists? .{0,40}\b(on|at)\b .{0,15}(binance|coinbase|upbit|okx|bybit|robinhood)|new (spot )?listing|launchpool|launchpad|hodler airdrop/i, 30, +1, 'لیستینگ'],
  [/delist|will (remove|cease trading)/i, 30, -1, 'دلیست'],
  [/airdrop/i, 18, 0, 'ایردراپ'],
  [/token unlocks?|unlocks? .{0,30}(tokens?|supply)|vesting/i, 20, -1, 'آنلاک_توکن'],
  [/mainnet|hard ?fork|network upgrade|upgrade (goes live|activated)|testnet/i, 15, 0, 'آپگرید_شبکه'],
  [/\bdefi\b|\btvl\b|layer[- ]?2|\bl2s?\b|rollup|restaking|staking|\bdex\b/i, 12, 0, 'دیفای'],
  [/\bnfts?\b|memecoins?|meme coins?/i, 10, 0, 'NFT_میم'],
  [/ethereum|solana|\beth\b|\bsol\b|\bxrp\b|ripple|hyperliquid|\bton\b|cardano|chainlink/i, 12, 0, 'آلت‌کوین'],
  [/withdrawals? (paused|suspended|halted)|(paused|suspends?|halts?) withdrawals|outage|insolven/i, 30, -1, 'توقف_صرافی'],
  // Macro / Wall Street
  [/\bcpi\b|inflation (data|report)|\bpce\b|jobs report|nonfarm|\bnfp\b|payrolls|unemployment rate/i, 30, 0, 'داده اقتصادی'],
  [/hotter than expected|above expectations|sticky inflation/i, 20, -1, 'تورم داغ'],
  [/cooler than expected|below expectations|inflation (eases|cools)/i, 20, +1, 'تورم سرد'],
  [/recession|bank (failure|collapse)|credit crunch|default/i, 25, -1, 'ریسک مالی'],
  [/government shutdown|debt ceiling/i, 15, -1, 'شات‌داون'],
  [/nasdaq|s&p 500|dow jones|wall street|stocks?/i, 5, 0, 'وال‌استریت'],
  [/treasury yields?|10-year|dollar index|\bdxy\b/i, 10, 0, 'اوراق/دلار'],
  // War / geopolitics
  [/nuclear|declaration of war|invasion|full-scale war/i, 40, -1, 'جنگ'],
  [/missile|airstrike|air strike|drone attack|bombing|explosions?/i, 25, -1, 'حمله نظامی'],
  [/\biran\b|\bisrael\b|hormuz|\btaiwan\b|\bnato\b|russia|ukraine/i, 12, -1, 'ژئوپلیتیک'],
  [/ceasefire|peace (deal|talks|agreement)|truce/i, 25, +1, 'آتش‌بس'],
  [/sanctions?/i, 12, -1, 'تحریم'],
  // Urgency markers
  [/breaking|just in|🚨|urgent|\bflash\b/i, 10, 0, 'فوری'],
];

const BOOSTERS = [
  [/tariffs?[\s\S]{0,60}\bchina\b|\bchina\b[\s\S]{0,60}tariffs?|\d+\s?% tariffs?/i, 15],
  [/\$?\d+(\.\d+)?\s?(billion|bn)\b/i, 25],
  [/(hack|exploit|drain)[\s\S]{0,80}(binance|coinbase|bybit|okx|kraken|exchange)|(binance|coinbase|bybit|okx|kraken)[\s\S]{0,40}(hack|exploit)/i, 15],
  [/(missile|strike|attack|bomb|invade)[\s\S]{0,80}(iran|israel|russia|nato|taiwan|china|u\.?s\.?)|(iran|israel|russia|china)[\s\S]{0,60}(missile|strike|attack|launch)/i, 30],
  [/emergency (rate|meeting)|surprise (cut|hike)/i, 30],
];

// Whale transfers: size and direction relative to exchanges.
function whaleRule(text) {
  const m = text.match(/([\d,]+(?:\.\d+)?)\s*(?:#?\w+)\s*\(([\d,.]+)\s*(million|billion)?\s*USD\)/i)
    || text.match(/\(([\d,.]+)\s*(million|billion)\s*USD\)/i);
  if (!m) return null;
  const numStr = m.length === 4 ? m[2] : m[1];
  const unit = (m.length === 4 ? m[3] : m[2]) || '';
  let usd = parseFloat(numStr.replace(/,/g, ''));
  if (/billion/i.test(unit)) usd *= 1000; // in millions
  else if (!/million/i.test(unit)) usd /= 1e6;
  if (usd < 100) return { skip: true };
  const toEx = /to #?(binance|coinbase|kraken|okx|bybit|bitfinex|exchange)/i.test(text);
  const fromEx = /from #?(binance|coinbase|kraken|okx|bybit|bitfinex|exchange)/i.test(text);
  const pts = Math.min(45, 15 + usd / 20);
  return { pts, lean: toEx ? -1 : fromEx ? +1 : 0, tag: `نهنگ $${Math.round(usd)}M` };
}

function scoreItem(item, src) {
  const text = `${item.title} ${item.summary || ''}`;
  let pts = src.base;
  let lean = 0;
  const tags = [];
  const relief = /pause (the )?tariffs|tariffs? (paused|lifted|removed|cut)|tariff (relief|exemption)|trade deal|deal with china|trade truce/i.test(text);
  for (const [re, p, l, tag] of RULES) {
    if (!re.test(text)) continue;
    pts += p;
    // Keyword lean is ignored for whale posts (direction comes from exchange flow),
    // and tariff talk inside a relief/deal headline is not bearish.
    if (src.kind !== 'whale' && !(relief && tag === 'تعرفه')) lean += l * p;
    if (!tags.includes(tag)) tags.push(tag);
  }
  // Boosters for combinations that historically move crypto hard.
  for (const [re, p] of BOOSTERS) if (re.test(text)) pts += p;
  if (src.kind === 'whale') {
    const w = whaleRule(text);
    if (!w || w.skip) return null;
    pts += w.pts; lean += w.lean * w.pts; tags.unshift(w.tag);
  }
  // Trump posts with no market keywords (images, rallies) stay low.
  if (src.kind === 'trump' && tags.length === 0) pts = 10;
  const score = Math.max(0, Math.min(100, Math.round(pts * src.weight)));
  if (score < 20) return null;
  const prob = Math.round(Math.min(90, 5 + score * 0.8)); // rough chance of a ±2% BTC move within ~4h
  const dir = lean > 8 ? 'صعودی 🟢' : lean < -8 ? 'نزولی 🔴' : 'نامشخص ⚪';
  return { ...item, score, prob, dir, tags: tags.slice(0, 4) };
}

// ─── Fetch helpers ──────────────────────────────────────────────────────────
async function get(url, timeout = 15000, ua = UA) {
  const res = await fetch(url, { headers: { 'User-Agent': ua, Accept: '*/*' }, redirect: 'follow', signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.text();
}
const decode = (s) => String(s || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'").replace(/&nbsp;/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/\s+/g, ' ').trim();

async function fetchRss(src) {
  const xml = await get(src.url);
  const items = [];
  for (const block of xml.split(/<item[\s>]/i).slice(1, 31)) {
    const tag = (t) => { const m = block.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`, 'i')); return m ? m[1] : ''; };
    let title = decode(tag('title'));
    const summary = decode(tag('description')).slice(0, 400);
    if (src.kind === 'trump' && /^(Image|Video) post from/i.test(title)) title = summary || title;
    if (src.kind === 'trump' && summary && !/^(Image|Video)/i.test(summary)) title = summary;
    const link = decode(tag('link')) || decode(tag('guid'));
    const ts = Date.parse(decode(tag('pubDate')) || decode(tag('dc:date'))) || now;
    if (!title) continue;
    items.push({ id: hash(src.id + (link || title)), src: src.label, kind: src.kind, title: title.slice(0, 300), summary: src.kind === 'trump' ? '' : summary, link, ts });
  }
  return items;
}

async function fetchTg(src) {
  const html = await get(`https://t.me/s/${src.id}`);
  const items = [];
  const re = /data-post="([^"]+)"([\s\S]*?)(?=data-post="|$)/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const block = m[2];
    const t = block.match(/class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    if (!t) continue;
    const text = decode(t[1]);
    if (!text) continue;
    const d = block.match(/datetime="([^"]+)"/i);
    items.push({ id: hash(m[1]), src: src.label, kind: src.kind, title: text.slice(0, 300), summary: '', link: `https://t.me/${m[1]}`, ts: d ? Date.parse(d[1]) || now : now });
  }
  return items;
}

async function fetchMarkets() {
  const out = {};
  try {
    const cg = JSON.parse(await get('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,solana&vs_currencies=usd&include_24hr_change=true'));
    out.btc = cg.bitcoin; out.eth = cg.ethereum; out.sol = cg.solana;
  } catch (e) {
    try {
      const cb = JSON.parse(await get('https://api.coinbase.com/v2/prices/BTC-USD/spot'));
      out.btc = { usd: Number(cb.data.amount) };
    } catch {}
  }
  try {
    const fng = JSON.parse(await get('https://api.alternative.me/fng/'));
    out.fng = fng.data?.[0];
  } catch {}
  const yq = async (sym) => {
    try {
      const j = JSON.parse(await get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=1d&interval=5m`, 15000, 'Mozilla/5.0'));
      const meta = j.chart.result[0].meta;
      const p = meta.regularMarketPrice; const pc = meta.chartPreviousClose || meta.previousClose;
      return { price: p, pct: pc ? ((p - pc) / pc) * 100 : null };
    } catch (e) { console.error(`[Radar] Yahoo ${sym}: ${e.message}`); return null; }
  };
  const [spx, ndx, dxy, vix, gold, oil] = await Promise.all(['^GSPC', '^IXIC', 'DX-Y.NYB', '^VIX', 'GC=F', 'CL=F'].map(yq));
  Object.assign(out, { spx, ndx, dxy, vix, gold, oil });
  return out;
}

function hash(s) { return createHash('sha1').update(s).digest('hex').slice(0, 16); }
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pct = (v) => (v == null || isNaN(v) ? '' : ` (${v >= 0 ? '+' : ''}${Number(v).toFixed(1)}%)`);
const num = (v, d = 0) => (v == null || isNaN(v) ? '--' : Number(v).toLocaleString('en-US', { maximumFractionDigits: d }));
const ago = (ts) => { const m = Math.max(0, Math.round((now - ts) / 60000)); return m < 60 ? `${Number(m).toLocaleString("fa-IR")} دقیقه پیش` : `${Math.round(m / 60).toLocaleString("fa-IR")} ساعت پیش`; };

// ─── Messages ───────────────────────────────────────────────────────────────
// Telegram HTML. Market numbers sit in a monospace <pre> table so columns line up;
// each news item is a bold linked headline over a quoted details block.
const SEP = '━━━━━━━━━━━━━━━━━━';
const faNum = (v) => Number(v).toLocaleString('fa-IR');
const bar = (v, n = 10) => { const k = Math.max(0, Math.min(n, Math.round((Number(v) || 0) / (100 / n)))); return '▰'.repeat(k) + '▱'.repeat(n - k); };
const badge = (s) => (s >= 70 ? '🔥' : s >= 50 ? '⚡' : s >= 30 ? '🔸' : '▫️');
const dirIcon = (d) => (d.startsWith('صعودی') ? '📈 صعودی' : d.startsWith('نزولی') ? '📉 نزولی' : '➖ نامشخص');
const arrow = (v) => (v == null || isNaN(v) ? '' : `${v >= 0 ? '▲' : '▼'} ${Math.abs(Number(v)).toFixed(1)}%`);

function itemLine(it) {
  const shown = esc(it.fa || it.title.slice(0, 220));
  const head = `${badge(it.score)} <b>${it.link ? `<a href="${esc(it.link)}">${shown}</a>` : shown}</b>`;
  const rows = [];
  if (it.why) rows.push(`💬 ${esc(it.why)}`);
  rows.push(`${dirIcon(it.dir)} · امتیاز <b>${faNum(it.score)}</b> ${bar(it.score)} · احتمال حرکت ${faNum(it.prob)}٪`);
  const tags = it.tags.length ? ' · ' + it.tags.map((t) => '#' + esc(t).replace(/[\s‌]+/g, '_')).join(' ') : '';
  rows.push(`🗞 ${esc(it.src)} · ${ago(it.ts)}${tags}`);
  return `${head}\n<blockquote>${rows.join('\n')}</blockquote>`;
}

function marketBlock(mk) {
  const row = (name, price, ch) => `${name.padEnd(5)}${String(price).padStart(9)}  ${arrow(ch)}`.trimEnd();
  const l = [
    row('BTC', '$' + num(mk.btc?.usd), mk.btc?.usd_24h_change),
    row('ETH', '$' + num(mk.eth?.usd), mk.eth?.usd_24h_change),
    row('SOL', '$' + num(mk.sol?.usd, 1), mk.sol?.usd_24h_change),
    '─'.repeat(22),
    row('S&P', num(mk.spx?.price), mk.spx?.pct),
    row('NDX', num(mk.ndx?.price), mk.ndx?.pct),
    row('VIX', num(mk.vix?.price, 1), null),
    row('DXY', num(mk.dxy?.price, 2), mk.dxy?.pct),
    row('GOLD', '$' + num(mk.gold?.price), mk.gold?.pct),
    row('OIL', '$' + num(mk.oil?.price, 1), mk.oil?.pct),
  ];
  let out = `💹 <b>نبض بازار</b>\n<pre>${esc(l.join('\n'))}</pre>`;
  if (mk.fng) out += `\n😨 ترس و طمع: <b>${faNum(mk.fng.value)}</b> ${bar(mk.fng.value)} ${esc(mk.fng.value_classification)}`;
  return out;
}

// One-line prices for instant alerts.
function marketMini(mk) {
  const p = (n, v, ch, d = 0) => `${n} $${num(v, d)} ${arrow(ch)}`;
  return `<code>${esc([p('BTC', mk.btc?.usd, mk.btc?.usd_24h_change), p('ETH', mk.eth?.usd, mk.eth?.usd_24h_change)].join('  │  '))}</code>`;
}

function overallLean(items) {
  let s = 0;
  for (const it of items) s += (it.dir.startsWith('صعودی') ? 1 : it.dir.startsWith('نزولی') ? -1 : 0) * it.score;
  return s > 40 ? '📈 غالباً صعودی' : s < -40 ? '📉 غالباً نزولی' : '⚖️ خنثی';
}

function footer(extra = '') {
  const ok = RSS_SOURCES.length + TG_SOURCES.length - failed.length;
  const ai = items.some((it) => it.ai) ? ' · 🧠 تحلیل Gemini' : '';
  const miss = failed.length ? `\n⚠️ در دسترس نبود: ${esc(failed.join('، '))}` : '';
  return `<i>🛰 ${faNum(items.length)} خبر از ${faNum(ok)} منبع${ai}${extra}${miss}</i>`;
}


// ─── Optional AI layer (Gemini) ─────────────────────────────────────────────
// With LLM_API_KEY set, the newest candidates are re-scored by Gemini and get a Persian
// one-line summary and reason. Without it (or on any error) the keyword scores stand.
const LLM_KEY = process.env.LLM_API_KEY || process.env.GEMINI_API_KEY;
const LLM_MODEL = process.env.LLM_MODEL || 'gemini-flash-lite-latest';

async function aiRescore(cands, markets) {
  if (!LLM_KEY || !cands.length) return false;
  const list = cands.map((c, i) => `[${i}] (${c.src}) ${c.title.slice(0, 280)}`).join('\n');
  const sys = `You are a crypto market analyst. For each news item judge its likely effect on Bitcoin and the crypto market over the next ~4 hours.
Weigh Donald Trump's statements (tariffs, Fed, crypto policy), war/geopolitical escalation, Wall Street/macro data, and major crypto/Web3 events (hacks and DeFi exploits, ETFs, regulation, large flows, exchange listings/delistings, token unlocks, big protocol upgrades) most heavily; for altcoin-specific news judge the effect on that coin and the wider altcoin market. Ignore routine or irrelevant items (score them low).
Return ONLY a JSON array, one object per item: {"i": index, "impact": 0-100, "prob": 0-100 (chance of a >=2% BTC move within ~4h caused or amplified by this news), "dir": "bull"|"bear"|"neutral", "fa": "one-line Persian summary of the news (max 25 words)", "why": "short Persian reason for the expected effect (max 15 words)"}.`;
  const ctx = `Market now: BTC $${markets.btc?.usd ?? '?'} (24h ${markets.btc?.usd_24h_change?.toFixed?.(1) ?? '?'}%), Fear&Greed ${markets.fng?.value ?? '?'}.\n\nItems:\n${list}`;
  try {
    const text = await gemini(sys, ctx, true);
    if (!text) throw new Error('no answer');
    const arr = JSON.parse(text.replace(/^```(json)?|```$/g, '').trim());
    for (const r of arr) {
      const c = cands[r.i];
      if (!c) continue;
      const impact = Math.max(0, Math.min(100, Number(r.impact) || 0));
      c.score = Math.round(0.65 * impact + 0.35 * c.score);
      c.prob = Math.max(0, Math.min(95, Math.round(Number(r.prob) || c.prob)));
      c.dir = r.dir === 'bull' ? 'صعودی 🟢' : r.dir === 'bear' ? 'نزولی 🔴' : 'نامشخص ⚪';
      if (r.fa) c.fa = String(r.fa).slice(0, 300);
      if (r.why) c.why = String(r.why).slice(0, 200);
      c.ai = true;
    }
    console.log(`[Radar] AI re-scored ${arr.length} items with ${LLM_MODEL}`);
    return true;
  } catch (e) {
    console.error('[Radar] AI layer skipped:', e.message);
    return false;
  }
}


// Gemini call with retries: busy (429/5xx) or model errors fall back to the lite model.
const FALLBACK_MODEL = 'gemini-flash-latest';
async function gemini(system, user, json = false) {
  if (!LLM_KEY) return null;
  const models = [LLM_MODEL, FALLBACK_MODEL, LLM_MODEL].filter((m, i, a) => i < 2 || m !== a[1]);
  for (let attempt = 0; attempt < 3; attempt++) {
    const model = models[Math.min(attempt, models.length - 1)];
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': LLM_KEY },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ parts: [{ text: user }] }],
          generationConfig: { maxOutputTokens: 8192, temperature: 0.3, ...(json ? { responseMimeType: 'application/json' } : {}) },
        }),
        signal: AbortSignal.timeout(32000),
      });
      if (!res.ok) throw new Error(`${model} ${res.status}: ${(await res.text()).replace(/\s+/g, ' ').slice(0, 200)}`);
      const data = await res.json();
      const text = (data.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('').trim();
      if (text) return text;
      throw new Error(`${model}: empty answer (${data.candidates?.[0]?.finishReason || 'no candidates'})`);
    } catch (e) {
      console.error('[Radar] Gemini:', e.message);
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
  return null;
}

const TRUMP_RE = /trump|truth social|white house|tariff/i;
const WAR_RE = /\b(war|missile|strike|attack|invasion|troops|military|nuclear|drone|ceasefire|iran|israel|russia|ukraine|taiwan|gaza|houthi|nato)\b/i;

async function onDemand(mode) {
  const recent = (hours) => items.filter((it) => now - it.ts <= hours * 3600e3);
  let pool, title, hours;
  if (mode === 'trump') { hours = 24; title = '🇺🇸 <b>ترامپ و کاخ سفید</b>'; pool = recent(hours).filter((it) => /trump/i.test(it.src) || TRUMP_RE.test(it.title)); }
  else if (mode === 'war') { hours = 12; title = '⚔️ <b>جنگ و ژئوپلیتیک</b>'; pool = recent(hours).filter((it) => WAR_RE.test(it.title)); }
  else { hours = 3; title = '📡 <b>اسکن لحظه‌ای کریپتو</b>'; pool = recent(hours).filter((it) => it.score >= 20); }
  pool.sort((a, b) => b.score - a.score);
  pool = pool.slice(0, 12);

  if (mode === 'ai') {
    const list = pool.map((it, i) => `[${i + 1}] (${it.src}, score ${it.score}) ${it.title.slice(0, 240)}`).join('\n') || '(no notable news)';
    const sys = `You are a senior crypto market strategist writing for a Persian-speaking trader on Telegram. Write in Persian. Plain text only (no markdown, no asterisks, no HTML), short lines, a few emojis as section markers.
Structure: 1) one-line overall verdict for BTC in the next 4–24h (bullish/bearish/range) with a confidence %, 2) 3–5 key drivers from the news and markets, 3) main risks to watch, 4) a short practical takeaway (not financial advice). Max ~170 words. Base everything on the data given; do not invent prices or events.`;
    const ctx = `Time: ${new Date(now).toISOString()}\nMarkets:\n${marketBlock(markets).replace(/<[^>]+>/g, '').replace(/&amp;/g, '&')}\n\nTop news (last 3h, keyword scored):\n${list}`;
    const txt = await gemini(sys, ctx);
    if (!txt) finishOnDemand('🧠 <b>تحلیل هوش مصنوعی</b>\n\nفعلاً هوش مصنوعی در دسترس نیست. چند دقیقه دیگر دوباره امتحان کن.');
    finishOnDemand(`🧠 <b>تحلیل هوش مصنوعی بازار</b> │ ${tehranTime()} تهران\n${SEP}\n<blockquote>${esc(txt)}</blockquote>\n${SEP}\n${marketBlock(markets)}`);
  }

  pool = pool.slice(0, mode === 'scan' ? 10 : 8);
  await aiRescore(pool, markets);
  pool.sort((a, b) => b.score - a.score);
  const shown = pool.slice(0, mode === 'scan' ? 7 : 6);
  const parts = [`${title} │ ${tehranTime()} تهران`];
  if (shown.length) parts.push(`🧭 جهت کلی: <b>${overallLean(shown)}</b>`);
  parts.push(SEP);
  if (mode === 'scan') parts.push(marketBlock(markets), SEP);
  if (shown.length) shown.forEach((it) => parts.push(itemLine(it), ''));
  else parts.push(`در ${faNum(hours)} ساعت گذشته خبر قابل‌توجهی در این دسته نبود.`, '');
  parts.push(footer());
  finishOnDemand(parts.join('\n').trim());
}

// ─── Main ───────────────────────────────────────────────────────────────────
function loadState() {
  try { if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, 'utf8')); } catch {}
  return { seen: {}, lastDigest: 0 };
}
function saveState(st) {
  const cutoff = now - 3 * 24 * 3600e3;
  for (const [k, v] of Object.entries(st.seen)) if (v < cutoff) delete st.seen[k];
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(st));
}

const state = loadState();
const firstRun = !state.lastDigest;

// On-demand modes, used by the Telegram bot (crypto/bot.mjs). They write one message to
// RADAR_OUT and never touch the saved state, so the 15-minute digest and instant alerts are unaffected.
const MODE = process.env.RADAR_MODE || '';
const OUT = process.env.RADAR_OUT;
const tehranTime = () => new Date().toLocaleTimeString('fa-IR', { timeZone: 'Asia/Tehran', hour: '2-digit', minute: '2-digit' });
function finishOnDemand(text) {
  if (OUT) writeFileSync(OUT, text); else console.log(text);
  process.exit(0);
}
if (MODE === 'prices') {
  const mk = await fetchMarkets();
  finishOnDemand(`💰 <b>قیمت‌های لحظه‌ای</b> · ${tehranTime()} تهران\n\n${marketBlock(mk)}`);
}

const results = await Promise.allSettled([
  ...RSS_SOURCES.map(async (s) => (await fetchRss(s)).map((i) => scoreItem(i, s))),
  ...TG_SOURCES.map(async (s) => (await fetchTg(s)).map((i) => scoreItem(i, s))),
  fetchMarkets(),
]);
const markets = results.pop().value || {};
const failed = [];
let items = [];
results.forEach((r, i) => {
  const src = i < RSS_SOURCES.length ? RSS_SOURCES[i] : TG_SOURCES[i - RSS_SOURCES.length];
  if (r.status === 'fulfilled') items.push(...r.value.filter(Boolean));
  else failed.push(src.label);
});

// Dedupe near-identical headlines across sources, keep the highest score.
const byKey = new Map();
for (const it of items) {
  const key = it.title.toLowerCase().replace(/[^a-z0-9 ]/g, '').split(' ').filter((w) => w.length > 3).slice(0, 8).join(' ') || it.id;
  const prev = byKey.get(key);
  if (!prev || it.score > prev.score) byKey.set(key, it);
}
items = [...byKey.values()];

const windowStart = firstRun ? now - 60 * 60e3 : Math.max(state.lastDigest - 5 * 60e3, now - 3 * 3600e3);
const fresh = items.filter((it) => !state.seen[it.id] && it.ts >= windowStart).sort((a, b) => b.score - a.score);
console.log(`[Radar] ${items.length} scored items, ${fresh.length} new, failed sources: ${failed.join(', ') || 'none'}`);

if (MODE) await onDemand(MODE);

// AI pass: only when something new could be alerted now or is going into a digest soon.
const dueSoon = now - state.lastDigest >= (DIGEST_MIN - 1) * 60e3;
const aiCands = fresh.filter((it) => (dueSoon || it.score >= 45) && now - it.ts <= 3 * 3600e3).slice(0, 10);
if (await aiRescore(aiCands, markets)) fresh.sort((a, b) => b.score - a.score);

const alerter = new TelegramAlerter({ botToken: process.env.TELEGRAM_BOT_TOKEN, chatId: process.env.TELEGRAM_CHAT_ID });
const dry = process.env.DRY_RUN === '1';
async function send(text) {
  console.log('\n----- MESSAGE -----\n' + text + '\n-------------------');
  if (dry) return true;
  if (!alerter.isConfigured) { console.error('[Radar] Telegram secrets missing'); process.exit(1); }
  // Owner first, then any extra subscribers (TELEGRAM_EXTRA_CHAT_IDS, comma separated).
  const extra = String(process.env.TELEGRAM_EXTRA_CHAT_IDS || '').split(/[,\s]+/).filter(Boolean);
  const r = await alerter.sendMessage(text, { parseMode: 'HTML', disablePreview: true });
  if (!r.ok) console.error('[Radar] Telegram send failed');
  for (const id of extra) {
    const x = await alerter.sendMessage(text, { parseMode: 'HTML', disablePreview: true, chatId: id });
    if (!x.ok) console.error('[Radar] send to an extra subscriber failed (they may need to press /start first)');
  }
  return r.ok;
}

// 1) Instant alerts for very important, recent news.
const flashes = fresh.filter((it) => it.score >= FLASH_SCORE && now - it.ts <= 45 * 60e3).slice(0, 3);
for (const it of flashes) {
  const ok = await send(`🚨 <b>هشدار فوری کریپتو</b> │ ${tehranTime()} تهران\n${SEP}\n${itemLine(it)}\n${SEP}\n${marketMini(markets)}`);
  if (ok) state.seen[it.id] = now;
}

// 2) Regular digest every DIGEST_MIN minutes.
const due = now - state.lastDigest >= (DIGEST_MIN - 1) * 60e3;
if (due) {
  const top = fresh.filter((it) => !state.seen[it.id]).slice(0, 6);
  const t = new Date(now).toLocaleTimeString('fa-IR', { timeZone: 'Asia/Tehran', hour: '2-digit', minute: '2-digit' });
  const parts = [`📡 <b>رادار کریپتو</b> │ ${t} تهران`];
  if (top.length) parts.push(`🧭 جهت کلی اخبار: <b>${overallLean(top)}</b>`);
  parts.push(SEP, marketBlock(markets), SEP);
  if (top.length) top.forEach((it) => parts.push(itemLine(it), ''));
  else parts.push('🌙 در این ۱۵ دقیقه خبر مهم تازه‌ای نبود.', '');
  parts.push(footer(' · گزارش بعدی ۱۵ دقیقه دیگر'));
  const ok = await send(parts.join('\n').trim());
  if (ok) {
    state.lastDigest = now;
    for (const it of top) state.seen[it.id] = now;
  }
}

// Mark everything older than this run's window as seen so it never resurfaces late.
for (const it of items) if (it.score < 20 || it.ts < windowStart) state.seen[it.id] = state.seen[it.id] || now;
saveState(state);
process.exit(0);
