// =====================================================================
// BEAT MANAGEMENT SYSTEM — Hosted Digital Business Card Service
// Product:  Beat Management System (BMS)
// Made by:  Beat Digital Consult  ("Your Vision, Our Priority")
//
// This is the small, always-online companion service for the BMS
// Digital Business Card add-on. It gives every card a permanent
// public link. Scanning a card's QR code (or opening its link)
// always lands here — never on a phone-only file — so the profile
// is always live, always up to date, and works for absolutely
// anyone who scans it, with no app install required.
//
// It also acts as the central "switch" for the Digital Business
// Card package: Beat Digital Consult (the owner) approves or
// revokes the add-on per client license from the BMS desktop app,
// and every client's install checks in here to see whether their
// card package is currently active.
// =====================================================================

const http = require('http');
const { Server: SocketIOServer } = require('socket.io');
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { MongoClient } = require('mongodb');

const app = express();

// Render/Railway/Fly (and virtually every PaaS) terminate TLS at a proxy
// in front of this app and forward the request as plain HTTP internally.
// Without this line, req.protocol always reports "http" — even for a
// visitor who came in over https — which produces broken
// "http://card.beatdigital.tech/..." links instead of "https://...".
// This tells Express to trust the proxy's X-Forwarded-Proto header.
app.set('trust proxy', 1);
app.use(express.json({ limit: '6mb' }));

// ---------------------------------------------------------------
// CORS — REQUIRED so the BMS desktop app (running from a file://
// or localhost page) is allowed to call this API from the browser.
// Without this, every save/sync request is silently blocked by the
// browser before it ever reaches this server — which looks exactly
// like "card not syncing" / "profile not found" when you scan it.
// ---------------------------------------------------------------
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-license-key, x-device-id, x-admin-key, x-secret-key');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ---------------------------------------------------------------
// BASIC SECURITY HEADERS (hand-rolled, no extra dependency — a
// production deploy could swap this for the `helmet` package, but
// this covers the essentials for a small service like this one)
// ---------------------------------------------------------------
app.use((req, res, next) => {
  res.header('X-Content-Type-Options', 'nosniff');
  res.header('X-Frame-Options', 'DENY');
  res.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// ---------------------------------------------------------------
// RATE LIMITING (hand-rolled in-memory sliding window — good enough
// for a single-instance deploy on Render/Railway/Fly's free tiers;
// swap for a Redis-backed limiter if you ever run multiple instances)
// ---------------------------------------------------------------
function makeRateLimiter({ windowMs, max }) {
  const hits = new Map(); // ip -> [timestamps]
  return (req, res, next) => {
    const ip = req.ip || req.connection?.remoteAddress || 'unknown';
    const now = Date.now();
    const arr = (hits.get(ip) || []).filter(t => now - t < windowMs);
    arr.push(now);
    hits.set(ip, arr);
    if (arr.length > max) {
      return res.status(429).json({ ok: false, error: 'Too many requests — please slow down and try again shortly.' });
    }
    next();
  };
}
// Generous limit for normal card scans/publishes, tighter for admin
// endpoints where hits should be rare and deliberate.
const publicLimiter = makeRateLimiter({ windowMs: 60 * 1000, max: 120 });
const adminLimiter = makeRateLimiter({ windowMs: 60 * 1000, max: 30 });
const mobilePairLimiter = makeRateLimiter({ windowMs: 60 * 1000, max: 8 });
app.use('/api/admin', adminLimiter);
app.use(publicLimiter);

// ---------------------------------------------------------------
// CONFIG
// ---------------------------------------------------------------
const PORT = process.env.PORT || 3000;
const HUBTEL_CALLBACK_TOKEN = process.env.HUBTEL_CALLBACK_TOKEN || '';
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
// If ADMIN_KEY isn't set in the environment, generate a strong random
// one instead of falling back to a fixed, guessable string. This
// closes the "forgot to set it" hole — a fixed default left in place
// would let anyone approve/revoke licenses or Digital Card packages
// for any client.
//
// BUG FIX (Sept 2026): the generated key used to be re-rolled on
// EVERY boot, which silently broke every admin action (revoke,
// reactivate, plan edits, sync) the moment the host restarted the
// process (Render's free tier does this often — spin-downs,
// redeploys, etc). From the owner's point of view this looked like
// "I revoked a license and it turned back active" — what actually
// happened is the revoke call itself was rejected with 401 (wrong/
// stale admin key), so it never reached the server at all, and the
// next background sync then pulled the server's still-active record
// back over the local copy. To fix this for real without any manual
// setup, a generated key is now persisted to disk the first time it's
// created and reused on every subsequent boot, so it stays stable
// across ordinary restarts on the SAME deployed instance. A full
// redeploy (or a host with a wiped filesystem) will still roll a new
// one — setting ADMIN_KEY as a permanent environment variable in your
// host's dashboard remains the fully-durable fix and always wins over
// the persisted file.
const ADMIN_KEY_PATH = path.join(__dirname, 'data', 'admin_key.txt');
// BUG FIX (v6.11.2 -> this update): the v6.11.2 fix persisted a
// generated ADMIN_KEY to the LOCAL DISK only. That's exactly the same
// ephemeral filesystem this file already warns about for card data a
// few lines down — on Render's free tier (and most free hosts) the
// disk is wiped on every redeploy/spin-down/restart. Any client who
// followed the recommended fix and set MONGODB_URI to make their
// CARDS durable got no such protection for the admin key, because the
// admin key was never written to Mongo — only to the file that keeps
// getting wiped. So the key kept rotating anyway, every revoke kept
// getting silently rejected with 401, and the app's generic "could not
// reach the licensing server" message (which doesn't yet distinguish
// "offline" from "rejected") made that 401 look exactly like the
// server was down/not responding.
//
// Fix: once Mongo is connected, the admin key now lives in the SAME
// durable store as everything else (DB.adminKey, saved via saveDB()),
// and that's what actually survives redeploys. The local file is kept
// only as a same-boot cache and a one-time migration source (so an
// existing key already on disk is picked up and pushed into Mongo
// automatically — no manual re-entry needed). See resolveAdminKey()
// below, which now needs the loaded DB and therefore runs from boot()
// after Mongo/the DB is ready, not at module load time.
function resolveAdminKey(dbAdminKey) {
  if (process.env.ADMIN_KEY) return { key: process.env.ADMIN_KEY, source: 'env' };
  if (dbAdminKey) return { key: dbAdminKey, source: 'db' };
  try {
    const existing = fs.readFileSync(ADMIN_KEY_PATH, 'utf8').trim();
    if (existing) return { key: existing, source: 'persisted-file' };
  } catch (e) { /* no persisted key yet — fall through and create one */ }
  const generated = crypto.randomBytes(24).toString('hex');
  return { key: generated, source: 'generated' };
}
// Placeholders — the real values are set in boot() once the durable
// store (Mongo, if configured, else the local file) has been read.
// Nothing that reads ADMIN_KEY can run before boot()'s httpServer.listen()
// call starts accepting connections, so this is safe.
let ADMIN_KEY = '';
let ADMIN_KEY_WAS_GENERATED = true;
const MONGODB_URI = process.env.MONGODB_URI || '';
const OWNER_LICENSE_KEY = 'BD-OWNER'; // sentinel used by the Beat Digital Consult install itself
const DB_PATH = path.join(__dirname, 'data', 'db.json');
const BRAND = {
  product: 'Beat Management System',
  company: 'Beat Digital Consult',
  tagline: 'Your Vision, Our Priority',
  site: 'https://beatdigital.tech',
  supportEmail: 'admin@beatdigital.tech'
};

// ---------------------------------------------------------------
// PERSISTENCE
//
// IMPORTANT — READ THIS IF CARDS EVER "DISAPPEAR" OR SHOW
// "PROFILE NOT FOUND" AFTER WORKING FINE EARLIER:
//
// Render's FREE web service tier has a completely ephemeral
// filesystem — this is not a bug, it's documented Render
// behaviour, and free services CANNOT attach persistent disks at
// all (only paid services can). Render can also restart a free
// service at any time, and always wipes its local files on every
// restart, redeploy, or spin-down. If MONGODB_URI is not set, this
// server falls back to the local JSON file below — which means
// every card, every package approval, and every stat will be
// silently lost the next time Render restarts this service. That
// is almost certainly why cards work right after you resave them
// and then vanish a short time later.
//
// THE FIX: set MONGODB_URI (a free MongoDB Atlas cluster works
// great and never expires, unlike Render's free Postgres which
// expires after 30 days) — see README-DEPLOY.md for the exact
// steps. Once set, every card survives restarts, redeploys, and
// spin-downs, permanently, for free. For a commercial product you
// should also upgrade the Render web service itself to a paid
// Starter plan (~$7/mo) so it never spins down at all — see
// README-DEPLOY.md for why the free tier's 15-minute spin-down is
// still worth eliminating even once your data is safe.
// ---------------------------------------------------------------
let mongoCollection = null;

async function initMongo() {
  if (!MONGODB_URI) {
    console.warn('\n⚠️  MONGODB_URI is not set — using local file storage only.');
    console.warn('   On Render\'s free tier this means ALL CARDS WILL BE LOST on the');
    console.warn('   next restart/redeploy/spin-down. See README-DEPLOY.md → "Making');
    console.warn('   cards permanent" to fix this before going live with real clients.\n');
    return;
  }
  try {
    const client = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
    await client.connect();
    const db = client.db('beat_management_system');
    mongoCollection = db.collection('card_service_state');
    console.log('✅ Connected to MongoDB — cards will now persist permanently across restarts.');
  } catch (e) {
    console.error('\n⚠️  Could not connect to MongoDB:', e.message);
    console.error('   Falling back to local file storage (NOT persistent on Render free tier).');
    console.error('   Double-check MONGODB_URI is correct and that your Atlas cluster allows');
    console.error('   connections from anywhere (Network Access → 0.0.0.0/0) — see README-DEPLOY.md.\n');
    mongoCollection = null;
  }
}

async function loadDB() {
  if (mongoCollection) {
    try {
      const doc = await mongoCollection.findOne({ _id: 'db' });
      if (doc) return { cards: doc.cards || {}, packages: doc.packages || {}, auditLog: doc.auditLog || [], licenses: doc.licenses || {}, tenantAccounts: doc.tenantAccounts || {}, passwordResetTokens: doc.passwordResetTokens || [], hubtelStatus: doc.hubtelStatus || {}, businessAuditLog: doc.businessAuditLog || [], portals: doc.portals || {}, surveys: doc.surveys || {}, surveyResponses: doc.surveyResponses || {}, teamChat: doc.teamChat || {}, recordComments: doc.recordComments || {}, publicApiData: doc.publicApiData || {}, updates: doc.updates || [], adminKey: doc.adminKey || '', mobilePairings: doc.mobilePairings || {}, mobileSessions: doc.mobileSessions || {}, mobilePayments: doc.mobilePayments || [] };
      return { cards: {}, packages: {}, auditLog: [], licenses: {}, tenantAccounts: {}, passwordResetTokens: [], hubtelStatus: {}, businessAuditLog: [], portals: {}, surveys: {}, surveyResponses: {}, teamChat: {}, recordComments: {}, publicApiData: {}, updates: [], adminKey: '', mobilePairings: {}, mobileSessions: {}, mobilePayments: [] };
    } catch (e) {
      console.error('MongoDB load error, falling back to local file for this boot:', e.message);
    }
  }
  try {
    if (!fs.existsSync(DB_PATH)) return { cards: {}, packages: {}, auditLog: [], licenses: {}, tenantAccounts: {}, passwordResetTokens: [], hubtelStatus: {}, businessAuditLog: [], portals: {}, surveys: {}, surveyResponses: {}, teamChat: {}, recordComments: {}, publicApiData: {}, updates: [], adminKey: '', mobilePairings: {}, mobileSessions: {}, mobilePayments: [] };
    const raw = fs.readFileSync(DB_PATH, 'utf8');
    const parsed = JSON.parse(raw || '{}');
    return { cards: parsed.cards || {}, packages: parsed.packages || {}, auditLog: parsed.auditLog || [], licenses: parsed.licenses || {}, tenantAccounts: parsed.tenantAccounts || {}, passwordResetTokens: parsed.passwordResetTokens || [], hubtelStatus: parsed.hubtelStatus || {}, businessAuditLog: parsed.businessAuditLog || [], portals: parsed.portals || {}, surveys: parsed.surveys || {}, surveyResponses: parsed.surveyResponses || {}, teamChat: parsed.teamChat || {}, recordComments: parsed.recordComments || {}, publicApiData: parsed.publicApiData || {}, updates: parsed.updates || [], adminKey: parsed.adminKey || '', mobilePairings: parsed.mobilePairings || {}, mobileSessions: parsed.mobileSessions || {}, mobilePayments: parsed.mobilePayments || [] };
  } catch (e) {
    console.error('DB load error, starting with an empty store:', e.message);
    return { cards: {}, packages: {}, auditLog: [], licenses: {}, tenantAccounts: {}, passwordResetTokens: [], hubtelStatus: {}, businessAuditLog: [], portals: {}, surveys: {}, surveyResponses: {}, teamChat: {}, recordComments: {}, publicApiData: {}, updates: [], adminKey: '', mobilePairings: {}, mobileSessions: {}, mobilePayments: [] };
  }
}

let DB = { cards: {}, packages: {}, auditLog: [], licenses: {}, tenantAccounts: {}, passwordResetTokens: [], hubtelStatus: {}, businessAuditLog: [], portals: {}, surveys: {}, surveyResponses: {}, teamChat: {}, recordComments: {}, publicApiData: {}, adminKey: '', mobilePairings: {}, mobileSessions: {}, mobilePayments: [] }; // populated for real just before the server starts listening — see boot() below
let saveTimer = null;
function saveDB() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    // Always write the local file too — harmless, and it's an instant
    // fallback if Mongo has a hiccup on this particular boot.
    try {
      fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
      fs.writeFileSync(DB_PATH, JSON.stringify(DB, null, 2));
    } catch (e) {
      console.error('DB file save error:', e.message);
    }
    if (mongoCollection) {
      try {
        await mongoCollection.updateOne(
          { _id: 'db' },
          { $set: { cards: DB.cards, packages: DB.packages, auditLog: DB.auditLog || [], licenses: DB.licenses || {}, tenantAccounts: DB.tenantAccounts || {}, passwordResetTokens: DB.passwordResetTokens || [], hubtelStatus: DB.hubtelStatus || {}, businessAuditLog: DB.businessAuditLog || [], portals: DB.portals || {}, surveys: DB.surveys || {}, surveyResponses: DB.surveyResponses || {}, teamChat: DB.teamChat || {}, recordComments: DB.recordComments || {}, publicApiData: DB.publicApiData || {}, updates: DB.updates || [], adminKey: DB.adminKey || '', mobilePairings: DB.mobilePairings || {}, mobileSessions: DB.mobileSessions || {}, mobilePayments: DB.mobilePayments || [], updatedAt: new Date() } },
          { upsert: true }
        );
      } catch (e) {
        console.error('MongoDB save error (data is still safe in the local file for now):', e.message);
      }
    }
  }, 150);
}

