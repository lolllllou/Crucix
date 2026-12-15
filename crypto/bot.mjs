#!/usr/bin/env node
// Crucix Crypto Radar — interactive Telegram bot (glass/inline buttons).
// Runs next to the scheduled radar inside the same GitHub Actions job. It only answers button
// presses and commands; the 15-minute digest and the instant alerts keep running on their own.
// On-demand checks run radar.mjs in a read-only mode, so they never change what the digest sends.
//
// Env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (the only chat allowed to use the bot),
//      BOT_UNTIL (epoch ms to exit), LLM_API_KEY (optional, Gemini).

import { spawn } from 'node:child_process';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER = String(process.env.TELEGRAM_CHAT_ID || '');
// Everyone allowed to use the bot: the owner plus TELEGRAM_EXTRA_CHAT_IDS (comma separated).
const ALLOWED = new Set([OWNER, ...String(process.env.TELEGRAM_EXTRA_CHAT_IDS || '').split(/[,\s]+/).filter(Boolean)]);
const allowed = (chatId, fromId) => ALLOWED.has(String(chatId)) || ALLOWED.has(String(fromId));
const UNTIL = Number(process.env.BOT_UNTIL || Date.now() + 5.7 * 3600e3);
const STATE_PATH = process.env.CRYPTO_STATE || '.state/crypto.json';
const LLM_KEY = process.env.LLM_API_KEY || process.env.GEMINI_API_KEY;
const LLM_MODEL = process.env.LLM_MODEL || 'gemini-flash-lite-latest';
const API = `https://api.telegram.org/bot${TOKEN}`;
const STARTED = Date.now();
if (!TOKEN || !OWNER) { console.error('[Bot] Telegram secrets missing'); process.exit(1); }

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const faNum = (n) => Number(n).toLocaleString('fa-IR');
const tehran = (ts) => new Date(ts).toLocaleTimeString('fa-IR', { timeZone: 'Asia/Tehran', hour: '2-digit', minute: '2-digit' });

