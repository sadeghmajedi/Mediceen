/*
 * mediceen — Cloudflare Worker برای همگام‌سازی و یادآوری (Web Push)
 *
 * پیکربندی (در داشبورد Cloudflare؛ جزئیات در worker/SETUP.md):
 *   - D1 binding با نام  DB
 *   - Secret با نام      FAMILY_CODE   (همان «کد خانواده» که در تنظیمات اپ وارد می‌شود)
 *   - Cron Trigger:      * * * * *     (هر دقیقه؛ برای ارسال یادآوری‌ها)
 *
 * جدول‌ها و کلیدهای VAPID در اولین درخواست خودکار ساخته می‌شوند؛ کار دستی لازم نیست.
 */

const ALLOWED_ORIGINS = ['https://sadeghmajedi.github.io'];
const VAPID_SUBJECT = 'https://sadeghmajedi.github.io/Mediceen/';
const DEFAULT_TZ = 'Asia/Tehran';
const WINDOW_MIN = 15;          // یادآوریِ تا ۱۵ دقیقه عقب‌افتاده هنوز فرستاده می‌شود
const PULL_LIMIT = 500;
const KINDS = new Set(['person', 'med', 'pack', 'sched', 'ev', 'settings']);

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS records (
     kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT,
     updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL,
     PRIMARY KEY (kind, id))`,
  `CREATE INDEX IF NOT EXISTS records_seq ON records(seq)`,
  `CREATE TABLE IF NOT EXISTS subs (
     device TEXT PRIMARY KEY, endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
     persons TEXT, created_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS sent (occ TEXT PRIMARY KEY, at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`,
  `CREATE TABLE IF NOT EXISTS ind_cache (k TEXT PRIMARY KEY, v TEXT, at INTEGER)`,
];

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map(s => db.prepare(s)));
  schemaReady = true;
}

/* ───────────── HTTP ───────────── */

function corsHeaders(req) {
  const origin = req.headers.get('Origin') || '';
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Family-Code',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(req, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(req) },
  });
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(req) });
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (!env.DB) return json(req, { error: 'no_db', message: 'D1 binding با نام DB تعریف نشده است' }, 500);
    if (!env.FAMILY_CODE) return json(req, { error: 'no_code', message: 'Secret با نام FAMILY_CODE تعریف نشده است' }, 500);
    if (!safeEqual(req.headers.get('X-Family-Code') || '', env.FAMILY_CODE)) {
      return json(req, { error: 'unauthorized', message: 'کد خانواده درست نیست' }, 401);
    }

    try {
      await ensureSchema(env.DB);
      if (path === '/ping') return json(req, { ok: true, app: 'mediceen', time: Date.now() });
      if (path === '/sync' && req.method === 'POST') return json(req, await handleSync(env.DB, await req.json()));
      if (path === '/vapid') return json(req, { key: (await getVapid(env.DB)).pub });
      if (path === '/subscribe' && req.method === 'POST') return json(req, await handleSubscribe(env.DB, await req.json()));
      if (path === '/unsubscribe' && req.method === 'POST') {
        const b = await req.json();
        await env.DB.prepare('DELETE FROM subs WHERE device = ?').bind(String(b.device || '')).run();
        return json(req, { ok: true });
      }
      if (path === '/indication' && req.method === 'POST') return json(req, await handleIndication(env, await req.json()));
      if (path === '/test-push' && req.method === 'POST') {
        const b = await req.json();
        return json(req, await handleTestPush(env.DB, String(b.device || '')));
      }
      return json(req, { error: 'not_found' }, 404);
    } catch (e) {
      return json(req, { error: 'server', message: String(e && e.message || e) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    if (!env.DB) return;
    ctx.waitUntil((async () => {
      await ensureSchema(env.DB);
      await runReminders(env.DB, new Date());
    })());
  },
};

/* ───────────── Sync ───────────── */

async function handleSync(db, body) {
  const since = Math.max(0, Number(body.since) || 0);
  const changes = Array.isArray(body.changes) ? body.changes.slice(0, 1000) : [];
  const stmts = [];
  for (const c of changes) {
    if (!c || !KINDS.has(c.kind) || typeof c.id !== 'string' || !c.id || c.id.length > 80) continue;
    const updated = Math.floor(Number(c.updated_at) || 0);
    if (!updated) continue;
    const data = c.deleted ? null : JSON.stringify(c.data ?? null);
    if (data && data.length > 20000) continue;
    stmts.push(db.prepare(
      `INSERT INTO records (kind, id, data, updated_at, deleted, seq)
       VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM records))
       ON CONFLICT(kind, id) DO UPDATE SET
         data = excluded.data, updated_at = excluded.updated_at,
         deleted = excluded.deleted, seq = excluded.seq
       WHERE excluded.updated_at >= records.updated_at`
    ).bind(c.kind, c.id, data, updated, c.deleted ? 1 : 0));
  }
  if (stmts.length) await db.batch(stmts);

  const rows = (await db.prepare(
    'SELECT kind, id, data, updated_at, deleted, seq FROM records WHERE seq > ? ORDER BY seq LIMIT ?'
  ).bind(since, PULL_LIMIT).all()).results || [];

  return {
    ok: true,
    accepted: stmts.length,
    seq: rows.length ? rows[rows.length - 1].seq : since,
    more: rows.length === PULL_LIMIT,
    changes: rows.map(r => ({
      kind: r.kind, id: r.id, updated_at: r.updated_at, deleted: !!r.deleted,
      data: r.data ? JSON.parse(r.data) : null,
    })),
  };
}

/* ───────────── پیشنهاد «کاربرد» (v1.1.0) ─────────────
 * منبع: برچسب‌های رسمی FDA آمریکا از openFDA (https://open.fda.gov/apis/drug/label/)،
 * فیلد indications_and_usage (یا purpose برای برخی داروهای OTC).
 * خلاصهٔ فارسی با Workers AI (binding با نام AI)؛ اگر binding نباشد فقط متن انگلیسی برمی‌گردد.
 * نتیجه ۳۰ روز در جدول ind_cache نگه داشته می‌شود تا درخواست تکراری به openFDA و AI نرود.
 */
const FDA_URL = 'https://api.fda.gov/drug/label.json';
const AI_MODELS = ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct'];

function cleanLabel(s) {
  const head = /^\s*(\d+(\.\d+)*\s*)?(INDICATIONS?(\s*(AND|&)\s*USAGE)?|USES?|PURPOSES?)\s*:?\s*/i;
  return String(s || '').replace(/\s+/g, ' ').replace(head, '').replace(head, '').trim();   // «USES USES:» دوبار می‌آید
}

/* هر فیلد جدا جستجو می‌شود (اول نام ژنریک، بعد نام تجاری، بعد مادهٔ مؤثر)؛
 * ترکیب OR در یک پرس‌وجو در آزمایش ۱۷ دسامبر ۲۰۲۶ نتیجهٔ بی‌ربط داد */
async function fdaLookup(name, env) {
  const q = name.replace(/["\\]/g, '').trim();
  const term = encodeURIComponent('"' + q + '"');
  const key = env.FDA_API_KEY ? '&api_key=' + encodeURIComponent(env.FDA_API_KEY) : '';
  for (const field of ['openfda.generic_name', 'openfda.brand_name', 'openfda.substance_name']) {
    const res = await fetch(`${FDA_URL}?search=${field}:${term}&limit=5${key}`, { headers: { 'User-Agent': 'mediceen-worker' } });
    if (res.status === 404) continue;                // openFDA برای «نتیجه‌ای نیست» 404 می‌دهد
    if (res.status === 429) throw new Error('سقف روزانهٔ openFDA پر شده؛ بعداً دوباره امتحان کنید');
    if (!res.ok) throw new Error('openFDA پاسخ نداد (HTTP ' + res.status + ')');
    const found = pickLabel(await res.json());
    if (found) return found;
  }
  return null;
}

function pickLabel(j) {
  for (const r of j.results || []) {
    const text = cleanLabel((r.indications_and_usage || [])[0]) || cleanLabel((r.purpose || [])[0]);
    if (!text || text.length < 30 || /homeopathic|condition listed above/i.test(text)) continue;   // برچسب‌های هومیوپاتی بی‌محتوا
    const o = r.openfda || {};
    const product = [(o.brand_name || [])[0], (o.generic_name || [])[0]].filter(Boolean)
      .filter((v, i, a) => a.findIndex(x => x.toLowerCase() === v.toLowerCase()) === i).join(' / ');
    const setId = r.set_id || (o.spl_set_id || [])[0];
    return {
      en: text.slice(0, 1500),
      product,
      link: setId ? 'https://dailymed.nlm.nih.gov/dailymed/lookup.cfm?setid=' + encodeURIComponent(setId) : '',
    };
  }
  return null;
}

async function summarizeFa(env, en) {
  if (!env.AI) return { fa: null, note: 'خلاصهٔ فارسی فعال نیست (Binding هوش مصنوعی با نام AI در Worker تعریف نشده)؛ متن اصلی پایین آمده است.' };
  const messages = [
    { role: 'system', content: 'You turn the "Indications and Usage" text of a drug label into plain Persian (Farsi). ' +
      'Write ONE or TWO short Persian sentences (at most 35 words) saying what the drug is used for, using only facts stated in the text. ' +
      'Do not add dosing, warnings, advice or anything not in the text. Output only the Persian sentences, nothing else.' },
    { role: 'user', content: en.slice(0, 1200) },
  ];
  for (const model of AI_MODELS) {
    try {
      const out = await env.AI.run(model, { messages, max_tokens: 160, temperature: 0.2 });
      const fa = String((out && out.response) || '').trim().replace(/^["«]|["»]$/g, '');
      if (fa && /[\u0600-\u06FF]/.test(fa)) return { fa, model };
    } catch (e) { /* مدل بعدی */ }
  }
  return { fa: null, note: 'خلاصهٔ فارسی ساخته نشد؛ متن اصلی پایین آمده است.' };
}

async function handleIndication(env, b) {
  const names = (Array.isArray(b.names) ? b.names : []).map(String).map(s => s.trim())
    .filter(s => /[a-z]{3,}/i.test(s) && s.length <= 80).slice(0, 4);
  if (!names.length) return { found: false };
  for (const name of names) {
    const ck = name.toLowerCase();
    const hit = await env.DB.prepare('SELECT v, at FROM ind_cache WHERE k = ?').bind(ck).first();
    if (hit && Date.now() - hit.at < 30 * 864e5) {
      const v = JSON.parse(hit.v);
      if (v.found && (v.fa || !env.AI)) return { ...v, cached: true };
      if (!v.found) continue;
    }
    const r = await fdaLookup(name, env);
    if (!r) {
      await env.DB.prepare('INSERT OR REPLACE INTO ind_cache (k, v, at) VALUES (?, ?, ?)').bind(ck, JSON.stringify({ found: false }), Date.now()).run();
      continue;
    }
    const s = await summarizeFa(env, r.en);
    const v = { found: true, query: name, en: r.en, product: r.product, link: r.link, fa: s.fa, note: s.note || '' };
    if (s.fa) await env.DB.prepare('INSERT OR REPLACE INTO ind_cache (k, v, at) VALUES (?, ?, ?)').bind(ck, JSON.stringify(v), Date.now()).run();
    return v;
  }
  return { found: false };
}

/* ───────────── Push subscriptions ───────────── */

async function handleSubscribe(db, b) {
  const device = String(b.device || '');
  const sub = b.sub || {};
  const keys = sub.keys || {};
  if (!device || !sub.endpoint || !keys.p256dh || !keys.auth) return { error: 'bad_subscription' };
  if (!/^https:\/\//.test(sub.endpoint)) return { error: 'bad_endpoint' };
  const persons = Array.isArray(b.persons) ? b.persons.map(String).slice(0, 20) : [];
  await db.prepare(
    `INSERT INTO subs (device, endpoint, p256dh, auth, persons, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(device) DO UPDATE SET endpoint = excluded.endpoint, p256dh = excluded.p256dh,
       auth = excluded.auth, persons = excluded.persons`
  ).bind(device, sub.endpoint, keys.p256dh, keys.auth, JSON.stringify(persons), Date.now()).run();
  return { ok: true };
}

async function handleTestPush(db, device) {
  const sub = await db.prepare('SELECT * FROM subs WHERE device = ?').bind(device).first();
  if (!sub) return { error: 'no_subscription', message: 'این دستگاه هنوز برای اعلان ثبت نشده است' };
  const vapid = await getVapid(db);
  const res = await sendPush(sub, {
    title: 'mediceen', body: 'اعلان آزمایشی — یادآوری‌ها روی این دستگاه کار می‌کند ✓', tag: 'test', url: './',
  }, vapid);
  if (res.status === 404 || res.status === 410) {
    await db.prepare('DELETE FROM subs WHERE device = ?').bind(device).run();
  }
  return { ok: res.ok, status: res.status, detail: res.ok ? '' : (await res.text()).slice(0, 300) };
}

/* ───────────── Reminders (cron) ───────────── */

function localParts(date, tz) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const p = {};
  for (const x of parts) p[x.type] = x.value;
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}

/* این دو تابع عیناً در index.html هم هستند؛ هر تغییری باید در هر دو جا اعمال شود */
function dayNum(date) {
  const [y, m, d] = date.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 864e5);
}
function isDueOn(s, date) {
  if (!s || s.active === false) return false;
  if (s.start && date < s.start) return false;
  if (s.end && date > s.end) return false;
  if (s.freq === 'days') return (s.days || []).includes(new Date(dayNum(date) * 864e5).getUTCDay());
  if (s.freq === 'every') {
    const n = Math.max(1, parseInt(s.every, 10) || 1);
    return ((dayNum(date) - dayNum(s.start || date)) % n + n) % n === 0;
  }
  return true;
}
function hmToMin(t) {
  const [h, m] = String(t).split(':').map(Number);
  return h * 60 + m;
}

const toFa = s => String(s).replace(/\d/g, d => '۰۱۲۳۴۵۶۷۸۹'[d]);

export async function runReminders(db, now) {
  const settings = await db.prepare("SELECT data FROM records WHERE kind = 'settings' AND id = 'main' AND deleted = 0").first();
  let tz = DEFAULT_TZ;
  try { tz = (settings && JSON.parse(settings.data).tz) || DEFAULT_TZ; } catch (e) {}
  const { date, minutes } = localParts(now, tz);

  if (Math.random() < 1 / 60) {
    await db.prepare('DELETE FROM sent WHERE at < ?').bind(Date.now() - 3 * 864e5).run();
  }

  const scheds = (await db.prepare("SELECT id, data FROM records WHERE kind = 'sched' AND deleted = 0").all()).results || [];
  const due = [];
  for (const r of scheds) {
    let s;
    try { s = JSON.parse(r.data); } catch (e) { continue; }
    if (!isDueOn(s, date)) continue;
    for (const t of s.times || []) {
      const m = hmToMin(t);
      if (m <= minutes && m > minutes - WINDOW_MIN) due.push({ s, t, occ: `${r.id}|${date}|${t}` });
    }
  }
  if (!due.length) return { sent: 0 };

  const occs = due.map(x => x.occ);
  const qs = occs.map(() => '?').join(',');
  const already = new Set(((await db.prepare(`SELECT occ FROM sent WHERE occ IN (${qs})`).bind(...occs).all()).results || []).map(r => r.occ));
  let pending = due.filter(x => !already.has(x.occ));
  if (!pending.length) return { sent: 0 };

  const pOccs = pending.map(x => x.occ);
  const pq = pOccs.map(() => '?').join(',');
  const handled = new Set(((await db.prepare(
    `SELECT json_extract(data, '$.occ') AS o FROM records
     WHERE kind = 'ev' AND deleted = 0 AND json_extract(data, '$.occ') IN (${pq})`
  ).bind(...pOccs).all()).results || []).map(r => r.o));

  const ids = [...new Set(pending.flatMap(x => [x.s.medId, x.s.personId]).filter(Boolean))];
  const names = {};
  if (ids.length) {
    const iq = ids.map(() => '?').join(',');
    const rows = (await db.prepare(
      `SELECT kind, id, data FROM records WHERE kind IN ('med', 'person') AND deleted = 0 AND id IN (${iq})`
    ).bind(...ids).all()).results || [];
    for (const r of rows) { try { names[r.id] = JSON.parse(r.data); } catch (e) {} }
  }

  const subs = (await db.prepare('SELECT * FROM subs').all()).results || [];
  const vapid = subs.length ? await getVapid(db) : null;
  const marks = [];
  let count = 0;
  for (const x of pending) {
    marks.push(db.prepare('INSERT OR IGNORE INTO sent (occ, at) VALUES (?, ?)').bind(x.occ, Date.now()));
    if (handled.has(x.occ)) continue;
    const med = names[x.s.medId] || {};
    const person = names[x.s.personId] || {};
    const amount = Number(x.s.dose) > 0 ? `${toFa(x.s.dose)} ${x.s.unit || med.unit || ''}`.trim() : 'طبق دستور';
    const payload = {
      title: `💊 ${med.name || 'یادآوری دارو'}`,
      body: `ساعت ${toFa(x.t)} — ${amount}${person.name ? ' برای ' + person.name : ''}`,
      tag: x.occ,
      url: './?occ=' + encodeURIComponent(x.occ),
    };
    for (const sub of subs) {
      let persons = [];
      try { persons = JSON.parse(sub.persons || '[]'); } catch (e) {}
      if (persons.length && x.s.personId && !persons.includes(x.s.personId)) continue;
      try {
        const res = await sendPush(sub, payload, vapid);
        if (res.status === 404 || res.status === 410) {
          await db.prepare('DELETE FROM subs WHERE device = ?').bind(sub.device).run();
        } else if (res.ok) count++;
      } catch (e) { /* یک دستگاه خراب نباید بقیه را متوقف کند */ }
    }
  }
  if (marks.length) await db.batch(marks);
  return { sent: count };
}

/* ───────────── Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID) ───────────── */

const enc = new TextEncoder();

export function b64u(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function unb64u(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function concat(...arrs) {
  const len = arrs.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}

async function getVapid(db) {
  const row = await db.prepare("SELECT v FROM meta WHERE k = 'vapid'").first();
  if (row) return JSON.parse(row.v);
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = b64u(await crypto.subtle.exportKey('raw', kp.publicKey));
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const v = { pub, jwk };
  await db.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('vapid', ?)").bind(JSON.stringify(v)).run();
  const saved = await db.prepare("SELECT v FROM meta WHERE k = 'vapid'").first();
  return JSON.parse(saved.v);
}

export async function vapidAuth(endpoint, vapid) {
  const aud = new URL(endpoint).origin;
  const header = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(enc.encode(JSON.stringify({
    aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT,
  })));
  const key = await crypto.subtle.importKey('jwk', vapid.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${header}.${claims}`));
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${vapid.pub}`;
}

export async function encryptPayload(p256dh, authSecret, plaintext) {
  const uaPub = unb64u(p256dh);
  const auth = unb64u(authSecret);
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));

  const prkKey = await hmac(auth, shared);
  const ikm = await hmac(prkKey, concat(enc.encode('WebPush: info\0'), uaPub, asPub, new Uint8Array([1])));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);

  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const record = concat(plaintext, new Uint8Array([2]));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, record));

  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return concat(salt, rs, new Uint8Array([asPub.length]), asPub, cipher);
}

async function sendPush(sub, payload, vapid) {
  const body = await encryptPayload(sub.p256dh, sub.auth, enc.encode(JSON.stringify(payload)));
  return fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      'TTL': '3600',
      'Urgency': 'high',
      'Authorization': await vapidAuth(sub.endpoint, vapid),
    },
    body,
  });
}