// ---------------------------------------------------------------
// HELPERS
// ---------------------------------------------------------------
const CARD_THEMES = {
  navy: { label: 'Beat Navy', bg: 'linear-gradient(135deg,#0d0d63,#1e1eb8 55%,#2a2ad6)', accent: '#ff6b00', text: '#ffffff' },
  midnight: { label: 'Midnight', bg: 'linear-gradient(135deg,#0f172a,#1e293b)', accent: '#38bdf8', text: '#ffffff' },
  emerald: { label: 'Emerald', bg: 'linear-gradient(135deg,#053b2c,#059669)', accent: '#fde047', text: '#ffffff' },
  royal: { label: 'Royal Purple', bg: 'linear-gradient(135deg,#2e0a4e,#7e22ce)', accent: '#f472b6', text: '#ffffff' },
  charcoal: { label: 'Charcoal Gold', bg: 'linear-gradient(135deg,#1a1a1a,#3a3a3a)', accent: '#d4af37', text: '#ffffff' }
};

function esc(s) {
  return (s == null ? '' : String(s))
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Values embedded in inline scripts must be encoded as JavaScript data,
// not interpolated as source text. Escaping HTML-significant characters
// also prevents a value from terminating its containing <script> element.
function scriptJson(value) {
  return JSON.stringify(value == null ? '' : value).replace(/[<>&\u2028\u2029]/g, ch => ({
    '<': '\\u003c', '>': '\\u003e', '&': '\\u0026',
    '\u2028': '\\u2028', '\u2029': '\\u2029'
  })[ch]);
}

function safeHttpUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : '';
  } catch {
    return '';
  }
}

function safeImageSource(value) {
  const source = String(value || '');
  if (/^data:image\/(?:png|jpe?g|webp|gif);base64,[a-z0-9+/]+=*$/i.test(source) && source.length <= 2_000_000) {
    return source;
  }
  return safeHttpUrl(source);
}

function requireAdmin(req, res, next) {
  const key = req.get('x-admin-key');
  if (!key || key !== ADMIN_KEY) {
    return res.status(401).json({ ok: false, error: 'Invalid or missing admin key.' });
  }
  next();
}

const MOBILE_PAIRING_TTL_MS = 10 * 60 * 1000;
const MOBILE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MOBILE_PLAN_CODES = { starter: 'S', professional: 'P', enterprise: 'E', lifetime: 'L' };
const MOBILE_PAYMENT_METHODS = new Set(['cash', 'bank_transfer', 'mobile_money', 'other']);

function mobileTokenHash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function requireMobileSession(req, res, next) {
  const header = req.get('authorization') || '';
  const match = /^Bearer\s+([A-Za-z0-9_-]{40,})$/i.exec(header);
  if (!match) return res.status(401).json({ ok: false, error: 'Mobile session is missing or invalid.' });

  const tokenHash = mobileTokenHash(match[1]);
  const session = DB.mobileSessions?.[tokenHash];
  if (!session || Date.parse(session.expiresAt) <= Date.now()) {
    if (session) {
      delete DB.mobileSessions[tokenHash];
      saveDB();
    }
    return res.status(401).json({ ok: false, error: 'Mobile session has expired. Pair this device again.' });
  }

  req.mobileSession = { tokenHash, ...session };
  next();
}

function appendMobileAudit(action, licenseKey, req, extra = {}) {
  DB.auditLog = DB.auditLog || [];
  DB.auditLog.unshift({
    at: new Date().toISOString(),
    action,
    licenseKey,
    actor: req.mobileSession?.deviceLabel || 'mobile-owner',
    ...extra
  });
  DB.auditLog = DB.auditLog.slice(0, 500);
}

function makeMobileLicenseKey(plan) {
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const segments = Array.from({ length: 10 }, () => {
    let segment = '';
    while (segment.length < 5) {
      for (const byte of crypto.randomBytes(16)) {
        if (byte < 252) segment += alphabet[byte % alphabet.length];
        if (segment.length === 5) break;
      }
    }
    return segment;
  });
  return `BDC-${MOBILE_PLAN_CODES[plan]}-${segments.join('-')}`;
}

function validateMobilePayment(input) {
  if (!input || input.verified !== true) return 'Confirm that the offline payment was received before continuing.';
  if (!MOBILE_PAYMENT_METHODS.has(input.method)) return 'Choose a valid offline payment method.';
  if (!Number.isFinite(Number(input.amount)) || Number(input.amount) <= 0 || Number(input.amount) > 1000000000) return 'Enter a valid amount greater than zero.';
  if (!/^[A-Z]{3}$/.test(String(input.currency || '').toUpperCase())) return 'Enter a three-letter currency code.';
  if (input.reference != null && String(input.reference).length > 120) return 'Payment reference must be 120 characters or fewer.';
  if (input.notes != null && String(input.notes).length > 500) return 'Payment notes must be 500 characters or fewer.';
  return null;
}

function addMobilePayment(license, input, req, extendMonths = null) {
  const payment = {
    id: crypto.randomBytes(10).toString('hex'),
    licenseKey: license.key,
    businessName: license.businessName || '',
    plan: license.plan,
    method: input.method,
    amount: Number(input.amount),
    currency: String(input.currency).toUpperCase(),
    reference: String(input.reference || '').trim(),
    notes: String(input.notes || '').trim(),
    verified: true,
    recordedAt: new Date().toISOString(),
    ...(extendMonths ? { extendMonths } : {})
  };
  DB.mobilePayments = DB.mobilePayments || [];
  DB.mobilePayments.unshift(payment);
  DB.mobilePayments = DB.mobilePayments.slice(0, 2000);
  appendMobileAudit('mobile-payment-recorded', license.key, req, { paymentId: payment.id, amount: payment.amount, currency: payment.currency });
  return payment;
}

function buildVCard(card) {
  const v = s => (s || '').toString().replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
  const L = ['BEGIN:VCARD', 'VERSION:3.0'];
  L.push(`N:${v(card.lastName)};${v(card.firstName)};;;`);
  L.push(`FN:${v(card.fullName || ((card.firstName || '') + ' ' + (card.lastName || '')).trim())}`);
  if (card.company) L.push(`ORG:${v(card.company)}${card.department ? ';' + v(card.department) : ''}`);
  if (card.jobTitle) L.push(`TITLE:${v(card.jobTitle)}`);
  (card.phones || []).forEach(p => { if (p.number) L.push(`TEL;TYPE=${p.type || 'CELL'},VOICE:${v(p.number)}`); });
  (card.emails || []).forEach(e => { if (e) L.push(`EMAIL;TYPE=INTERNET:${v(e)}`); });
  if (card.website) L.push(`URL:${v(card.website)}`);
  if (card.address) L.push(`ADR;TYPE=WORK:;;${v(card.address)};;;;`);
  if (card.bio) L.push(`NOTE:${v(card.bio)}`);
  L.push('END:VCARD');
  return L.join('\r\n');
}

function newId() {
  return 'card_' + crypto.randomBytes(8).toString('hex');
}

function isPackageEnabled(licenseKey) {
  if (!licenseKey) return false;
  if (licenseKey === OWNER_LICENSE_KEY) return true; // Beat Digital's own demo cards always work
  const pkg = DB.packages[licenseKey];
  return !!(pkg && pkg.enabled);
}

// ---------------------------------------------------------------
// PUBLIC: service health / info page
// ---------------------------------------------------------------
app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${BRAND.product} — Card Profile Service</title>
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <style>body{font-family:Segoe UI,Arial,sans-serif;background:#0d0d63;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;text-align:center;padding:24px}
  .box{max-width:460px}h1{margin:0 0 6px;font-size:22px}p{opacity:.85;font-size:14px;line-height:1.6}a{color:#ff6b00;font-weight:700;text-decoration:none}</style>
  </head><body><div class="box">
  <h1>🪪 ${BRAND.product}</h1>
  <p>Digital Business Card profile service — online and ready.<br>Every scanned card resolves to a live public profile here.</p>
  <p>Built &amp; owned by <a href="${BRAND.site}">${BRAND.company}</a></p>
  </div></body></html>`);
});

app.get('/healthz', (req, res) => res.json({ ok: true, product: BRAND.product, company: BRAND.company, cards: Object.keys(DB.cards).length, storage: mongoCollection ? 'mongodb' : 'file-only (not persistent on Render free tier)' }));

// ---------------------------------------------------------------
// CARD SYNC  (called by the BMS desktop app whenever a card is saved)
// ---------------------------------------------------------------
// Basic shape/size validation — this is not a substitute for real
// per-user auth (see the note on isPackageEnabled/licenseKey below),
// but it stops obviously malformed or oversized payloads from being
// stored and served back to the public.
const CARD_FIELD_LIMITS = {
  firstName: 100, lastName: 100, fullName: 150, jobTitle: 150, company: 150,
  department: 100, bio: 1000, website: 500, address: 300
};
function validateCardPayload(card) {
  for (const [field, max] of Object.entries(CARD_FIELD_LIMITS)) {
    if (card[field] != null && String(card[field]).length > max) {
      return `Field "${field}" exceeds the maximum length of ${max} characters.`;
    }
  }
  if (card.phones && (!Array.isArray(card.phones) || card.phones.length > 10)) return 'Too many phone numbers.';
  if (card.emails && (!Array.isArray(card.emails) || card.emails.length > 10)) return 'Too many email addresses.';
  return null;
}

app.post('/api/cards', (req, res) => {
  const licenseKey = requireActivatedDevice(req, res);
  if (!licenseKey) return;
  if (!isPackageEnabled(licenseKey)) {
    return res.status(403).json({ ok: false, error: 'Digital Business Card package is not active for this license. Ask Beat Digital Consult (or your account admin) to approve it.' });
  }
  const card = req.body || {};
  const validationError = validateCardPayload(card);
  if (validationError) return res.status(400).json({ ok: false, error: validationError });

  // A card can only be updated by the license key that owns it — a
  // license key can't overwrite another license's existing card by
  // guessing/reusing its id.
  if (card.id && DB.cards[card.id] && DB.cards[card.id].licenseKey !== licenseKey) {
    return res.status(403).json({ ok: false, error: 'This card belongs to a different license.' });
  }

  if (!card.id) card.id = newId();
  const existing = DB.cards[card.id] || {};
  DB.cards[card.id] = {
    ...existing,
    ...card,
    licenseKey,
    stats: existing.stats || { views: 0, saves: 0, shares: 0 },
    syncedAt: new Date().toISOString()
  };
  saveDB();
  const base = `${req.protocol}://${req.get('host')}`;
  res.json({ ok: true, id: card.id, url: `${base}/c/${card.id}` });
});

app.delete('/api/cards/:id', (req, res) => {
  const licenseKey = requireActivatedDevice(req, res);
  if (!licenseKey) return;
  const c = DB.cards[req.params.id];
  if (c && c.licenseKey === licenseKey) { delete DB.cards[req.params.id]; saveDB(); }
  res.json({ ok: true });
});

app.get('/api/cards/:id', (req, res) => {
  const c = DB.cards[req.params.id];
  // Never allow this JSON endpoint to bypass the privacy check made by
  // the public profile route. Return an explicit public-field projection,
  // not the stored object, so private/unknown fields and the license key
  // can never escape through this endpoint.
  if (!c || c.privacy === 'private') return res.status(404).json({ ok: false, error: 'Not found' });
  const publicCard = {
    id: String(req.params.id || '').slice(0, 160),
    privacy: c.privacy || 'public',
    firstName: String(c.firstName || '').slice(0, 100),
    lastName: String(c.lastName || '').slice(0, 100),
    fullName: String(c.fullName || '').slice(0, 200),
    company: String(c.company || '').slice(0, 200),
    department: String(c.department || '').slice(0, 100),
    jobTitle: String(c.jobTitle || '').slice(0, 120),
    phones: (Array.isArray(c.phones) ? c.phones : []).slice(0, 10)
      .filter(p => p && p.number).map(p => ({ type: String(p.type || 'Phone').slice(0, 40), number: String(p.number).slice(0, 60) })),
    emails: (Array.isArray(c.emails) ? c.emails : []).filter(Boolean).slice(0, 10).map(e => String(e).slice(0, 200)),
    website: safeHttpUrl(c.website),
    address: String(c.address || '').slice(0, 500),
    bio: String(c.bio || '').slice(0, 2000),
    photoUrl: safeImageSource(c.photoUrl),
    logoUrl: safeImageSource(c.logoUrl),
    theme: Object.prototype.hasOwnProperty.call(CARD_THEMES, c.theme) ? c.theme : 'navy',
    socials: {
      linkedin: safeHttpUrl(c.socials?.linkedin),
      instagram: safeHttpUrl(c.socials?.instagram),
      facebook: safeHttpUrl(c.socials?.facebook),
      twitter: safeHttpUrl(c.socials?.twitter),
      tiktok: safeHttpUrl(c.socials?.tiktok),
      whatsapp: String(c.socials?.whatsapp || '').replace(/[^0-9]/g, '').slice(0, 30)
    },
    idBadge: c.idBadge ? {
      status: c.idBadge.status === 'verified' ? 'verified' : 'unverified',
      idNumber: String(c.idBadge.idNumber || '').slice(0, 80),
      department: String(c.idBadge.department || '').slice(0, 100),
      issuedDate: String(c.idBadge.issuedDate || '').slice(0, 40),
      validUntil: String(c.idBadge.validUntil || '').slice(0, 40)
    } : null,
    stats: {
      views: Number.isFinite(Number(c.stats?.views)) ? Number(c.stats.views) : 0,
      saves: Number.isFinite(Number(c.stats?.saves)) ? Number(c.stats.saves) : 0,
      shares: Number.isFinite(Number(c.stats?.shares)) ? Number(c.stats.shares) : 0
    }
  };
  res.json({ ok: true, card: publicCard });
});

// Client-side "beacon" call for save/share button clicks on the profile page
app.post('/api/cards/:id/track', (req, res) => {
  const c = DB.cards[req.params.id];
  if (!c || c.privacy === 'private') return res.status(404).json({ ok: false });
  const type = ['views', 'saves', 'shares'].includes(req.body?.type) ? req.body.type : null;
  if (type) { c.stats[type] = (c.stats[type] || 0) + 1; saveDB(); }
  res.json({ ok: true, stats: c.stats });
});