async function tg(method, body, timeout = 15000) {
  try {
    const res = await fetch(`${API}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    const data = await res.json();
    if (!data.ok && !/message is not modified/.test(data.description || '')) console.error(`[Bot] ${method}: ${data.description}`);
    return data;
  } catch (e) {
    console.error(`[Bot] ${method}: ${e.message}`);
    return { ok: false };
  }
}

// ─── Keyboards ──────────────────────────────────────────────────────────────
const MENU = {
  inline_keyboard: [
    [{ text: '📡 اسکن فوری کریپتو', callback_data: 'scan' }, { text: '💰 قیمت‌های لحظه‌ای', callback_data: 'prices' }],
    [{ text: '🧠 تحلیل هوش مصنوعی بازار', callback_data: 'ai' }],
    [{ text: '🇺🇸 ترامپ و کاخ سفید', callback_data: 'trump' }, { text: '⚔️ جنگ و ژئوپلیتیک', callback_data: 'war' }],
    [{ text: '🌍 بررسی کامل ۲۸ منبع', callback_data: 'sweep' }],
    [{ text: '⚙️ وضعیت ربات', callback_data: 'status' }, { text: '✨ جمله انگیزشی', callback_data: 'quote' }],
    [{ text: '❓ راهنما', callback_data: 'help' }],
  ],
};
const after = (action) => ({
  inline_keyboard: [[{ text: '🔄 دوباره', callback_data: action }, { text: '🏠 منوی اصلی', callback_data: 'menu' }]],
});

// ─── Content ────────────────────────────────────────────────────────────────
const QUOTES = [
  ['بازار به صبورها پاداش می‌دهد، نه به عجول‌ها.', 'وارن بافت'],
  ['ریسک از ندانستن کاری که می‌کنی می‌آید.', 'وارن بافت'],
  ['وقتی دیگران حریص‌اند بترس، وقتی می‌ترسند حریص باش.', 'وارن بافت'],
  ['اول از سرمایه‌ات محافظت کن؛ سود خودش می‌آید.', 'پل تودور جونز'],
  ['معامله‌گر خوب کسی نیست که همیشه درست بگوید؛ کسی است که وقتی اشتباه می‌کند کم ببازد.', 'جورج سوروس'],
  ['برنامه داشته باش، به برنامه‌ات پایبند باش، و احساسات را بیرون بگذار.', 'اصل طلایی ترید'],
  ['هر ریزش، فرصتی است برای کسی که آماده است.', 'ضرب‌المثل بازار'],
  ['پول در نشستن ساخته می‌شود، نه در معامله کردن مداوم.', 'جسی لیورمور'],
  ['بازار همیشه حق دارد؛ نظر تو فقط یک فرضیه است.', 'جسی لیورمور'],
  ['انضباط پلی است میان هدف و دستاورد.', 'جیم ران'],
  ['موفقیت مجموع تلاش‌های کوچکی است که هر روز تکرار می‌شوند.', 'رابرت کولیر'],
  ['کسی که امروز یاد می‌گیرد، فردا سود می‌کند.', 'اصل طلایی ترید'],
  ['حد ضرر بیمه‌نامه‌ی توست، نه نشانه‌ی ضعف.', 'اصل طلایی ترید'],
  ['آرامش در طوفان، مزیت رقابتی توست.', 'ضرب‌المثل بازار'],
  ['بزرگ‌ترین معامله‌ها را آن‌هایی کرده‌اند که توانستند صبر کنند.', 'چارلی مانگر'],
  ['شکست بخشی از مسیر است؛ تسلیم شدن نه.', 'ناشناس'],
];
const quoteText = () => {
  const [q, who] = QUOTES[Math.floor(Math.random() * QUOTES.length)];
  return `✨ <i>«${esc(q)}»</i>\n— ${esc(who)}`;
};

function welcome(name) {
  return [
    `سلام ${esc(name || 'رفیق')} 👋`,
    '',
    quoteText(),
    '',
    '🛰 <b>رادار کریپتوی Crucix</b> آماده‌ست.',
    'هر ۱۵ دقیقه خلاصه‌ی بازار می‌آد و خبرهای خیلی مهم همون لحظه.',
    'هر وقت خواستی، با دکمه‌های زیر همین الان بررسی کن 👇',
  ].join('\n');
}

const HELP = [
  '❓ <b>راهنمای ربات</b>',
  '',
  '📡 <b>اسکن فوری کریپتو</b> — مهم‌ترین خبرهای ۳ ساعت اخیر با امتیاز اثر، احتمال حرکت و جهت.',
  '💰 <b>قیمت‌های لحظه‌ای</b> — بیت‌کوین، اتریوم، سولانا، ترس و طمع، بورس آمریکا، دلار، طلا، نفت.',
  '🧠 <b>تحلیل هوش مصنوعی</b> — جمع‌بندی بازار برای ۴ تا ۲۴ ساعت آینده.',
  '🇺🇸 <b>ترامپ</b> — حرف‌ها و پست‌های ترامپ و کاخ سفید در ۲۴ ساعت اخیر.',
  '⚔️ <b>جنگ و ژئوپلیتیک</b> — تنش‌ها و درگیری‌های ۱۲ ساعت اخیر.',
  '🌍 <b>بررسی کامل ۲۸ منبع</b> — اسکن همه‌ی منابع Crucix (۱ تا ۲ دقیقه).',
  '',
  '⏱ برنامه‌ی خودکار جدا کار می‌کنه: خلاصه هر ۱۵ دقیقه و هشدار فوری برای خبرهای خیلی مهم. دکمه‌ها روی اون اثری ندارن.',
  '<i>هیچ‌کدوم از این‌ها توصیه‌ی مالی نیست.</i>',
].join('\n');

function statusText() {
  let st = {};
  try { if (existsSync(STATE_PATH)) st = JSON.parse(readFileSync(STATE_PATH, 'utf8')); } catch {}
  const last = st.lastDigest || 0;
  const next = last ? last + 15 * 60e3 : 0;
  const upMin = Math.round((Date.now() - STARTED) / 60000);
  return [
    '⚙️ <b>وضعیت ربات</b>',
    '',
    '🟢 آنلاین و در حال پایش',
    `📊 آخرین خلاصه: ${last ? tehran(last) + ' تهران' : '—'}`,
    `⏭ خلاصه‌ی بعدی: حدود ${next ? tehran(Math.max(next, Date.now())) + ' تهران' : 'چند دقیقه دیگر'}`,
    '🚨 هشدار فوری: فعال (امتیاز ۷۰ به بالا)',
    `🧠 هوش مصنوعی: ${LLM_KEY ? 'فعال (Gemini)' : 'غیرفعال'}`,
    `🗂 خبرهای پیگیری‌شده: ${faNum(Object.keys(st.seen || {}).length)}`,
    `⏳ این نوبت اجرا: ${faNum(upMin)} دقیقه`,
  ].join('\n');
}

// ─── Running checks ─────────────────────────────────────────────────────────
function runScript(file, env, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [file], { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; if (err.length > 4000) err = err.slice(-4000); });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, err }); });
  });
}

async function runCheck(kind) {
  const dir = mkdtempSync(join(tmpdir(), 'radar-'));
  const out = join(dir, 'out.txt');
  try {
    if (kind === 'sweep') {
      await runScript('scripts/actions-sweep.mjs', { SWEEP_OUT: out }, 170000);
      if (!existsSync(out)) return '⚠️ بررسی کامل منابع این بار کامل نشد. چند دقیقه دیگر دوباره امتحان کن.';
      return await sweepPersian(readFileSync(out, 'utf8'));
    }
    const r = await runScript('crypto/radar.mjs', { RADAR_MODE: kind, RADAR_OUT: out }, 170000);
    if (r.err) console.error(`[Bot] ${kind} stderr:`, r.err.slice(-800));
    if (!existsSync(out)) return '⚠️ این بار منابع جواب ندادند. چند دقیقه دیگر دوباره امتحان کن.';
    return readFileSync(out, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The full Crucix brief is English; with Gemini available, add a Persian read on what it means for crypto.
async function sweepPersian(brief) {
  const header = '🌍 <b>بررسی کامل منابع Crucix</b>\n\n';
  if (!LLM_KEY) return header + brief;
  for (const model of [LLM_MODEL, 'gemini-flash-latest']) {
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': LLM_KEY },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: 'You are a macro and crypto analyst. Summarise this OSINT intelligence brief in Persian for a crypto trader: 4–6 short lines with emoji markers covering the most important signals and what they likely mean for Bitcoin and crypto. Plain text only, no markdown or HTML. Max 120 words. Do not invent data.' }] },
          contents: [{ parts: [{ text: brief.replace(/<[^>]+>/g, '') }] }],
          generationConfig: { maxOutputTokens: 8192, temperature: 0.3 },
        }),
        signal: AbortSignal.timeout(40000),
      });
      const data = await res.json();
      const fa = (data.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('').trim();
      if (fa) return `${header}🧠 <b>جمع‌بندی برای کریپتو:</b>\n${esc(fa)}\n\n<b>— گزارش کامل —</b>\n${brief}`;
      console.error('[Bot] sweep summary:', model, res.status, data.error?.message || 'empty');
    } catch (e) { console.error('[Bot] sweep summary:', model, e.message); }
  }
  return header + brief;
}

const LOADING = {
  scan: '📡 در حال اسکن منابع خبری و بازار…',
  prices: '💰 در حال گرفتن قیمت‌ها…',
  ai: '🧠 هوش مصنوعی در حال تحلیل بازار…',
  trump: '🇺🇸 در حال بررسی خبرهای ترامپ…',
  war: '⚔️ در حال بررسی خبرهای ژئوپلیتیک…',
  sweep: '🌍 در حال بررسی همه‌ی ۲۸ منبع… (۱ تا ۲ دقیقه)',
};
const busy = new Set();

function fit(text) {
  if (text.length <= 4000) return text;
  const cut = text.slice(0, 3900);
  return cut.slice(0, cut.lastIndexOf('\n')) + '\n\n<i>… (ادامه کوتاه شد)</i>';
}

async function show(chatId, messageId, text, markup) {
  const body = { chat_id: chatId, text: fit(text), parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: markup };
  if (messageId) {
    const r = await tg('editMessageText', { ...body, message_id: messageId });
    if (r.ok || /not modified/.test(r.description || '')) return;
    // HTML problems: fall back to plain text rather than losing the answer.
    if (/parse/i.test(r.description || '')) {
      const plain = await tg('editMessageText', { chat_id: chatId, message_id: messageId, text: fit(text.replace(/<[^>]+>/g, '')), reply_markup: markup });
      if (plain.ok) return;
    }
  }
  await tg('sendMessage', body);
}

async function act(action, chatId, messageId, name) {
  if (action === 'menu') return show(chatId, messageId, `🏠 <b>منوی اصلی</b>\n\n${quoteText()}\n\nیکی رو انتخاب کن 👇`, MENU);
  if (action === 'start') return tg('sendMessage', { chat_id: chatId, text: welcome(name), parse_mode: 'HTML', reply_markup: MENU });
  if (action === 'help') return show(chatId, messageId, HELP, after('menu'));
  if (action === 'status') return show(chatId, messageId, statusText(), after('status'));
  if (action === 'quote') return show(chatId, messageId, quoteText(), after('quote'));
  if (!LOADING[action]) return;

  if (busy.has(action)) return tg('sendMessage', { chat_id: chatId, text: '⏳ همین بررسی در حال انجامه، چند لحظه صبر کن.' });
  busy.add(action);
  try {
    // A fresh message for each check, so earlier answers stay readable in the chat.
    const placeholder = await tg('sendMessage', { chat_id: chatId, text: LOADING[action] });
    const mid = placeholder.result?.message_id;
    tg('sendChatAction', { chat_id: chatId, action: 'typing' });
    const text = await runCheck(action);
    await show(chatId, mid, text, after(action));
  } finally {
    busy.delete(action);
  }
}

const COMMANDS = { '/start': 'start', '/menu': 'menu', '/scan': 'scan', '/prices': 'prices', '/ai': 'ai', '/trump': 'trump', '/war': 'war', '/sweep': 'sweep', '/status': 'status', '/help': 'help' };

async function handle(update) {
  if (update.callback_query) {
    const cq = update.callback_query;
    const chatId = cq.message?.chat?.id;
    if (!allowed(chatId, cq.from?.id)) {
      return tg('answerCallbackQuery', { callback_query_id: cq.id, text: '⛔ این ربات خصوصی است.', show_alert: true });
    }
    const quick = ['menu', 'help', 'status', 'quote'].includes(cq.data);
    tg('answerCallbackQuery', { callback_query_id: cq.id, text: quick ? '' : '⏳ در حال بررسی…' });
    // Quick screens replace the message they came from; checks post a new answer.
    return act(cq.data, chatId, quick ? cq.message?.message_id : null, cq.from?.first_name);
  }
  const msg = update.message;
  if (!msg?.text) return;
  if (Date.now() / 1000 - msg.date > 15 * 60) return; // ignore stale commands queued while the bot was off
  const chatId = msg.chat.id;
  if (!allowed(chatId, msg.from?.id)) {
    return tg('sendMessage', { chat_id: chatId, text: '⛔ این ربات خصوصی است.' });
  }
  const cmd = msg.text.trim().split(/[\s@]/)[0].toLowerCase();
  const action = COMMANDS[cmd] || (msg.text.includes('منو') ? 'menu' : null);
  if (action) act(action, chatId, null, msg.from?.first_name);
  else tg('sendMessage', { chat_id: chatId, text: 'از دکمه‌های زیر استفاده کن 👇', reply_markup: MENU });
}

// ─── Main loop ──────────────────────────────────────────────────────────────
await tg('setMyCommands', {
  commands: [
    { command: 'start', description: 'شروع و منوی اصلی' },
    { command: 'scan', description: 'اسکن فوری کریپتو' },
    { command: 'prices', description: 'قیمت‌های لحظه‌ای' },
    { command: 'ai', description: 'تحلیل هوش مصنوعی بازار' },
    { command: 'trump', description: 'خبرهای ترامپ' },
    { command: 'war', description: 'جنگ و ژئوپلیتیک' },
    { command: 'sweep', description: 'بررسی کامل ۲۸ منبع' },
    { command: 'status', description: 'وضعیت ربات' },
    { command: 'help', description: 'راهنما' },
  ],
});

let offset = 0;
console.log('[Bot] polling for button presses');
while (Date.now() < UNTIL - 30000) {
  const wait = Math.max(1, Math.min(25, Math.floor((UNTIL - 30000 - Date.now()) / 1000)));
  const r = await tg('getUpdates', { offset, timeout: wait, allowed_updates: ['message', 'callback_query'] }, (wait + 10) * 1000);
  if (!r.ok) {
    if (/terminated by other getUpdates|webhook/i.test(r.description || '')) console.error('[Bot] Another poller or a webhook is using this bot token.');
    await new Promise((s) => setTimeout(s, 5000));
    continue;
  }
  for (const u of r.result) {
    offset = u.update_id + 1;
    handle(u).catch((e) => console.error('[Bot] handler:', e.message));
  }
}
for (let i = 0; i < 60 && busy.size; i++) await new Promise((s) => setTimeout(s, 1000));
// Confirm the last updates so the next run does not answer them twice.
if (offset) await tg('getUpdates', { offset, timeout: 0 });
console.log('[Bot] stopping for this run');
process.exit(0);