// ---------------------------------------------------------------
// PUBLIC PROFILE PAGE — this is what opens when anyone scans a card
// ---------------------------------------------------------------
app.get('/c/:id', (req, res) => {
  const card = DB.cards[req.params.id];
  if (!card || card.privacy === 'private') {
    return res.status(404).send(notFoundPage());
  }
  // ── SUSPENSION CHECK ──────────────────────────────────
  // A card (Digital Business Card OR a Premium ID Card's public
  // verification page — both are served from here) belongs to a
  // license key. If that license's Digital Card package has been
  // revoked since the card was published, the public page must stop
  // resolving immediately — a scanned QR/printed card should not go
  // on working for a client Beat Digital Consult has cut off. This
  // is checked live on every scan, not just at publish time.
  if (!isPackageEnabled(card.licenseKey)) {
    return res.status(403).send(suspendedPage());
  }
  card.stats = card.stats || { views: 0, saves: 0, shares: 0 };
  card.stats.views += 1;
  saveDB();
  res.send(renderProfilePage(card, req));
});

app.get('/vcf/:id', (req, res) => {
  const card = DB.cards[req.params.id];
  if (!card || card.privacy === 'private') return res.status(404).send('Not found');
  if (!isPackageEnabled(card.licenseKey)) {
    return res.status(403).send(suspendedPage());
  }
  card.stats.saves = (card.stats.saves || 0) + 1;
  saveDB();
  const name = (card.fullName || `${card.firstName || ''} ${card.lastName || ''}`).trim() || 'contact';
  const safeFilename = name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'contact';
  res.set('Content-Type', 'text/vcard');
  res.set('Content-Disposition', `attachment; filename="${safeFilename}.vcf"`);
  res.send(buildVCard(card));
});

function notFoundPage() {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Profile not found</title>
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <style>body{font-family:Segoe UI,Arial,sans-serif;background:#f2f3f8;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;text-align:center;padding:24px}
  .box{max-width:380px}h1{font-size:20px;color:#222}p{color:#666;font-size:13.5px;line-height:1.6}</style>
  </head><body><div class="box"><h1>🔍 Profile not found</h1>
  <p>This card link is invalid, has been removed, or was set to private by its owner.</p>
  <p style="margin-top:18px;font-size:11.5px;color:#999">${BRAND.product} · ${BRAND.company}</p>
  </div></body></html>`;
}

function suspendedPage() {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Card suspended</title>
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <style>body{font-family:Segoe UI,Arial,sans-serif;background:#f2f3f8;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;text-align:center;padding:24px}
  .box{max-width:380px}h1{font-size:20px;color:#b91c1c}p{color:#666;font-size:13.5px;line-height:1.6}</style>
  </head><body><div class="box"><h1>⏸️ This card is currently suspended</h1>
  <p>The Digital Card package for this account is not currently active, so this profile is temporarily unavailable. The card owner should contact ${BRAND.company} to reactivate it.</p>
  <p style="margin-top:18px;font-size:11.5px;color:#999">${BRAND.product} · ${BRAND.company}</p>
  </div></body></html>`;
}

function renderProfilePage(card, req) {
  const th = CARD_THEMES[card.theme] || CARD_THEMES.navy;
  const name = card.fullName || `${card.firstName || ''} ${card.lastName || ''}`.trim() || 'Contact';
  const base = `${req.protocol}://${req.get('host')}`;
  const profileIdJson = scriptJson(card.id);
  const baseJson = scriptJson(base);
  const photoUrl = safeImageSource(card.photoUrl);
  const logoUrl = safeImageSource(card.logoUrl);
  const website = safeHttpUrl(card.website);
  const phones = (card.phones || []).filter(p => p.number);
  const emails = (card.emails || []).filter(Boolean);
  const socials = [
    card.socials?.linkedin && ['LinkedIn', '🔗', safeHttpUrl(card.socials.linkedin)],
    card.socials?.instagram && ['Instagram', '📷', safeHttpUrl(card.socials.instagram)],
    card.socials?.facebook && ['Facebook', '📘', safeHttpUrl(card.socials.facebook)],
    card.socials?.twitter && ['X / Twitter', '✖️', safeHttpUrl(card.socials.twitter)],
    card.socials?.whatsapp && ['WhatsApp', '💬', 'https://wa.me/' + card.socials.whatsapp.replace(/[^0-9]/g, '')],
    card.socials?.tiktok && ['TikTok', '🎵', safeHttpUrl(card.socials.tiktok)]
  ].filter(row => row && row[2]);

  const rows = [];
  phones.forEach((p, i) => rows.push(`<a class="row" href="tel:${esc(p.number)}"><div class="ic">📞</div><div><div class="lbl">${esc(p.type || 'Phone')}</div><div class="val">${esc(p.number)}</div></div></a>`));
  emails.forEach(e => rows.push(`<a class="row" href="mailto:${esc(e)}"><div class="ic">✉️</div><div><div class="lbl">Email</div><div class="val">${esc(e)}</div></div></a>`));
  if (website) rows.push(`<a class="row" target="_blank" rel="noopener" href="${esc(website)}"><div class="ic">🌐</div><div><div class="lbl">Website</div><div class="val">${esc(website)}</div></div></a>`);
  if (card.address) rows.push(`<div class="row"><div class="ic">📍</div><div><div class="lbl">Address</div><div class="val">${esc(card.address)}</div></div></div>`);
  socials.forEach(([label, icon, url]) => rows.push(`<a class="row" target="_blank" rel="noopener" href="${esc(url)}"><div class="ic">${icon}</div><div><div class="lbl">${esc(label)}</div><div class="val">${esc(url)}</div></div></a>`));

  const waLink = card.socials?.whatsapp ? safeHttpUrl(`https://wa.me/${card.socials.whatsapp.replace(/[^0-9]/g, '')}`) : '';
  const firstPhone = phones[0]?.number || '';

  // ── Employee ID verification panel ──
  // Present only for cards published from the Premium ID Card
  // designer (card.idBadge is set). Gives anyone who scans a
  // printed staff ID an instant, always-current way to confirm the
  // holder is a real, currently-active employee — not just a
  // vCard-style contact block.
  const badge = card.idBadge;
  let verifyHtml = '';
  if (badge) {
    const isVerified = badge.status === 'verified';
    const badgeColor = isVerified ? '#16a34a' : '#dc2626';
    const badgeBg = isVerified ? '#dcfce7' : '#fee2e2';
    const badgeLabel = isVerified ? '✅ Verified Active Employee' : '⚠️ Not a Current Employee';
    verifyHtml = `
    <div class="verify">
      <div class="verify-pill" style="background:${badgeBg};color:${badgeColor}">${badgeLabel}</div>
      <div class="verify-grid">
        <div><span>Employee ID</span><strong>${esc(badge.idNumber||'—')}</strong></div>
        <div><span>Department</span><strong>${esc(badge.department||'—')}</strong></div>
        <div><span>Issued</span><strong>${esc(badge.issuedDate||'—')}</strong></div>
        <div><span>Valid Until</span><strong>${esc(badge.validUntil||'—')}</strong></div>
      </div>
    </div>`;
  }

  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(name)} — ${badge ? 'Employee Verification' : 'Digital Business Card'}</title>
<meta property="og:title" content="${esc(name)}${card.company ? ' · ' + esc(card.company) : ''}">
<meta property="og:description" content="${esc(card.jobTitle || (badge ? 'Employee ID Verification' : 'Digital Business Card'))}">
  ${photoUrl ? `<meta property="og:image" content="${esc(photoUrl)}">` : ''}
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:Segoe UI,Arial,sans-serif;background:#f2f3f8;display:flex;justify-content:center;padding:26px 14px;min-height:100vh}
.wrap{width:100%;max-width:420px}
.hero{background:${th.bg};color:${th.text};border-radius:20px 20px 0 0;padding:34px 24px 26px;text-align:center;position:relative}
.photo{width:96px;height:96px;border-radius:50%;object-fit:cover;border:4px solid rgba(255,255,255,.65);margin-bottom:12px;background:rgba(255,255,255,.2)}
.ph-fallback{display:flex;align-items:center;justify-content:center;font-size:30px;font-weight:800}
.name{font-size:22px;font-weight:800}
.title{font-size:13.5px;opacity:.92;margin-top:3px}
.company{font-size:13.5px;opacity:.92;font-weight:700}
.body{background:#fff;border-radius:0 0 20px 20px;padding:22px 24px;box-shadow:0 10px 40px rgba(0,0,0,.12)}
.verify{margin-bottom:16px}
.verify-pill{display:inline-block;font-size:12px;font-weight:800;padding:7px 14px;border-radius:999px;margin-bottom:12px}
.verify-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px 16px;background:#f7f7fb;border-radius:10px;padding:14px}
.verify-grid div{display:flex;flex-direction:column;gap:2px}
.verify-grid span{font-size:10px;color:#888;text-transform:uppercase;letter-spacing:.4px}
.verify-grid strong{font-size:13px;color:#222}
.row{display:flex;align-items:center;gap:12px;padding:11px 0;border-bottom:1px solid #eee;text-decoration:none;color:#222}
.row:last-child{border-bottom:none}
.ic{width:34px;height:34px;border-radius:9px;background:${th.accent}22;display:flex;align-items:center;justify-content:center;font-size:16px;flex-shrink:0}
.lbl{font-size:10.5px;color:#888;text-transform:uppercase;letter-spacing:.4px}
.val{font-size:13.5px;font-weight:600;word-break:break-word}
.btnRow{display:flex;gap:10px;margin:18px 0 6px;flex-wrap:wrap}
.btn{flex:1;min-width:130px;text-align:center;padding:12px 10px;border-radius:10px;font-weight:700;font-size:13px;text-decoration:none;cursor:pointer;border:none;color:#111}
.btn.primary{background:${th.accent}}
.btn.outline{background:#f2f3f8;color:#222}
.bio{font-size:13px;color:#555;line-height:1.5;padding:14px 0;border-bottom:1px solid #eee}
.qrsec{text-align:center;margin-top:20px;padding-top:18px;border-top:1px dashed #ddd}
.foot{text-align:center;font-size:10.5px;color:#aaa;margin-top:16px}
.foot a{color:#888}
</style></head><body><div class="wrap">
<div class="hero">
  ${logoUrl ? `<img src="${esc(logoUrl)}" style="position:absolute;top:14px;right:14px;width:38px;height:38px;object-fit:contain;background:#fff;border-radius:8px;padding:3px">` : ''}
  ${photoUrl ? `<img class="photo" src="${esc(photoUrl)}">` : `<div class="photo ph-fallback">${esc(name.substring(0, 2).toUpperCase())}</div>`}
  <div class="name">${esc(name)}</div>
  ${card.jobTitle ? `<div class="title">${esc(card.jobTitle)}</div>` : ''}
  ${card.company ? `<div class="company">${esc(card.company)}</div>` : ''}
</div>
<div class="body">
  ${verifyHtml}
  ${card.bio ? `<div class="bio">${esc(card.bio)}</div>` : ''}
  ${rows.join('')}
  <div class="btnRow">
    <button class="btn primary" onclick="saveContact()">💾 Save Contact</button>
    ${firstPhone ? `<a class="btn outline" href="tel:${esc(firstPhone)}">📞 Call</a>` : ''}
    ${waLink ? `<a class="btn outline" href="${waLink}" target="_blank" rel="noopener" onclick="track('shares')">💬 WhatsApp</a>` : ''}
    ${emails[0] ? `<a class="btn outline" href="mailto:${esc(emails[0])}">✉️ Email</a>` : ''}
  </div>
  <div class="qrsec">
    <div style="font-size:10.5px;color:#999">Viewed via secure link · ${BRAND.product}</div>
  </div>
</div>
<div class="foot">${badge ? 'Employee Verification' : 'Digital Business Card'} by ${BRAND.company} · "${BRAND.tagline}"<br><a href="${BRAND.site}" target="_blank" rel="noopener">${BRAND.site.replace('https://', '')}</a></div>
</div>
<script>
function track(type){ try{ fetch(${baseJson}+'/api/cards/'+encodeURIComponent(${profileIdJson})+'/track',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:type})}); }catch(e){} }
function saveContact(){ track('saves'); window.location.href = ${baseJson}+'/vcf/'+encodeURIComponent(${profileIdJson}); }
</script>
</body></html>`;
}

// ---------------------------------------------------------------
// LICENSE REGISTRY — server-authoritative seat/device enforcement
//
// WHY THIS EXISTS: the BMS desktop app previously enforced its
// "1 license = 1 computer" rule entirely inside the client's own
// browser (localStorage). Anyone with DevTools open on their own
// machine could edit that data directly and bypass the limit — no
// server was ever checked. This registry is the fix: it's the one
// place a technical client CAN'T simply edit their way around,
// because it runs on a machine they don't control. The desktop app
// now calls /api/license/:key/checkin on every activation, sign-in,
// and roughly once a minute while a client session is open, and
// trusts THIS server's verdict over anything in its own storage.
//
// This raises the bar a lot — it can't be beaten by editing
// localStorage anymore — but it isn't absolute: someone could still
// intercept/patch the network call itself in a modified client.
// True tamper-proofing of a fully client-controlled desktop app
// isn't achievable; this closes the specific, easy bypass.
// ---------------------------------------------------------------
const PLAN_CODES = { S: 'starter', P: 'professional', E: 'enterprise', L: 'lifetime' };

function parseLicenseKey(key) {
  const parts = (key || '').trim().toUpperCase().split('-');
  // BDC-{plan}-XXXXX (×10 groups) = 12 parts, 50 random characters.
  // Kept in lockstep with License.generateKey/validateKey/activateKey
  // in beat-bms/js/auth.js — all three must agree on the key shape,
  // or activation succeeds on one side and fails on the other.
  if (parts.length !== 12 || parts[0] !== 'BDC') return null;
  const plan = PLAN_CODES[parts[1]];
  if (!plan) return null;
  return { key: parts.join('-'), plan };
}

// License keys are entered manually, copied from email, and restored from
// older backups. Keep every collaboration lookup on the same canonical key
// used by the check-in and admin endpoints. Without this, a harmless casing
// or whitespace difference made Socket.IO look up a missing license and
// report the misleading "License is not active" message.
function canonicalLicenseKey(key) {
  return String(key || '').trim().toUpperCase();
}

function licenseStatusOf(lic) {
  if (!lic) return 'not-found';
  if (lic.status !== 'active') return lic.status;
  if (lic.expiresAt && new Date(lic.expiresAt) < new Date()) return 'expired';
  return 'active';
}

// Owner-only device pairing. The permanent ADMIN_KEY is used only by the
// existing owner desktop app; it is never returned to or stored by the APK.
app.post('/api/admin/mobile-pairings', requireAdmin, (req, res) => {
  DB.mobilePairings = DB.mobilePairings || {};
  const now = Date.now();
  Object.entries(DB.mobilePairings).forEach(([hash, pairing]) => {
    if (Date.parse(pairing.expiresAt) <= now) delete DB.mobilePairings[hash];
  });
  const code = crypto.randomBytes(8).toString('hex').toUpperCase().match(/.{4}/g).join('-');
  const expiresAt = new Date(now + MOBILE_PAIRING_TTL_MS).toISOString();
  DB.mobilePairings[mobileTokenHash(code.replace(/-/g, ''))] = { expiresAt, createdAt: new Date(now).toISOString() };
  saveDB();
  res.json({ ok: true, code, expiresAt });
});

// A pairing code is random, single-use, short-lived, IP-rate-limited, and
// stored only as a SHA-256 hash. The returned bearer token is also stored
// only as a hash and can be revoked by signing out on the paired device.
app.post('/api/mobile/pair', mobilePairLimiter, (req, res) => {
  const normalized = String(req.body?.code || '').toUpperCase().replace(/[^A-F0-9]/g, '');
  if (!/^[A-F0-9]{16}$/.test(normalized)) {
    return res.status(400).json({ ok: false, error: 'Enter the 16-character pairing code shown in the owner desktop app.' });
  }
  const codeHash = mobileTokenHash(normalized);
  const pairing = DB.mobilePairings?.[codeHash];
  if (!pairing || Date.parse(pairing.expiresAt) <= Date.now()) {
    if (pairing) delete DB.mobilePairings[codeHash];
    return res.status(400).json({ ok: false, error: 'Pairing code is invalid, expired, or already used. Generate a new code on the owner desktop.' });
  }

  delete DB.mobilePairings[codeHash];
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + MOBILE_SESSION_TTL_MS).toISOString();
  const deviceLabel = String(req.body?.deviceLabel || 'BMS mobile device').trim().slice(0, 80) || 'BMS mobile device';
  DB.mobileSessions = DB.mobileSessions || {};
  DB.mobileSessions[mobileTokenHash(token)] = { deviceLabel, createdAt: new Date().toISOString(), expiresAt };
  DB.auditLog = DB.auditLog || [];
  DB.auditLog.unshift({ at: new Date().toISOString(), action: 'mobile-device-paired', actor: deviceLabel });
  DB.auditLog = DB.auditLog.slice(0, 500);
  saveDB();
  res.json({ ok: true, token, expiresAt, deviceLabel });
});

app.get('/api/mobile/session', requireMobileSession, (req, res) => {
  res.json({ ok: true, expiresAt: req.mobileSession.expiresAt, deviceLabel: req.mobileSession.deviceLabel });
});

app.post('/api/mobile/logout', requireMobileSession, (req, res) => {
  delete DB.mobileSessions[req.mobileSession.tokenHash];
  appendMobileAudit('mobile-device-unpaired', null, req);
  saveDB();
  res.json({ ok: true });
});

app.get('/api/mobile/licenses', requireMobileSession, (req, res) => {
  const licenses = Object.values(DB.licenses || {})
    .map(license => ({
      ...license,
      businessName: license.businessName || license.customerName || '',
      customerName: license.customerName || license.businessName || '',
      customerEmail: license.customerEmail || '',
      status: licenseStatusOf(license),
      activations: license.activations || []
    }))
    .sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
  res.json({ ok: true, licenses });
});

app.post('/api/mobile/licenses', requireMobileSession, (req, res) => {
  const body = req.body || {};
  const plan = String(body.plan || '').toLowerCase();
  const businessName = String(body.businessName || '').trim();
  const customerEmail = String(body.customerEmail || '').trim().toLowerCase();
  const maxInstalls = Number(body.maxInstalls);
  const expiryMonths = body.expiryMonths;
  const paymentError = validateMobilePayment(body.payment);

  if (!MOBILE_PLAN_CODES[plan]) return res.status(400).json({ ok: false, error: 'Choose a valid BMS plan.' });
  if (!businessName || businessName.length > 160) return res.status(400).json({ ok: false, error: 'Business name is required and must be 160 characters or fewer.' });
  if (customerEmail && (customerEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail))) return res.status(400).json({ ok: false, error: 'Enter a valid customer email address.' });
  if (!Number.isInteger(maxInstalls) || maxInstalls < 1 || maxInstalls > 10) return res.status(400).json({ ok: false, error: 'Maximum installs must be a whole number from 1 to 10.' });
  if (plan !== 'lifetime' && expiryMonths !== null && expiryMonths !== undefined && (!Number.isInteger(expiryMonths) || expiryMonths < 1 || expiryMonths > 120)) return res.status(400).json({ ok: false, error: 'Expiry must be from 1 to 120 months, or blank.' });
  if (body.notes != null && String(body.notes).length > 500) return res.status(400).json({ ok: false, error: 'License notes must be 500 characters or fewer.' });
  if (paymentError) return res.status(400).json({ ok: false, error: paymentError });

  const now = new Date();
  let key = makeMobileLicenseKey(plan);
  while (DB.licenses?.[key]) key = makeMobileLicenseKey(plan);
  const expiresAt = plan === 'lifetime' || !expiryMonths
    ? null
    : new Date(now.getTime() + expiryMonths * 30 * 24 * 60 * 60 * 1000).toISOString();
  const license = {
    key,
    businessName,
    customerName: businessName,
    customerEmail,
    plan,
    maxInstalls,
    status: 'active',
    expiresAt,
    activations: [],
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    notes: String(body.notes || '').trim()
  };
  DB.licenses = DB.licenses || {};
  DB.licenses[key] = license;
  const payment = addMobilePayment(license, body.payment, req);
  license.paymentId = payment.id;
  appendMobileAudit('mobile-license-create', key, req, { plan, businessName });
  saveDB();
  res.status(201).json({ ok: true, license, payment });
});

app.post('/api/mobile/licenses/:key/revoke', requireMobileSession, (req, res) => {
  const parsed = parseLicenseKey(req.params.key);
  const license = parsed && DB.licenses[parsed.key];
  if (!license) return res.status(404).json({ ok: false, error: 'License not found.' });
  license.status = 'revoked';
  license.updatedAt = new Date().toISOString();
  appendMobileAudit('mobile-license-revoke', parsed.key, req);
  saveDB();
  res.json({ ok: true, license: { ...license, status: licenseStatusOf(license) } });
});

app.post('/api/mobile/licenses/:key/reactivate', requireMobileSession, (req, res) => {
  const parsed = parseLicenseKey(req.params.key);
  const license = parsed && DB.licenses[parsed.key];
  if (!license) return res.status(404).json({ ok: false, error: 'License not found.' });
  license.status = 'active';
  license.updatedAt = new Date().toISOString();
  appendMobileAudit('mobile-license-reactivate', parsed.key, req);
  saveDB();
  res.json({ ok: true, license: { ...license, status: licenseStatusOf(license) } });
});

app.post('/api/mobile/licenses/:key/transfer', requireMobileSession, (req, res) => {
  const parsed = parseLicenseKey(req.params.key);
  const license = parsed && DB.licenses[parsed.key];
  if (!license) return res.status(404).json({ ok: false, error: 'License not found.' });
  license.activations = [];
  license.updatedAt = new Date().toISOString();
  appendMobileAudit('mobile-license-transfer', parsed.key, req);
  saveDB();
  res.json({ ok: true, license: { ...license, status: licenseStatusOf(license) } });
});

app.post('/api/mobile/licenses/:key/payments', requireMobileSession, (req, res) => {
  const parsed = parseLicenseKey(req.params.key);
  const license = parsed && DB.licenses[parsed.key];
  if (!license) return res.status(404).json({ ok: false, error: 'License not found.' });
  const body = req.body || {};
  const paymentError = validateMobilePayment(body);
  const extendMonths = body.extendMonths == null ? null : Number(body.extendMonths);
  if (paymentError) return res.status(400).json({ ok: false, error: paymentError });
  if (extendMonths !== null && (!Number.isInteger(extendMonths) || extendMonths < 1 || extendMonths > 120)) return res.status(400).json({ ok: false, error: 'Renewal term must be from 1 to 120 months.' });
  if (extendMonths && license.plan === 'lifetime') return res.status(400).json({ ok: false, error: 'Lifetime licenses do not have an expiry date.' });

  if (extendMonths) {
    const currentExpiry = license.expiresAt && Date.parse(license.expiresAt) > Date.now()
      ? Date.parse(license.expiresAt)
      : Date.now();
    license.expiresAt = new Date(currentExpiry + extendMonths * 30 * 24 * 60 * 60 * 1000).toISOString();
    license.status = 'active';
    license.updatedAt = new Date().toISOString();
  }
  const payment = addMobilePayment(license, body, req, extendMonths);
  saveDB();
  res.status(201).json({ ok: true, payment, license: { ...license, status: licenseStatusOf(license) } });
});

app.get('/api/mobile/payments', requireMobileSession, (req, res) => {
  res.json({ ok: true, payments: (DB.mobilePayments || []).slice(0, 100) });
});

app.get('/api/mobile/audit-log', requireMobileSession, (req, res) => {
  const auditLog = (DB.auditLog || [])
    .filter(entry => /license|mobile|device-checkin/i.test(entry.action || ''))
    .slice(0, 100);
  res.json({ ok: true, auditLog });
});

// Public: activation / ongoing sign-in verification. Rate-limited by
// the general publicLimiter above. No admin key needed — a license
// key by itself only proves you know the key, not that you're the
// owner, so this endpoint deliberately can't do anything an admin
// key can (revoke, change plan, etc.) — it can only check in a device
// against seats that were already provisioned by the owner.
app.post('/api/license/:key/checkin', (req, res) => {
  const parsed = parseLicenseKey(req.params.key);
  if (!parsed) return res.status(400).json({ ok: false, error: 'Invalid license key format.' });
  const { deviceId, deviceLabel } = req.body || {};
  if (!deviceId) return res.status(400).json({ ok: false, error: 'deviceId is required.' });

  const lic = DB.licenses[parsed.key];
  const status = licenseStatusOf(lic);
  if (status === 'not-found') return res.status(404).json({ ok: false, found: false, error: 'License key not found. Contact admin@beatdigital.tech.' });
  if (status === 'revoked') return res.status(403).json({ ok: false, found: true, status, error: 'This license has been revoked. Contact admin@beatdigital.tech.' });
  if (status === 'expired') return res.status(403).json({ ok: false, found: true, status, error: 'This license has expired. Contact admin@beatdigital.tech to renew.' });

  lic.activations = lic.activations || [];
  const already = lic.activations.find(a => a.deviceId === deviceId);
  if (already) {
    already.lastSeenAt = new Date().toISOString();
    saveDB();
    return res.json({ ok: true, found: true, status: 'active', plan: lic.plan, maxInstalls: lic.maxInstalls, expiresAt: lic.expiresAt, claimed: false });
  }

  if (lic.activations.length >= (lic.maxInstalls || 1)) {
    const activatedOn = lic.activations.map(a => a.deviceLabel || a.deviceId).join(', ');
    return res.status(403).json({
      ok: false, found: true, status: 'seat-limit',
      error: `This license key is already activated on ${lic.activations.length} computer(s) (max: ${lic.maxInstalls || 1}). A license key can only be used on one computer at a time. Ask Beat Digital Consult to transfer it before signing in on this device.`,
      activatedOn
    });
  }

  lic.activations.push({ deviceId, deviceLabel: deviceLabel || 'Unknown device', activatedAt: new Date().toISOString(), lastSeenAt: new Date().toISOString() });
  DB.auditLog = DB.auditLog || [];
  DB.auditLog.unshift({ at: new Date().toISOString(), action: 'device-checkin', licenseKey: parsed.key, deviceId, deviceLabel });
  DB.auditLog = DB.auditLog.slice(0, 500);
  saveDB();
  res.json({ ok: true, found: true, status: 'active', plan: lic.plan, maxInstalls: lic.maxInstalls, expiresAt: lic.expiresAt, claimed: true });
});

const TENANT_PASSWORD_ITERATIONS = 150000;
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
const tenantAuthLimiter = makeRateLimiter({ windowMs: 15 * 60 * 1000, max: 12 });

function normalizeAccountEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function isValidAccountEmail(value) {
  return typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function hashTenantPassword(email, password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.pbkdf2Sync(`${normalizeAccountEmail(email)}:${password}`, salt, TENANT_PASSWORD_ITERATIONS, 32, 'sha256');
  return `pbkdf2$${TENANT_PASSWORD_ITERATIONS}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

function verifyTenantPassword(email, password, encoded) {
  const parts = String(encoded || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 100000 || iterations > 1000000
      || !/^[a-f0-9]{32}$/i.test(parts[2]) || !/^[a-f0-9]{64}$/i.test(parts[3])) return false;
  const expected = Buffer.from(parts[3], 'hex');
  const actual = crypto.pbkdf2Sync(`${normalizeAccountEmail(email)}:${password}`, Buffer.from(parts[2], 'hex'), iterations, 32, 'sha256');
  return expected.length === actual.length && crypto.timingSafeEqual(actual, expected);
}

function maskAccountEmail(email) {
  const [local = '', domain = ''] = String(email || '').split('@');
  return `${local.slice(0, 1)}***@${domain}`;
}

async function sendTenantPasswordResetEmail(email, resetUrl, businessName) {
  const from = process.env.PASSWORD_RESET_FROM_EMAIL || process.env.SMTP_USER || '';
  const fromName = process.env.PASSWORD_RESET_FROM_NAME || BRAND.company;
  if (!from || !isValidAccountEmail(from)) throw new Error('Password reset sender is not configured.');
  const subject = 'Reset your Beat Management System password';
  const greeting = businessName ? `for ${businessName}` : 'for your account';
  const text = `A password reset was requested ${greeting}. Use this one-time link within 60 minutes:\n\n${resetUrl}\n\nIf you did not request this, you can ignore this email.`;
  const html = `<p>A password reset was requested ${esc(greeting)}.</p><p>This one-time link expires in 60 minutes:</p><p><a href="${esc(resetUrl)}">Reset your BMS password</a></p><p>If you did not request this, you can ignore this email.</p>`;
  const sendgridKey = process.env.PASSWORD_RESET_SENDGRID_API_KEY || process.env.SENDGRID_API_KEY || '';

  if (sendgridKey) {
    const response = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${sendgridKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        personalizations: [{ to: [{ email }] }],
        from: { email: from, name: fromName },
        subject,
        content: [{ type: 'text/plain', value: text }, { type: 'text/html', value: html }]
      })
    });
    if (!response.ok) throw new Error(`SendGrid rejected the reset email (${response.status}).`);
    return;
  }

  const { SMTP_HOST, SMTP_USER, SMTP_PASS } = process.env;
  if (SMTP_HOST && SMTP_USER && SMTP_PASS) {
    const nodemailer = require('nodemailer');
    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: String(process.env.SMTP_SECURE || '').toLowerCase() === 'true',
      auth: { user: SMTP_USER, pass: SMTP_PASS }
    });
    await transporter.sendMail({ from: `"${fromName}" <${from}>`, to: email, subject, text, html });
    return;
  }
  throw new Error('Password reset email delivery is not configured.');
}

// Admin: provision / update a license record. The owner app calls
// this right after generating a key locally, so a brand-new client
// machine (whose local storage has never heard of this key) has
// something authoritative to check in against.
app.post('/api/admin/licenses', requireAdmin, (req, res) => {
  const { key, businessName, customerName, customerEmail, plan, maxInstalls, expiresAt } = req.body || {};
  const parsed = parseLicenseKey(key);
  if (!parsed) return res.status(400).json({ ok: false, error: 'Invalid license key format.' });
  const normalizedEmail = normalizeAccountEmail(customerEmail);
  if (normalizedEmail && !isValidAccountEmail(normalizedEmail)) {
    return res.status(400).json({ ok: false, error: 'Customer email is not valid.' });
  }
  const existing = DB.licenses[parsed.key];
  DB.licenses[parsed.key] = {
    key: parsed.key,
    businessName: businessName || existing?.businessName || '',
    customerName: customerName !== undefined ? String(customerName || '').trim().slice(0, 160) : (existing?.customerName || ''),
    customerEmail: customerEmail !== undefined ? normalizedEmail : (existing?.customerEmail || ''),
    plan: plan || existing?.plan || parsed.plan,
    maxInstalls: maxInstalls || existing?.maxInstalls || 1,
    status: existing?.status || 'active',
    expiresAt: expiresAt !== undefined ? expiresAt : (existing?.expiresAt || null),
    activations: existing?.activations || [],
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  DB.auditLog = DB.auditLog || [];
  DB.auditLog.unshift({ at: new Date().toISOString(), action: existing ? 'license-update' : 'license-create', licenseKey: parsed.key });
  DB.auditLog = DB.auditLog.slice(0, 500);
  saveDB();
  res.json({ ok: true, license: DB.licenses[parsed.key] });
});

app.post('/api/admin/licenses/:key/revoke', requireAdmin, (req, res) => {
  const parsed = parseLicenseKey(req.params.key);
  if (!parsed || !DB.licenses[parsed.key]) return res.status(404).json({ ok: false, error: 'License not found on server.' });
  DB.licenses[parsed.key].status = 'revoked';
  DB.licenses[parsed.key].updatedAt = new Date().toISOString();
  DB.auditLog = DB.auditLog || [];
  DB.auditLog.unshift({ at: new Date().toISOString(), action: 'license-revoke', licenseKey: parsed.key });
  DB.auditLog = DB.auditLog.slice(0, 500);
  saveDB();
  res.json({ ok: true, license: DB.licenses[parsed.key] });
});

app.post('/api/admin/licenses/:key/reactivate', requireAdmin, (req, res) => {
  const parsed = parseLicenseKey(req.params.key);
  if (!parsed || !DB.licenses[parsed.key]) return res.status(404).json({ ok: false, error: 'License not found on server.' });
  DB.licenses[parsed.key].status = 'active';
  DB.licenses[parsed.key].updatedAt = new Date().toISOString();
  DB.auditLog = DB.auditLog || [];
  DB.auditLog.unshift({ at: new Date().toISOString(), action: 'license-reactivate', licenseKey: parsed.key });
  DB.auditLog = DB.auditLog.slice(0, 500);
  saveDB();
  res.json({ ok: true, license: DB.licenses[parsed.key] });
});

// Clears every activated device for this key so the client can check
// in fresh on a new computer — the server-side counterpart to the
// owner app's "Transfer License" button.
app.post('/api/admin/licenses/:key/transfer', requireAdmin, (req, res) => {
  const parsed = parseLicenseKey(req.params.key);
  if (!parsed || !DB.licenses[parsed.key]) return res.status(404).json({ ok: false, error: 'License not found on server.' });
  DB.licenses[parsed.key].activations = [];
  DB.licenses[parsed.key].updatedAt = new Date().toISOString();
  DB.auditLog = DB.auditLog || [];
  DB.auditLog.unshift({ at: new Date().toISOString(), action: 'license-transfer', licenseKey: parsed.key });
  DB.auditLog = DB.auditLog.slice(0, 500);
  saveDB();
  res.json({ ok: true, license: DB.licenses[parsed.key] });
});

app.get('/api/admin/licenses', requireAdmin, (req, res) => {
  res.json({ ok: true, licenses: DB.licenses });
});

app.post('/api/tenant/account/register', tenantAuthLimiter, (req, res) => {
  const licenseKey = requireActivatedDevice(req, res);
  if (!licenseKey) return;
  const email = normalizeAccountEmail(req.body?.email);
  const password = String(req.body?.password || '');
  const businessName = String(req.body?.businessName || '').trim().slice(0, 160);
  const adminName = String(req.body?.adminName || '').trim().slice(0, 120);
  if (!isValidAccountEmail(email) || password.length < 6 || password.length > 128 || !businessName || !adminName) {
    return res.status(400).json({ ok: false, error: 'Valid account details are required.' });
  }
  DB.tenantAccounts = DB.tenantAccounts || {};
  if (DB.tenantAccounts[licenseKey]) {
    return res.status(409).json({ ok: false, error: 'A hosted account already exists for this license.' });
  }
  const pendingReset = (DB.passwordResetTokens || []).some(item =>
    item.licenseKey === licenseKey && Date.parse(item.expiresAt) > Date.now()
  );
  if (pendingReset) {
    return res.status(409).json({ ok: false, resetPending: true, error: 'Use the pending password reset link before signing in.' });
  }
  DB.tenantAccounts[licenseKey] = {
    email,
    passwordHash: hashTenantPassword(email, password),
    businessName,
    adminName,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  saveDB();
  res.status(201).json({ ok: true });
});

app.post('/api/tenant/auth', tenantAuthLimiter, (req, res) => {
  const licenseKey = requireActivatedDevice(req, res);
  if (!licenseKey) return;
  const email = normalizeAccountEmail(req.body?.email);
  const password = String(req.body?.password || '');
  if (!email || !password || password.length > 128) {
    return res.status(400).json({ ok: false, error: 'Email and password are required.' });
  }
  const account = DB.tenantAccounts?.[licenseKey];
  if (!account) {
    const pendingReset = (DB.passwordResetTokens || []).some(item =>
      item.licenseKey === licenseKey && Date.parse(item.expiresAt) > Date.now()
    );
    return pendingReset
      ? res.status(409).json({ ok: false, resetPending: true, error: 'Use the pending password reset link before signing in.' })
      : res.status(404).json({ ok: false, unregistered: true });
  }
  if (email !== account.email || !verifyTenantPassword(email, password, account.passwordHash)) {
    return res.status(401).json({ ok: false, accountExists: true, error: 'Email or password is incorrect.' });
  }
  return res.json({
    ok: true,
    account: { email: account.email, businessName: account.businessName, adminName: account.adminName }
  });
});

app.post('/api/admin/licenses/:key/password-reset', tenantAuthLimiter, requireAdmin, async (req, res) => {
  const parsed = parseLicenseKey(req.params.key);
  const license = parsed && DB.licenses[parsed.key];
  if (!license) return res.status(404).json({ ok: false, error: 'License not found on the hosting server.' });
  const email = normalizeAccountEmail(license.customerEmail);
  if (!isValidAccountEmail(email)) {
    return res.status(400).json({ ok: false, error: 'Save a verified customer email on this license, then sync it to the hosting server.' });
  }

  let token;
  let resetUrl;
  let tokenHash;
  try {
    if (!PUBLIC_BASE_URL) {
      return res.status(503).json({ ok: false, error: 'Set the public HTTPS service URL in PUBLIC_BASE_URL before sending reset links.' });
    }
    const base = new URL(PUBLIC_BASE_URL);
    if (base.protocol !== 'https:') {
      return res.status(503).json({ ok: false, error: 'Password reset links require a public HTTPS service URL.' });
    }
    token = crypto.randomBytes(32).toString('base64url');
    resetUrl = new URL('/reset-password', base);
    resetUrl.searchParams.set('token', token);
    tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const now = Date.now();
    DB.passwordResetTokens = (DB.passwordResetTokens || [])
      .filter(item => Date.parse(item.expiresAt) > now);
    DB.passwordResetTokens.push({
      licenseKey: parsed.key,
      tokenHash,
      expiresAt: new Date(now + PASSWORD_RESET_TTL_MS).toISOString(),
      createdAt: new Date(now).toISOString()
    });
    saveDB();
    await sendTenantPasswordResetEmail(email, resetUrl.href, license.businessName || license.customerName || '');
  } catch (error) {
    DB.passwordResetTokens = (DB.passwordResetTokens || []).filter(item => item.tokenHash !== tokenHash);
    saveDB();
    console.error('Password reset email delivery failed:', error.message);
    return res.status(503).json({ ok: false, error: 'Could not send the reset email. Check HTTPS and the password-reset mail settings on the hosting service.' });
  }

  DB.passwordResetTokens = (DB.passwordResetTokens || []).filter(item =>
    item.licenseKey !== parsed.key || item.tokenHash === tokenHash
  );
  DB.auditLog = DB.auditLog || [];
  DB.auditLog.unshift({ at: new Date().toISOString(), action: 'tenant-password-reset-sent', licenseKey: parsed.key });
  DB.auditLog = DB.auditLog.slice(0, 500);
  saveDB();
  return res.json({
    ok: true,
    recipient: maskAccountEmail(email),
    expiresAt: new Date(Date.now() + PASSWORD_RESET_TTL_MS).toISOString()
  });
});

app.get('/reset-password', (req, res) => {
  res.set({
    'Cache-Control': 'no-store, private',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow'
  });
  res.type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Reset BMS Password</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f3f5fb;color:#172033;font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
.box{width:min(440px,calc(100% - 32px));padding:28px;background:#fff;border:1px solid #dce2ed;border-radius:16px;box-shadow:0 16px 48px #18213a16}
h1{margin:0 0 8px;font-size:23px}p{color:#667085;margin:0 0 18px}.field{display:block;margin:14px 0 6px;font-weight:650}
input{width:100%;padding:12px;border:1px solid #cbd3e1;border-radius:8px;font:inherit}button{width:100%;margin-top:18px;padding:12px;border:0;border-radius:8px;background:#1e1eb8;color:#fff;font:700 15px system-ui,-apple-system,Segoe UI,sans-serif;cursor:pointer}
#status{margin-top:14px;min-height:24px;color:#b42318}.ok{color:#027a48!important}.hint{font-size:12px;color:#667085;margin-top:5px}
</style></head><body><main class="box"><h1>Reset your BMS password</h1>
<p>Choose the sign-in email and password you want to use. This link can be used once and expires after 60 minutes.</p>
<form id="resetForm"><label class="field" for="email">Sign-in email</label><input id="email" type="email" autocomplete="email" maxlength="254" required>
<label class="field" for="password">New password</label><input id="password" type="password" autocomplete="new-password" minlength="8" maxlength="128" required>
<div class="hint">Use at least 8 characters.</div><label class="field" for="confirm">Confirm new password</label>
<input id="confirm" type="password" autocomplete="new-password" minlength="8" maxlength="128" required>
<button id="submit" type="submit">Set new password</button><div id="status" role="status" aria-live="polite"></div></form></main>
<script>
const form=document.getElementById('resetForm'),status=document.getElementById('status'),button=document.getElementById('submit');
const token=new URLSearchParams(location.search).get('token')||'';
history.replaceState(null,'','/reset-password');
form.addEventListener('submit',async event=>{event.preventDefault();status.className='';status.textContent='';
const email=document.getElementById('email').value.trim(),password=document.getElementById('password').value,confirm=document.getElementById('confirm').value;
if(!token){status.textContent='This link is missing its reset code. Ask your administrator for a new link.';return}
if(password!==confirm){status.textContent='The passwords do not match.';return}
button.disabled=true;button.textContent='Updating…';
try{const response=await fetch('/api/account/recovery/complete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token,email,password})});
const data=await response.json().catch(()=>({}));if(!response.ok||!data.ok)throw new Error(data.error||'This link is invalid or has expired.');
 status.className='ok';status.textContent='Password updated. You can now sign in to BMS with the email above.';
 document.getElementById('password').value='';document.getElementById('confirm').value='';
 button.disabled=true;button.textContent='Password updated';return;
}catch(error){status.textContent=error.message||'Could not update the password.';button.disabled=false;button.textContent='Set new password'}
});
</script></body></html>`);
});

app.post('/api/account/recovery/complete', tenantAuthLimiter, (req, res) => {
  const token = String(req.body?.token || '');
  const email = normalizeAccountEmail(req.body?.email);
  const password = String(req.body?.password || '');
  if (!/^[A-Za-z0-9_-]{40,}$/.test(token) || !isValidAccountEmail(email) || password.length < 8 || password.length > 128) {
    return res.status(400).json({ ok: false, error: 'Enter a valid email and a password of at least 8 characters.' });
  }
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  const reset = (DB.passwordResetTokens || []).find(item =>
    item.tokenHash === tokenHash && Date.parse(item.expiresAt) > now
  );
  if (!reset) {
    return res.status(400).json({ ok: false, error: 'This reset link is invalid, expired, or already used. Ask your administrator for a new link.' });
  }
  const license = DB.licenses?.[reset.licenseKey];
  if (!license) return res.status(400).json({ ok: false, error: 'The account linked to this reset link is no longer available.' });
  const previous = DB.tenantAccounts?.[reset.licenseKey] || {};
  DB.tenantAccounts = DB.tenantAccounts || {};
  DB.tenantAccounts[reset.licenseKey] = {
    email,
    passwordHash: hashTenantPassword(email, password),
    businessName: previous.businessName || license.businessName || license.customerName || '',
    adminName: previous.adminName || license.customerName || '',
    createdAt: previous.createdAt || new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    lastResetAt: new Date(now).toISOString()
  };
  DB.passwordResetTokens = DB.passwordResetTokens.filter(item => item.licenseKey !== reset.licenseKey);
  DB.auditLog = DB.auditLog || [];
  DB.auditLog.unshift({ at: new Date(now).toISOString(), action: 'tenant-password-reset-completed', licenseKey: reset.licenseKey });
  DB.auditLog = DB.auditLog.slice(0, 500);
  saveDB();
  return res.json({ ok: true });
});

// Return one authoritative record so the desktop app can verify a revoke
// instead of treating a successful HTTP response alone as proof. This is
// intentionally admin-only because it exposes activation/device metadata.
app.get('/api/admin/licenses/:key', requireAdmin, (req, res) => {
  const key = canonicalLicenseKey(req.params.key);
  const license = DB.licenses[key];
  if (!license) return res.status(404).json({ ok: false, error: 'License not found on server.' });
  res.json({ ok: true, license });
});

// Permanently removes a license record from the server, as opposed to
// /revoke which only flips its status. Without this, a key the owner
// deletes locally still lives on in DB.licenses forever — and the next
// background sync (which pulls every server-known key back into local
// storage) resurrects it right after deletion.
app.delete('/api/admin/licenses/:key', requireAdmin, (req, res) => {
  const parsed = parseLicenseKey(req.params.key);
  if (!parsed || !DB.licenses[parsed.key]) return res.status(404).json({ ok: false, error: 'License not found on server.' });
  delete DB.licenses[parsed.key];
  DB.auditLog = DB.auditLog || [];
  DB.auditLog.unshift({ at: new Date().toISOString(), action: 'license-delete', licenseKey: parsed.key });
  DB.auditLog = DB.auditLog.slice(0, 500);
  saveDB();
  res.json({ ok: true });
});

// ---------------------------------------------------------------
// DIGITAL CARD PACKAGE — approval status (read, public per license)
// ---------------------------------------------------------------
app.get('/api/card-package/:licenseKey', (req, res) => {
  const licenseKey = req.params.licenseKey;
  const enabled = isPackageEnabled(licenseKey);
  const pkg = DB.packages[licenseKey] || {};
  res.json({ ok: true, licenseKey, enabled, price: pkg.price || null, notes: pkg.notes || '', approvedAt: pkg.approvedAt || null });
});

// ---------------------------------------------------------------
// ADMIN (Beat Digital Consult owner only — protected by ADMIN_KEY)
// ---------------------------------------------------------------
app.post('/api/admin/card-package', requireAdmin, (req, res) => {
  const { licenseKey, enabled, price, notes, approvedBy } = req.body || {};
  if (!licenseKey) return res.status(400).json({ ok: false, error: 'licenseKey is required' });
  const before = DB.packages[licenseKey] || null;
  DB.packages[licenseKey] = {
    enabled: !!enabled,
    price: price || null,
    notes: notes || '',
    approvedBy: approvedBy || 'Beat Digital Consult',
    approvedAt: new Date().toISOString()
  };
  DB.auditLog = DB.auditLog || [];
  DB.auditLog.unshift({
    at: new Date().toISOString(),
    action: enabled ? 'approve' : 'revoke',
    licenseKey,
    before,
    after: DB.packages[licenseKey]
  });
  DB.auditLog = DB.auditLog.slice(0, 500); // keep this bounded
  saveDB();
  res.json({ ok: true, package: DB.packages[licenseKey] });
});

// Read-only audit trail of package approvals/revocations (owner only)
app.get('/api/admin/audit-log', requireAdmin, (req, res) => {
  res.json({ ok: true, auditLog: DB.auditLog || [] });
});

app.get('/api/admin/card-packages', requireAdmin, (req, res) => {
  const cardCounts = {};
  Object.values(DB.cards).forEach(c => { cardCounts[c.licenseKey] = (cardCounts[c.licenseKey] || 0) + 1; });
  res.json({ ok: true, packages: DB.packages, cardCounts });
});

// Minimal read-only check used by the BMS diagnostics before it attempts
// to publish a temporary test card. It confirms the saved key without
// returning license, package, or card data.
app.get('/api/admin/auth-check', requireAdmin, (_req, res) => {
  res.json({ ok: true });
});

app.get('/api/admin/overview', requireAdmin, (req, res) => {
  const cards = Object.values(DB.cards);
  res.json({
    ok: true,
    totalCards: cards.length,
    totalViews: cards.reduce((s, c) => s + (c.stats?.views || 0), 0),
    totalSaves: cards.reduce((s, c) => s + (c.stats?.saves || 0), 0),
    totalShares: cards.reduce((s, c) => s + (c.stats?.shares || 0), 0),
    packages: DB.packages
  });
});

// =====================================================================
// AI BUSINESS PROPOSAL GENERATOR
// Proxies to Anthropic's Messages API using a key that lives ONLY on
// this server (ANTHROPIC_API_KEY env var) — never exposed to the
// browser. This is why proposal generation goes through this backend
// instead of calling Anthropic directly from BMS: a secret key must
// never sit in client-side JS, and Anthropic's API isn't reachable
// from a browser origin anyway (no CORS for direct browser calls).
// =====================================================================
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const aiLimiter = makeRateLimiter({ windowMs: 60 * 1000, max: 8 }); // generation is relatively expensive — keep it tight
app.use('/api/ai', aiLimiter);

app.post('/api/ai/proposal', async (req, res) => {
  if (!requireActivatedDevice(req, res)) return;
  if (!ANTHROPIC_API_KEY) {
    return res.status(503).json({ ok: false, error: 'AI proposal generation is not configured on this server yet. The site owner needs to set the ANTHROPIC_API_KEY environment variable — see README-DEPLOY.md.' });
  }
  const {
    companyName = '', clientName = '', projectTitle = '', industry = '',
    scope = '', deliverables = '', budget = '', currency = 'GHS',
    timeline = '', tone = 'professional', extraNotes = ''
  } = req.body || {};

  if (!clientName || !projectTitle || !scope) {
    return res.status(400).json({ ok: false, error: 'clientName, projectTitle and scope are required.' });
  }

  const prompt = `You are a senior business consultant writing a polished, persuasive, client-ready business proposal for a services company. Write in a ${tone} tone.

COMPANY SENDING THE PROPOSAL: ${companyName || 'Our company'}
CLIENT / PROSPECT: ${clientName}
INDUSTRY / CONTEXT: ${industry || 'not specified'}
PROJECT TITLE: ${projectTitle}
SCOPE OF WORK (as described by the sender): ${scope}
KEY DELIVERABLES (if provided): ${deliverables || 'infer sensible deliverables from the scope'}
BUDGET: ${budget ? `${currency} ${budget}` : 'not specified — do not invent a figure, describe pricing as "detailed in the attached quotation" instead'}
TIMELINE: ${timeline || 'not specified — propose a reasonable phased timeline'}
ADDITIONAL NOTES: ${extraNotes || 'none'}

Structure the proposal with these sections, using clear markdown headings (##):
1. Executive Summary
2. Understanding Your Needs (show you understand the client's problem/goal)
3. Proposed Solution / Scope of Work
4. Deliverables
5. Timeline (a simple phased breakdown)
6. Investment (reference the budget only if one was given; otherwise say pricing is detailed separately)
7. Why [Company Name] (2-3 concise, credible reasons — no invented statistics, awards, or client names)
8. Next Steps (a clear call to action)

Rules: Do not invent client testimonials, past client names, statistics, or certifications. Keep it concise, confident and specific to what was provided — expand professionally on the given scope rather than padding with generic filler. Output ONLY the proposal content in markdown, no preamble or meta-commentary.`;

  try {
    const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 2200,
        messages: [{ role: 'user', content: prompt }]
      })
    });
    if (!aiRes.ok) {
      const errText = await aiRes.text().catch(() => '');
      console.error('Anthropic API error:', aiRes.status, errText);
      return res.status(502).json({ ok: false, error: 'The AI service returned an error. Please try again shortly.' });
    }
    const data = await aiRes.json();
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
    if (!text) return res.status(502).json({ ok: false, error: 'The AI service returned an empty response.' });
    res.json({ ok: true, proposal: text });
  } catch (e) {
    console.error('AI proposal generation failed:', e.message);
    res.status(500).json({ ok: false, error: 'Could not reach the AI service. Check the server has outbound internet access.' });
  }
});

// =====================================================================
// EMAIL SENDING (SMTP or SendGrid)
// The tenant's own credentials are sent WITH each request (the same
// trust model BMS already uses for the admin key) and are never
// stored on this server — they live only in the tenant's own BMS
// Settings (browser localStorage) and pass through per-request.
// =====================================================================
const emailLimiter = makeRateLimiter({ windowMs: 60 * 1000, max: 20 });
app.use('/api/email', emailLimiter);

app.post('/api/email/send', async (req, res) => {
  if (!requireActivatedDevice(req, res)) return;
  const { provider, smtp, sendgridApiKey, from, fromName, to, subject, text, html } = req.body || {};
  if (!to || !subject || !(text || html)) {
    return res.status(400).json({ ok: false, error: 'to, subject and text/html are required.' });
  }
  try {
    if (provider === 'sendgrid') {
      if (!sendgridApiKey) return res.status(400).json({ ok: false, error: 'SendGrid API key missing. Add it in Settings → Notifications.' });
      const sgRes = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${sendgridApiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: to }] }],
          from: { email: from, name: fromName || undefined },
          subject,
          content: [{ type: html ? 'text/html' : 'text/plain', value: html || text }]
        })
      });
      if (!sgRes.ok) {
        const errText = await sgRes.text().catch(() => '');
        console.error('SendGrid error:', sgRes.status, errText);
        return res.status(502).json({ ok: false, error: 'SendGrid rejected the email — check the API key and verified sender address.' });
      }
      return res.json({ ok: true });
    }

    if (provider === 'smtp') {
      if (!smtp || !smtp.host || !smtp.user || !smtp.pass) {
        return res.status(400).json({ ok: false, error: 'SMTP host/user/pass missing. Add them in Settings → Notifications.' });
      }
      const nodemailer = require('nodemailer');
      const transporter = nodemailer.createTransport({
        host: smtp.host,
        port: smtp.port || 587,
        secure: !!smtp.secure,
        auth: { user: smtp.user, pass: smtp.pass }
      });
      await transporter.sendMail({
        from: fromName ? `"${fromName}" <${from || smtp.user}>` : (from || smtp.user),
        to, subject, text, html
      });
      return res.json({ ok: true });
    }

    return res.status(400).json({ ok: false, error: 'Unknown email provider — expected "smtp" or "sendgrid".' });
  } catch (e) {
    console.error('Email send failed:', e.message);
    res.status(500).json({ ok: false, error: 'Could not send the email: ' + e.message });
  }
});

// =====================================================================
// PAYMENT GATEWAYS — Paystack, Hubtel, ExpressPay (Ghana)
// As with email, each tenant's own secret/API keys travel WITH the
// request from their own BMS Settings and are never stored here.
// These call the providers' real, documented REST APIs — a live
// merchant account + keys from the provider are required to use them.
// =====================================================================
const payLimiter = makeRateLimiter({ windowMs: 60 * 1000, max: 30 });
app.use('/api/payments', payLimiter);

// ── Paystack ──
app.post('/api/payments/paystack/initialize', async (req, res) => {
  if (!requireActivatedDevice(req, res)) return;
  const { secretKey, email, amount, currency = 'GHS', reference, callbackUrl } = req.body || {};
  if (!secretKey || !email || !amount || !reference) return res.status(400).json({ ok: false, error: 'secretKey, email, amount and reference are required.' });
  try {
    const r = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, amount: Math.round(amount * 100), currency, reference, callback_url: callbackUrl })
    });
    const data = await r.json();
    if (!data.status) return res.status(502).json({ ok: false, error: data.message || 'Paystack rejected the request.' });
    res.json({ ok: true, authorizationUrl: data.data.authorization_url, reference: data.data.reference });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.get('/api/payments/paystack/verify/:reference', async (req, res) => {
  if (!requireActivatedDevice(req, res)) return;
  const secretKey = req.get('x-secret-key');
  if (!secretKey) return res.status(400).json({ ok: false, error: 'x-secret-key header required.' });
  try {
    const r = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(req.params.reference)}`, {
      headers: { Authorization: `Bearer ${secretKey}` }
    });
    const data = await r.json();
    if (!data.status) return res.status(502).json({ ok: false, error: data.message || 'Could not verify transaction.' });
    res.json({ ok: true, status: data.data.status, amount: data.data.amount / 100, currency: data.data.currency, paidAt: data.data.paid_at });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Hubtel Online Checkout ──
app.post('/api/payments/hubtel/initiate', async (req, res) => {
  if (!requireActivatedDevice(req, res)) return;
  const { clientId, clientSecret, merchantAccountNumber, amount, description, clientReference, returnUrl, cancellationUrl } = req.body || {};
  if (!clientId || !clientSecret || !merchantAccountNumber || !amount || !clientReference) {
    return res.status(400).json({ ok: false, error: 'clientId, clientSecret, merchantAccountNumber, amount and clientReference are required.' });
  }
  if (!HUBTEL_CALLBACK_TOKEN || !/^https:\/\//i.test(PUBLIC_BASE_URL)) {
    return res.status(503).json({ ok: false, error: 'Hubtel callbacks are not configured securely on this service.' });
  }
  try {
    const secureCallback = new URL('/api/payments/hubtel/callback', PUBLIC_BASE_URL);
    secureCallback.searchParams.set('token', HUBTEL_CALLBACK_TOKEN);
    const auth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const r = await fetch('https://payproxyapi.hubtel.com/items/initiate', {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        totalAmount: amount,
        description: description || 'Invoice payment',
        callbackUrl: secureCallback.toString(), returnUrl, cancellationUrl,
        merchantAccountNumber, clientReference
      })
    });
    const data = await r.json();
    if (!data.data || !data.data.checkoutUrl) return res.status(502).json({ ok: false, error: data.message || 'Hubtel rejected the request.' });
    res.json({ ok: true, checkoutUrl: data.data.checkoutUrl, checkoutId: data.data.checkoutId });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
// Hubtel posts a server-to-server callback here once the customer completes
// (or abandons) payment. Require a deployment-specific bearer token and keep
// only status fields; unauthenticated request bodies are never treated as
// evidence that a payment succeeded.
app.post('/api/payments/hubtel/callback', (req, res) => {
  if (!HUBTEL_CALLBACK_TOKEN) return res.status(503).json({ ok: false, error: 'Callback verification is not configured.' });
  const supplied = Buffer.from(String(req.query.token || ''), 'utf8');
  const expected = Buffer.from(HUBTEL_CALLBACK_TOKEN, 'utf8');
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    return res.status(401).json({ ok: false, error: 'Invalid callback token.' });
  }
  const body = req.body || {};
  const ref = body.ClientReference || body.clientReference || body.Data?.ClientReference;
  if (ref) {
    DB.hubtelStatus = DB.hubtelStatus || {};
    DB.hubtelStatus[ref] = {
      reference: String(ref).slice(0, 160),
      responseCode: String(body.ResponseCode || body.responseCode || body.Data?.ResponseCode || '').slice(0, 40),
      status: String(body.Status || body.status || body.Data?.Status || '').slice(0, 80),
      receivedAt: new Date().toISOString()
    };
    saveDB();
  }
  res.sendStatus(200);
});
app.get('/api/payments/hubtel/status/:reference', requireAdmin, (req, res) => {
  const rec = (DB.hubtelStatus || {})[req.params.reference];
  res.json({ ok: true, found: !!rec, status: rec || null });
});

// ── ExpressPay Ghana (Dynamic Invoice API) ──
app.post('/api/payments/expresspay/initiate', async (req, res) => {
  if (!requireActivatedDevice(req, res)) return;
  const { merchantId, apiKey, amount, accountNumber, merchantReference, description, redirectUrl, postUrl, sandbox } = req.body || {};
  if (!merchantId || !apiKey || !amount || !merchantReference) {
    return res.status(400).json({ ok: false, error: 'merchantId, apiKey, amount and merchantReference are required.' });
  }
  try {
    const base = sandbox ? 'https://sandbox.expresspaygh.com' : 'https://expresspaygh.com';
    const params = new URLSearchParams({
      'merchant-id': merchantId, 'api-key': apiKey, amount: String(amount),
      accountnumber: accountNumber || '', 'merchant-reference': merchantReference,
      description: description || 'Invoice payment',
      'redirect-url': redirectUrl || '', 'post-url': postUrl || ''
    });
    const r = await fetch(`${base}/expresspay/api/dynamic-invoice.php`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: params
    });
    const data = await r.json();
    if (data.status !== 1) return res.status(502).json({ ok: false, error: data.message || 'ExpressPay rejected the request.' });
    res.json({ ok: true, checkoutUrl: data.url });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// =====================================================================
// GENERAL BUSINESS AUDIT LOG
// Best-effort trail of significant actions taken inside the main BMS
// app (client created, invoice paid, payroll run, settings changed…).
// The app posts events here opportunistically when online; nothing
// blocks on it, and the full authoritative log always also lives in
// the tenant's own browser (Settings → Security → Audit Log) since
// this app is designed to keep working fully offline.
// =====================================================================
app.post('/api/audit', (req, res) => {
  const licenseKey = requireActivatedDevice(req, res);
  if (!licenseKey) return;
  const { actor, action } = req.body || {};
  if (!action || String(action).length > 120) return res.status(400).json({ ok: false, error: 'A valid action is required.' });
  DB.businessAuditLog = DB.businessAuditLog || [];
  DB.businessAuditLog.unshift({
    at: new Date().toISOString(), licenseKey,
    actor: String(actor || 'unknown').slice(0, 100), action: String(action)
  });
  DB.businessAuditLog = DB.businessAuditLog.slice(0, 5000);
  saveDB();
  res.json({ ok: true });
});
app.get('/api/admin/business-audit-log', requireAdmin, (req, res) => {
  const { licenseKey } = req.query;
  let log = DB.businessAuditLog || [];
  if (licenseKey) log = log.filter(l => l.licenseKey === licenseKey);
  res.json({ ok: true, auditLog: log.slice(0, 500) });
});

// =====================================================================
// CUSTOMER SELF-SERVICE PORTAL — a tenant publishes a read-only snapshot
// of one invoice (never the whole dataset) for their client to view and
// pay online. Same trust model as Digital Business Cards: license key
// owns what it publishes, nothing else is ever exposed.
// =====================================================================
app.post('/api/portal/publish', (req, res) => {
  const licenseKey = requireActivatedDevice(req, res);
  if (!licenseKey) return;
  const snapshot = req.body || {};
  if (!snapshot.invoiceId || !snapshot.total) return res.status(400).json({ ok: false, error: 'invoiceId and total are required.' });
  const id = snapshot.publicId && DB.portals[snapshot.publicId]?.licenseKey === licenseKey ? snapshot.publicId : newId();
  DB.portals[id] = { ...snapshot, licenseKey, publishedAt: new Date().toISOString() };
  saveDB();
  const base = `${req.protocol}://${req.get('host')}`;
  res.json({ ok: true, id, url: `${base}/portal/${id}` });
});
app.get('/portal/:id', (req, res) => {
  const p = DB.portals[req.params.id];
  if (!p) return res.status(404).send(notFoundPage());
  const asAmount = value => {
    const amount = Number(value);
    return Number.isFinite(amount) && amount >= 0 ? amount : 0;
  };
  const invoiceId = esc(p.invoiceId);
  const businessName = esc(p.businessName || 'Invoice');
  const clientName = esc(p.clientName || '');
  const currencySymbol = esc(p.currencySymbol || '₵');
  const total = asAmount(p.total);
  const balance = asAmount(p.balance);
  const paidBadge = p.status === 'paid' ? '<span style="background:#16a34a;color:#fff;padding:4px 12px;border-radius:20px;font-size:13px">✅ Paid</span>'
    : `<span style="background:#f59e0b;color:#fff;padding:4px 12px;border-radius:20px;font-size:13px">⏳ ${esc(p.status || 'Awaiting Payment')}</span>`;
  const itemsHtml = (Array.isArray(p.items) ? p.items : []).map(it => {
    const description = esc(it?.desc || it?.description || '');
    const amount = asAmount(it?.total ?? it?.amount);
    return `<tr><td style="padding:8px 0;border-bottom:1px solid #eee">${description}</td><td style="padding:8px 0;border-bottom:1px solid #eee;text-align:right">${currencySymbol}${amount.toLocaleString()}</td></tr>`;
  }).join('');
  const payButtons = (balance > 0 && p.paystackPublicKey) ? `
    <button onclick="payWithPaystack()" style="background:#0ea5e9;color:#fff;border:none;padding:12px 24px;border-radius:8px;font-size:15px;cursor:pointer;margin-top:16px">💳 Pay Now — ${currencySymbol}${balance.toLocaleString()}</button>
    <script src="https://js.paystack.co/v1/inline.js"></script>
    <script>
      function payWithPaystack(){
        const handler = PaystackPop.setup({
          key: ${scriptJson(p.paystackPublicKey)}, email: ${scriptJson(p.clientEmail || 'customer@example.com')},
          amount: ${Math.round(balance * 100)}, currency: ${scriptJson(p.currency || 'GHS')},
          ref: 'PORTAL-' + ${scriptJson(p.invoiceId)} + '-' + Date.now(),
          callback: function(){ alert('Payment submitted. Please wait for the merchant to confirm it.'); },
          onClose: function(){}
        });
        handler.openIframe();
      }
    </script>` : '';
  res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Invoice ${invoiceId} — ${businessName}</title>
    <style>body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#f8fafc;margin:0;padding:24px}
    .card{max-width:560px;margin:0 auto;background:#fff;border-radius:14px;padding:28px;box-shadow:0 4px 20px rgba(0,0,0,.06)}
    h1{font-size:20px;margin:0 0 4px}.muted{color:#64748b;font-size:13px}table{width:100%;border-collapse:collapse;margin-top:16px}</style></head>
    <body><div class="card">
      <h1>${businessName}</h1><div class="muted">Invoice ${invoiceId} · ${clientName}</div>
      <div style="margin-top:12px">${paidBadge}</div>
      <table>${itemsHtml}<tr><td style="padding-top:12px;font-weight:700">Total</td><td style="padding-top:12px;font-weight:700;text-align:right">${currencySymbol}${total.toLocaleString()}</td></tr></table>
      ${payButtons}
      <div class="muted" style="margin-top:20px">Powered by BMS — Beat Digital Consult</div>
    </div></body></html>`);
});

// =====================================================================
// NPS / SATISFACTION SURVEYS — publish a question, collect anonymous
// (or client-named) responses on a public page, tenant pulls them back
// into their own local BMS via the sync endpoint below.
// =====================================================================
app.post('/api/survey/publish', (req, res) => {
  const licenseKey = requireActivatedDevice(req, res);
  if (!licenseKey) return;
  const { id, title, question } = req.body || {};
  if (!id || !question) return res.status(400).json({ ok: false, error: 'id and question are required.' });
  const existing = DB.surveys[id];
  if (existing && existing.licenseKey !== licenseKey) {
    return res.status(403).json({ ok: false, error: 'This survey belongs to another license.' });
  }
  DB.surveys[id] = { id, title, question, licenseKey, publishedAt: new Date().toISOString() };
  saveDB();
  const base = `${req.protocol}://${req.get('host')}`;
  res.json({ ok: true, url: `${base}/survey/${id}` });
});
app.get('/survey/:id', (req, res) => {
  const s = DB.surveys[req.params.id];
  if (!s) return res.status(404).send(notFoundPage());
  const clientName = (req.query.client || '').toString().slice(0, 100);
  const surveyIdJson = scriptJson(req.params.id);
  const clientNameJson = scriptJson(clientName);
  res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${esc(s.title || 'Quick Survey')}</title>
    <style>body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#f8fafc;margin:0;padding:24px}
    .card{max-width:520px;margin:0 auto;background:#fff;border-radius:14px;padding:28px;box-shadow:0 4px 20px rgba(0,0,0,.06)}
    .scale{display:flex;gap:6px;flex-wrap:wrap;margin:16px 0}.scale button{width:38px;height:38px;border-radius:8px;border:1px solid #e2e8f0;background:#fff;cursor:pointer;font-weight:600}
    .scale button.sel{background:#0ea5e9;color:#fff;border-color:#0ea5e9}
    textarea{width:100%;border:1px solid #e2e8f0;border-radius:8px;padding:10px;font-family:inherit;margin-top:10px}
    button.submit{background:#16a34a;color:#fff;border:none;padding:12px 24px;border-radius:8px;font-size:15px;cursor:pointer;margin-top:14px}</style></head>
    <body><div class="card">
      <h2>${esc(s.title || 'Quick Survey')}</h2><p>${esc(s.question)}</p>
      <div class="scale" id="scale">${Array.from({length:11},(_,i)=>`<button onclick="pick(${i})" data-v="${i}">${i}</button>`).join('')}</div>
      <textarea id="comment" placeholder="Anything you'd like to add? (optional)" rows="3"></textarea>
      <div><button class="submit" onclick="submitResponse()">Submit</button></div>
      <div id="thanks" style="display:none;margin-top:14px;color:#16a34a;font-weight:600">Thank you for your feedback! 🙏</div>
    </div>
    <script>
      let rating = null;
      function pick(v){ rating=v; document.querySelectorAll('#scale button').forEach(b=>b.classList.toggle('sel', +b.dataset.v===v)); }
      function submitResponse(){
        if (rating===null) return alert('Please select a rating from 0-10');
        fetch('/api/survey/' + encodeURIComponent(${surveyIdJson}) + '/respond', { method:'POST', headers:{'Content-Type':'application/json'},
          body: JSON.stringify({ clientName: ${clientNameJson}, rating, comment: document.getElementById('comment').value })
        }).then(r=>{ if(!r.ok) throw new Error('Unable to submit response'); return r.json(); }).then(()=>{ document.querySelector('.card').innerHTML=''; document.getElementById('thanks').style.display='block'; document.querySelector('.card').appendChild(document.getElementById('thanks')); }).catch(()=>alert('Could not submit your response. Please try again.'));
      }
    </script>
    </body></html>`);
});
app.post('/api/survey/:id/respond', (req, res) => {
  const s = DB.surveys[req.params.id];
  if (!s) return res.status(404).json({ ok: false });
  const { clientName, rating, comment } = req.body || {};
  const parsedRating = Number(rating);
  if (!Number.isInteger(parsedRating) || parsedRating < 0 || parsedRating > 10) {
    return res.status(400).json({ ok: false, error: 'Rating must be an integer from 0 to 10.' });
  }
  DB.surveyResponses[req.params.id] = DB.surveyResponses[req.params.id] || [];
  DB.surveyResponses[req.params.id].push({
    id: newId(), clientName: String(clientName || '').slice(0, 100),
    rating: parsedRating, comment: String(comment || '').slice(0, 1000),
    at: new Date().toISOString()
  });
  saveDB();
  res.json({ ok: true });
});
// Tenant's own BMS polls this (with its license key) to pull responses
// back into local storage — never the other way around, so the tenant
// always keeps their own copy of the data.
app.get('/api/survey/:id/responses', (req, res) => {
  const licenseKey = requireActivatedDevice(req, res);
  if (!licenseKey) return;
  const s = DB.surveys[req.params.id];
  if (!s || s.licenseKey !== licenseKey) return res.status(403).json({ ok: false, error: 'Not your survey.' });
  res.json({ ok: true, responses: DB.surveyResponses[req.params.id] || [] });
});

// =====================================================================
// SYSTEM RELEASE NOTIFICATIONS
// Beat Digital Consult activates a release once. Every tenant install
// polls this small public endpoint and records the version locally.
// =====================================================================
app.post('/api/admin/updates', requireAdmin, (req, res) => {
  const version = String(req.body?.version || '').trim();
  const message = String(req.body?.message || '').trim();
  if (!version || !message || version.length > 30 || message.length > 500) {
    return res.status(400).json({ ok: false, error: 'A version and release message are required.' });
  }
  DB.updates = DB.updates || [];
  const update = { version, message, activatedAt: new Date().toISOString(), activatedBy: BRAND.company };
  DB.updates = [update, ...DB.updates.filter((item) => item.version !== version)].slice(0, 50);
  saveDB();
  res.json({ ok: true, update });
});
app.get('/api/updates/latest', (req, res) => {
  const licenseKey = String(req.query.licenseKey || '').trim();
  if (!licenseKey || !DB.licenses[licenseKey] || licenseStatusOf(DB.licenses[licenseKey]) !== 'active') {
    return res.status(403).json({ ok: false, error: 'An active license is required.' });
  }
  res.json({ ok: true, update: (DB.updates || [])[0] || null });
});

// =====================================================================
// SMS SENDING — mNotify (Ghana) or Hubtel SMS, same "bring your own
// credentials" model as email: nothing is stored server-side, keys
// travel with each request from the tenant's own Settings.
// =====================================================================
app.post('/api/sms/send', async (req, res) => {
  if (!requireActivatedDevice(req, res)) return;
  const { provider, apiKey, senderId, clientId, clientSecret, to, message } = req.body || {};
  if (!provider || provider === 'none') return res.status(400).json({ ok: false, error: 'No SMS provider configured.' });
  if (!to || !message) return res.status(400).json({ ok: false, error: 'to and message are required.' });
  try {
    if (provider === 'mnotify') {
      const url = `https://api.mnotify.com/api/sms/quick?key=${encodeURIComponent(apiKey)}`;
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipient: [to], sender: senderId || 'BMS', message, is_schedule: false }) });
      const data = await r.json().catch(()=>({}));
      if (!r.ok) return res.status(502).json({ ok: false, error: data.message || 'mNotify send failed.' });
      return res.json({ ok: true, provider: 'mnotify', response: data });
    }
    if (provider === 'hubtel') {
      const url = `https://smsc.hubtel.com/v1/messages/send?clientid=${encodeURIComponent(clientId)}&clientsecret=${encodeURIComponent(clientSecret)}&from=${encodeURIComponent(senderId||'BMS')}&to=${encodeURIComponent(to)}&content=${encodeURIComponent(message)}`;
      const r = await fetch(url);
      const data = await r.json().catch(()=>({}));
      if (!r.ok) return res.status(502).json({ ok: false, error: 'Hubtel SMS send failed.' });
      return res.json({ ok: true, provider: 'hubtel', response: data });
    }
    return res.status(400).json({ ok: false, error: 'Unknown SMS provider.' });
  } catch (e) {
    return res.status(502).json({ ok: false, error: e.message });
  }
});

// =====================================================================
// PUBLIC REST API — read-only, per-license-key access to a tenant's
// OWN business-data snapshot, for Zapier/Make/custom integrations.
// Requires the tenant to have opted in from Settings → Public API
// (which is what pushes a snapshot here in the first place — nothing
// is exposed unless the tenant explicitly publishes it).
// =====================================================================
app.post('/api/public/sync', (req, res) => {
  const licenseKey = req.get('x-license-key') || 'UNKNOWN';
  const apiKey = req.get('x-api-key');
  const snapshot = req.body || {};
  DB.publicApiData = DB.publicApiData || {};
  const existing = DB.publicApiData[licenseKey];
  // First sync establishes the API key for this license; subsequent
  // syncs must present the same key, so nobody else can push data
  // under someone else's license.
  if (existing && existing.apiKey && existing.apiKey !== apiKey) {
    return res.status(403).json({ ok: false, error: 'Invalid API key for this license.' });
  }
  DB.publicApiData[licenseKey] = { apiKey: apiKey || existing?.apiKey, data: snapshot, syncedAt: new Date().toISOString() };
  saveDB();
  res.json({ ok: true, syncedAt: DB.publicApiData[licenseKey].syncedAt });
});
app.get('/api/public/v1/:resource', (req, res) => {
  const apiKey = req.get('x-api-key');
  if (!apiKey) return res.status(401).json({ ok: false, error: 'x-api-key header required.' });
  DB.publicApiData = DB.publicApiData || {};
  const entry = Object.values(DB.publicApiData).find(e => e.apiKey === apiKey);
  if (!entry) return res.status(401).json({ ok: false, error: 'Invalid API key.' });
  const resource = req.params.resource;
  const data = entry.data?.[resource];
  if (data === undefined) return res.status(404).json({ ok: false, error: `Unknown or unpublished resource: ${resource}. Available: ${Object.keys(entry.data||{}).join(', ')}` });
  res.json({ ok: true, resource, syncedAt: entry.syncedAt, data });
});

// =====================================================================
// REAL-TIME COLLABORATION — presence, live "who's viewing what",
// soft record-locking, team chat, and per-record comments.
// Everything here is scoped to a Socket.IO "room" per license key, so
// staff only ever see presence/chat/comments from their OWN business
// — never across tenants. Chat and comments are also persisted to DB
// (same store as everything else) and exposed via plain REST GET
// endpoints below, so a client that's offline or hasn't loaded
// Socket.IO yet still gets the latest data on reconnect — consistent
// with the rest of BMS being offline-first.
// =====================================================================
const presenceByRoom = {}; // { [licenseKey]: { [socketId]: {name, email, page, since} } }

function attachCollaboration(httpServer) {
  const io = new SocketIOServer(httpServer, { cors: { origin: '*' } });

  io.on('connection', (socket) => {
    let room = null, identity = null;

    socket.on('collab:join', (payload) => {
      const rawLicenseKey = (payload && payload.licenseKey) || null;
      const deviceId = (payload && payload.deviceId) || null;
      const licenseKey = canonicalLicenseKey(rawLicenseKey);
      if (!licenseKey || !deviceId) {
        socket.emit('collab:joinError', { error: 'Missing license key or device ID.' });
        return;
      }
      // AUTHENTICATION: a bare license key is not a secret — it can
      // appear in onboarding emails, screenshots, etc. — so it alone
      // must never be enough to join a tenant's live chat/comments/
      // presence. Require the license to be genuinely active AND the
      // connecting device to already be a checked-in activation on
      // that license (the same activations list /api/license/:key/
      // checkin maintains), so joining a room proves "this is a
      // device the license owner actually activated," not just
      // "this client typed a key it found somewhere."
      const lic = DB.licenses[licenseKey];
      const status = licenseStatusOf(lic);
      const adminKey = payload.adminKey || socket.handshake.auth?.adminKey || '';
      const isOwnerSession = licenseKey === OWNER_LICENSE_KEY && adminKey === ADMIN_KEY;
      if (!isOwnerSession && !parseLicenseKey(licenseKey)) {
        socket.emit('collab:joinError', { code: 'invalid-license', error: 'Invalid license key — cannot join team chat.' });
        return;
      }
      if (!isOwnerSession && status !== 'active') {
        socket.emit('collab:joinError', {
          code: status === 'not-found' ? 'license-not-found' : status,
          status,
          error: status === 'not-found'
            ? 'License was not found on the hosting server — ask the account admin to sync the license, then retry.'
            : `License is ${status} — cannot join team chat.`
        });
        return;
      }
      const knownDevice = (lic?.activations || []).some(a => a.deviceId === deviceId);
      if (!isOwnerSession && !knownDevice) {
        socket.emit('collab:joinError', { error: 'This device is not an activated seat on this license — cannot join team chat.' });
        return;
      }
      room = licenseKey;
      identity = { name: (payload.name || 'Staff').slice(0, 60), email: (payload.email || '').slice(0, 100), page: payload.page || null, since: Date.now() };
      socket.join(room);
      presenceByRoom[room] = presenceByRoom[room] || {};
      presenceByRoom[room][socket.id] = identity;
      socket.emit('collab:presence', Object.values(presenceByRoom[room]));
      socket.to(room).emit('collab:presence', Object.values(presenceByRoom[room]));
    });

    socket.on('collab:page', (payload) => {
      if (!room || !presenceByRoom[room]?.[socket.id]) return;
      presenceByRoom[room][socket.id].page = payload?.page || null;
      presenceByRoom[room][socket.id].recordId = payload?.recordId || null;
      io.to(room).emit('collab:presence', Object.values(presenceByRoom[room]));
    });

    // Soft edit-lock: just tells other viewers "someone's already
    // editing this" — never blocks the action. Matches the offline-
    // first design: a hard lock would break single-device offline use.
    socket.on('collab:editing', (payload) => {
      if (!room) return;
      socket.to(room).emit('collab:editing', { ...payload, by: identity?.name || 'Someone', socketId: socket.id });
    });
    socket.on('collab:doneEditing', (payload) => {
      if (!room) return;
      socket.to(room).emit('collab:doneEditing', { ...payload, socketId: socket.id });
    });

    socket.on('collab:chatSend', (payload) => {
      if (!room || !payload?.text) return;
      DB.teamChat[room] = DB.teamChat[room] || [];
      // The browser keeps an outbox while offline and may resend after a
      // reconnect. A clientId makes that retry idempotent instead of
      // creating duplicate messages.
      const clientId = String(payload.clientId || '').slice(0, 120);
      if (clientId) {
        const existing = DB.teamChat[room].find(m => m.clientId === clientId);
        if (existing) {
          socket.emit('collab:chatMessage', existing);
          return;
        }
      }
      const msg = { id: newId(), clientId: clientId || undefined, room, author: identity?.name || 'Staff', authorEmail: identity?.email || '', text: String(payload.text).slice(0, 2000), at: new Date().toISOString() };
      DB.teamChat[room].push(msg);
      saveDB();
      io.to(room).emit('collab:chatMessage', msg);
    });

    socket.on('collab:commentAdd', (payload) => {
      if (!room || !payload?.recordType || !payload?.recordId || !payload?.text) return;
      const key = `${payload.recordType}:${payload.recordId}`;
      const comment = { id: newId(), author: identity?.name || 'Staff', authorEmail: identity?.email || '', text: String(payload.text).slice(0, 2000), at: new Date().toISOString() };
      DB.recordComments[room] = DB.recordComments[room] || {};
      DB.recordComments[room][key] = DB.recordComments[room][key] || [];
      DB.recordComments[room][key].push(comment);
      saveDB();
      io.to(room).emit('collab:commentAdded', { recordType: payload.recordType, recordId: payload.recordId, comment });
    });

    socket.on('disconnect', () => {
      if (room && presenceByRoom[room]) {
        delete presenceByRoom[room][socket.id];
        io.to(room).emit('collab:presence', Object.values(presenceByRoom[room]));
        socket.to(room).emit('collab:editing', { cleared: true, socketId: socket.id });
      }
    });
  });

  return io;
}

// REST fallbacks (offline/reconnect catch-up — no socket required).
// Same authentication requirement as the socket join: the license
// must be active AND the requesting device must already be a known
// activation on it. Sent as headers (x-license-key / x-device-id)
// since these are simple GETs, not the POST-with-body pattern used
// elsewhere.
function requireActivatedDevice(req, res) {
  const licenseKey = canonicalLicenseKey(req.params.licenseKey || req.get('x-license-key'));
  const deviceId = req.get('x-device-id');
  if (licenseKey === OWNER_LICENSE_KEY) {
    if (req.get('x-admin-key') === ADMIN_KEY) return licenseKey;
    res.status(401).json({ ok: false, error: 'Hosted Admin Key is missing or does not match this server.' });
    return null;
  }
  if (!licenseKey || !deviceId) { res.status(401).json({ ok: false, error: 'Missing license key or device ID.' }); return null; }
  const lic = DB.licenses[licenseKey];
  const status = licenseStatusOf(lic);
  if (status !== 'active') { res.status(403).json({ ok: false, error: 'License is not active.' }); return null; }
  const knownDevice = (lic.activations || []).some(a => a.deviceId === deviceId);
  if (!knownDevice) { res.status(403).json({ ok: false, error: 'This device is not an activated seat on this license.' }); return null; }
  return licenseKey;
}
app.get('/api/collab/:licenseKey/chat', (req, res) => {
  const licenseKey = requireActivatedDevice(req, res);
  if (!licenseKey) return;
  // Team chat is an audit trail, not a temporary socket buffer. Do not trim
  // older records on reconnect; the client can keep a smaller offline cache.
  const messages = DB.teamChat[licenseKey] || [];
  res.json({ ok: true, messages, total: messages.length });
});
app.get('/api/collab/:licenseKey/comments/:recordType/:recordId', (req, res) => {
  const licenseKey = requireActivatedDevice(req, res);
  if (!licenseKey) return;
  const key = `${req.params.recordType}:${req.params.recordId}`;
  const comments = DB.recordComments[licenseKey]?.[key] || [];
  res.json({ ok: true, comments });
});

app.use((req, res) => res.status(404).send(notFoundPage()));

// ---------------------------------------------------------------
// BOOT — connect to MongoDB (if configured) and load existing data
// BEFORE accepting any requests, so the very first request after a
// restart already sees every previously-published card.
// ---------------------------------------------------------------
async function boot() {
  await initMongo();
  DB = await loadDB();
  // Resolve the admin key now that the durable store (Mongo, if
  // configured, else the local file/db.json) has actually been read.
  // Priority: ADMIN_KEY env var (always wins, and never gets written
  // anywhere) > a key already saved in the DB (durable — survives
  // redeploys whenever Mongo is configured) > a key still only on the
  // legacy local file (one-time migration below) > generate a new one.
  const keyResult = resolveAdminKey(DB.adminKey);
  ADMIN_KEY = keyResult.key;
  ADMIN_KEY_WAS_GENERATED = keyResult.source !== 'env';
  // Whenever the resolved key didn't already come from the durable DB
  // record, write it there now — this is what makes a freshly-generated
  // key, or one recovered from the legacy local file, durable going
  // forward instead of rotating again on the next restart.
  if (keyResult.source !== 'env' && keyResult.source !== 'db') {
    DB.adminKey = ADMIN_KEY;
    saveDB();
  }
  // Also keep the local file in sync as a same-boot / offline-Mongo
  // fallback cache (harmless, and lets a Mongo-less install still
  // survive ordinary restarts as before).
  try {
    fs.mkdirSync(path.dirname(ADMIN_KEY_PATH), { recursive: true });
    fs.writeFileSync(ADMIN_KEY_PATH, ADMIN_KEY);
  } catch (e) {
    console.error('Could not cache ADMIN_KEY to local disk (non-fatal):', e.message);
  }
  if (ADMIN_KEY_WAS_GENERATED) {
    console.warn('\n⚠️  ADMIN_KEY environment variable is not set — using a');
    console.warn(`   ${keyResult.source === 'db' ? 'key persisted in the database (survives redeploys)' : keyResult.source === 'persisted-file' ? 'key recovered from local disk (now also saved to the database)' : 'freshly-generated key (now saved to the database)'}:\n`);
    console.warn(`   ADMIN_KEY=${ADMIN_KEY}\n`);
    if (mongoCollection) {
      console.warn('   MongoDB is connected, so this key will now survive redeploys and');
      console.warn('   restarts automatically. Setting ADMIN_KEY as a permanent environment');
      console.warn('   variable on your host is still the most durable option, but is no');
      console.warn('   longer required for revoke/reactivate/plan-edit actions to keep working.\n');
    } else {
      console.warn('   MongoDB is NOT connected, so this key only survives ordinary restarts');
      console.warn('   (via the local file) — a full redeploy or a host that wipes its disk');
      console.warn('   will still roll a new one. For guaranteed stability, set MONGODB_URI');
      console.warn('   (see README-DEPLOY.md) and/or set ADMIN_KEY as a permanent environment');
      console.warn('   variable on your host (Render/Railway/Fly → Environment), then paste');
      console.warn('   that same value into the BMS desktop app under Settings → 🌐 Card Hosting.\n');
    }
  }
  // Migrate records written by older builds that did not canonicalize the
  // key at write time. This keeps existing clients, chat rooms, and revoke
  // operations working after the server is upgraded.
  DB.licenses = Object.entries(DB.licenses || {}).reduce((out, [key, license]) => {
    const canonical = canonicalLicenseKey(key);
    out[canonical] = { ...license, key: canonical };
    return out;
  }, {});
  DB.updates = DB.updates || [];
  const httpServer = http.createServer(app);
  attachCollaboration(httpServer); // real-time presence, comments, team chat — see below
  httpServer.listen(PORT, () => {
    console.log(`\n🪪 ${BRAND.product} — Card Profile Service`);
    console.log(`   by ${BRAND.company} — running on port ${PORT}`);
    console.log(`   Storage: ${mongoCollection ? 'MongoDB (persistent ✅)' : 'local file only (NOT persistent on Render free tier ⚠️)'}`);
    console.log(`   Admin key source: ${keyResult.source}${mongoCollection ? ' (durable across redeploys)' : ''}`);
    console.log(`   Cards loaded: ${Object.keys(DB.cards).length}`);
    console.log(`   Realtime: Socket.IO attached (presence, chat, comments)`);
    console.log(`   Health check: /healthz\n`);
  });
}
boot();
