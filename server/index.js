"use strict";
// BuildKeep web app server. No outside packages: Node's own HTTP, crypto and SQLite.
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { openDb, q, dailyBackup } = require("./db");
const A = require("./auth");
const ST = require("./stripe");
const AL = require("./alert");
const R2 = require("./r2");
const AI = require("./ai");
const U = require("./util");
const D = require("./demo");

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..", "data");
const PUBLIC = path.join(__dirname, "..", "public");
const FORMS = path.join(__dirname, "..", "forms");   // printable log forms, one PDF per building type (tools/log-forms.js)
const COOKIE = "pk_session";
// Roles: admin (owner: everything, plus people and settings), manager (all records), technician (day-to-day records only),
// readonly (sees everything, changes nothing). "member" is the old name for manager and works the same.
const ROLES = ["admin", "gm", "manager", "technician", "readonly"];
const roleOf = r => r === "member" ? "manager" : (ROLES.includes(r) ? r : "readonly");
const TECH_COLLS = ["equipment", "assets", "logs", "contractor"];
// Administrator and General manager and Manager can change every record; technicians only day-to-day ones.
const isMgr = role => { role = roleOf(role); return role === "admin" || role === "gm" || role === "manager"; };
function canWrite(role, coll){ role = roleOf(role); return isMgr(role) || (role === "technician" && TECH_COLLS.includes(coll)); }
function canDelete(role){ return isMgr(role); }
// A person can be limited to some locations. null = all locations (admins are never limited).
function allowedSites(me){
  if(!me || roleOf(me.role) === "admin" || !me.sites) return null;
  try{ const a = JSON.parse(me.sites); return Array.isArray(a) && a.length ? a.map(String) : null; }catch(e){ return null; }
}
// which location a record belongs to (null if it can't be told)
function siteOfDoc(coll, id, data){
  if(coll === "sites" || coll === "contractor" || coll === "logs") return id;
  if(coll === "equipment" || coll === "assets") return data && data.siteId ? String(data.siteId) : null;
  return undefined;   // templates and anything else aren't tied to a location
}
// The work-division rules (team/rules) are one record for every location: {rules: [{id, userId, kind, value, siteId}]},
// where an empty siteId means every location. Someone limited to some locations sees the rules for every location and for
// their own locations, and when they save:
//  - their own locations' rules become what they sent; sending a rule for a location they can't see is refused (403)
//  - other locations' rules stay exactly as stored
//  - rules for every location change only for someone who sees every location. The stored ones stay as they are (removing
//    or changing one is ignored). A new one they add counts at their own locations only: the app has no location picker for
//    someone who sees one location, so every rule they make arrives as "every location". It replaces their rule for the same
//    equipment at that location, the way the app replaces a rule for the same equipment and place.
const isRulesDoc = (coll, id) => coll === "team" && id === "rules";
const ruleSite = r => r && typeof r === "object" && r.siteId ? String(r.siteId) : null;
const ruleVisible = (r, only) => { const s = ruleSite(r); return !s || only.includes(s); };
function visibleRulesTxt(txt, only){
  let d = null; try{ d = JSON.parse(txt); }catch(e){}
  if(!d || !Array.isArray(d.rules)) return txt;
  return JSON.stringify({ ...d, rules: d.rules.filter(r => ruleVisible(r, only)) });
}
// what to store when a limited person saves the rules they can see: { rules } or { status, message }.
// sites: the account's location ids (a limit can still name a location that was since removed).
function mergeRules(stored, sent, only, sites){
  if(!Array.isArray(sent) || sent.some(r => !r || typeof r !== "object" || Array.isArray(r))) return { status: 400, message: "Those rules aren't in the right form." };
  if(sent.some(r => ruleSite(r) && !only.includes(ruleSite(r)))) return { status: 403, message: "You don't have access to that location." };
  const key = r => JSON.stringify(r && typeof r === "object" ? [r.id ?? null, r.userId ?? null, r.kind ?? null, r.value ?? null] : [r]);
  // Kept as stored, in their order: other locations' rules and every-location rules. Between equal rules the app lets the
  // later one win, so theirs go where they put them among these.
  const fixed = stored.filter(r => !ruleVisible(r, only) || !ruleSite(r));
  const every = new Set(fixed.filter(r => !ruleSite(r)).map(key));
  const mine = only.filter(s => sites.includes(s));
  const out = []; let i = 0;
  for(const r of sent){
    if(ruleSite(r)){ out.push(r); continue; }
    const k = key(r);
    if(every.has(k)){   // an every-location rule as stored: it only marks where theirs sit among the kept ones
      while(i < fixed.length){ const f = fixed[i++]; out.push(f); if(!ruleSite(f) && key(f) === k) break; }
      continue;
    }
    // new (or changed) for every location: theirs at each of their own locations instead. Only their own rules are at
    // those locations (the kept ones are elsewhere or for every location), so only theirs can be replaced.
    for(const s of mine){
      for(let j = out.length - 1; j >= 0; j--) if(ruleSite(out[j]) === s && out[j].kind === r.kind && out[j].value === r.value) out.splice(j, 1);
      out.push({ ...r, id: `${r.id ?? "rule"}~${s}`, siteId: s });
    }
  }
  while(i < fixed.length) out.push(fixed[i++]);
  return { rules: out };
}
const COLLS = ["sites", "equipment", "assets", "contractor", "logs", "templates", "team"];
const ID_RE = /^[A-Za-z0-9_\-:.~@+]{1,120}$/;
const DOC_MAX = 1024 * 1024;           // one record (one piece of equipment with its plan and history)
const COMPANY_MAX_DOCS = 20000;
// Storage per customer, counted in bytes of saved records: 50 MB unless STORAGE_LIMIT_MB says otherwise.
const STORAGE_LIMIT = (v => (Number.isFinite(v) && v > 0 ? v : 50) * 1024 * 1024)(Number(process.env.STORAGE_LIMIT_MB));
const STORAGE_FULL = "This account's storage is full. Remove old records or contact support.buildkeeppro@gmail.com.";
const AI_BODY_MAX = 16 * 1024 * 1024;  // up to 5 photos, already shrunk by the page
const AI_IMG_MAX = 5;

// On Render, anything outside the attached disk is wiped on every deploy. Refuse to run without the disk rather than lose data later.
let STORAGE_WARNING = "";
if(process.env.RENDER && !process.env.DATA_DIR){
  console.error("[buildkeep] DATA_DIR isn't set. Add a disk mounted at /var/data and set DATA_DIR=/var/data, or every deploy will erase all records. Not starting.");
  process.exit(1);
}
if(process.env.RENDER){
  try{
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if(fs.statSync(DATA_DIR).dev === fs.statSync(path.dirname(DATA_DIR)).dev)
      STORAGE_WARNING = `The data folder (${DATA_DIR}) doesn't look like an attached disk. Records may be erased on the next deploy. Check that the disk's mount path matches DATA_DIR.`;
  }catch(e){}
  if(STORAGE_WARNING) console.warn("[buildkeep] " + STORAGE_WARNING);
}
const db = openDb(DATA_DIR);
const Q = q(db);
const S = A.sessions(Q), L = A.links(Q);
// checked against when an email has no password, so a wrong email takes as long as a wrong password
const DUMMY_HASH = A.hashPassword("not-a-real-password-" + Date.now());

// a bug in one request must never take the whole server down for every customer
process.on("unhandledRejection", e => console.error("[buildkeep] unhandled rejection", e));
process.on("uncaughtException", e => console.error("[buildkeep] uncaught exception", e));

// ---------- owner account (you), made on first start from ADMIN_EMAIL and ADMIN_PASSWORD ----------
async function ensureOwner(){
  const email = U.cleanEmail(process.env.ADMIN_EMAIL);
  if(!email){ if(!Q.get("SELECT 1 AS x FROM users WHERE is_super = 1")) console.warn("[buildkeep] Set ADMIN_EMAIL and ADMIN_PASSWORD to create your owner account."); return; }
  const row = Q.get("SELECT id, is_super FROM users WHERE email = ?", email);
  const pw = process.env.ADMIN_PASSWORD || "";
  if(row){
    if(!row.is_super) Q.run("UPDATE users SET is_super = 1 WHERE id = ?", row.id);
    // locked out of your own console: set a new ADMIN_PASSWORD plus ADMIN_PASSWORD_RESET=1, restart, sign in, then remove both
    if(process.env.ADMIN_PASSWORD_RESET === "1"){
      const prob = A.passwordProblem(pw);
      if(prob) console.warn("[buildkeep] ADMIN_PASSWORD_RESET is on but ADMIN_PASSWORD isn't accepted (" + prob + ") Password not changed.");
      else {
        Q.run("UPDATE users SET pw_hash = ?, disabled = 0 WHERE id = ?", await A.hashPassword(pw), row.id);
        Q.run("DELETE FROM sessions WHERE user_id = ?", row.id);
        console.log("[buildkeep] Owner password reset from ADMIN_PASSWORD. Remove ADMIN_PASSWORD_RESET (and ADMIN_PASSWORD) now.");
      }
    }
    return;
  }
  const prob = A.passwordProblem(pw);
  if(prob){ console.warn("[buildkeep] ADMIN_PASSWORD not accepted (" + prob + ") Owner account not created."); return; }
  Q.run("INSERT INTO users(id, company_id, email, name, pw_hash, role, is_super, created_at) VALUES (?, NULL, ?, 'Owner', ?, 'admin', 1, ?)", A.newId(), email, await A.hashPassword(pw), A.now());
  console.log("[buildkeep] Owner account created for " + email);
}

// ---------- live updates to every open phone and computer on the same account ----------
const streams = new Map();   // company id -> Set of {res, client, userId, session (its sign-in's token hash), sites}
// Sends one record change to the account's other open devices. Someone limited to some locations only gets their locations'
// records, and only the work-division rules for their locations.
function broadcast(companyId, coll, id, txt, fromClient, siteId){
  const set = streams.get(companyId); if(!set) return;
  const msg = data => `event: change\ndata: {"coll":${JSON.stringify(coll)},"id":${JSON.stringify(id)},"data":${data == null ? "null" : data}}\n\n`;
  const full = msg(txt), limited = new Map();
  for(const e of set){
    if(e.client === fromClient) continue;
    if(e.sites && siteId !== undefined && !e.sites.includes(siteId)) continue;   // limited to other locations
    if(e.sites && txt != null && isRulesDoc(coll, id)){
      const k = e.sites.join("\n");
      if(!limited.has(k)) limited.set(k, msg(visibleRulesTxt(txt, e.sites)));
      e.res.write(limited.get(k));
    } else e.res.write(full);
  }
}
function closeStreams(match){
  for(const [cid, set] of streams){
    for(const e of set) if(match(cid, e)){ try{ e.res.end(); }catch(x){} set.delete(e); }
    if(!set.size) streams.delete(cid);
  }
}
setInterval(() => { for(const set of streams.values()) for(const e of set) e.res.write(": ping\n\n"); }, 25000).unref();

// ---------- helpers ----------
// PUBLIC_URL is your site's address (like https://app.yourdomain.com); setup links use it and it always counts as BuildKeep's own site
const PUBLIC_URL = (() => {
  const v = String(process.env.PUBLIC_URL || "").trim().replace(/\/+$/, "");
  if(!v) return "";
  try{ const u = new URL(v); if(u.protocol === "https:" || u.protocol === "http:") return u.origin; }catch(e){}
  console.warn("[buildkeep] PUBLIC_URL should look like https://app.yourdomain.com. Ignoring it: " + v);
  return "";
})();
const PUBLIC_HOST = PUBLIC_URL ? new URL(PUBLIC_URL).host : "";
const publicUrl = req => PUBLIC_URL || `${U.isHttps(req) ? "https" : "http"}://${req.headers["x-forwarded-host"] || req.headers.host}`.replace(/\/+$/, "");
const linkUrl = (req, token) => `${publicUrl(req)}/login?t=${encodeURIComponent(token)}`;
function sameOrigin(req, origin){
  try{
    const h = new URL(origin).host;
    return h === String(req.headers["x-forwarded-host"] || req.headers.host || "") || (!!PUBLIC_HOST && h === PUBLIC_HOST);
  }catch(e){ return false; }
}
function companyRow(id){ return Q.get("SELECT id AS company_id, name, status, ai_mode, ai_allowed, ai_allowance, labor_rate, max_sites, trial_until FROM companies WHERE id = ?", id); }
// Bytes each customer's records use: added up once, then kept current as records are saved and removed
// (and added up again every 10 minutes, in case anything else changed the database).
const storageUsed = new Map();   // company id -> { bytes, at }
function storageOf(companyId){
  let s = storageUsed.get(companyId);
  if(!s || Date.now() - s.at > 10 * 60 * 1000){
    s = { bytes: Q.get("SELECT COALESCE(SUM(length(CAST(data AS BLOB))), 0) AS n FROM docs WHERE company_id = ?", companyId).n, at: Date.now() };
    storageUsed.set(companyId, s);
  }
  return s.bytes;
}
const addStorage = (companyId, delta) => { const s = storageUsed.get(companyId); if(s) s.bytes += delta; };

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json", ".txt": "text/plain; charset=utf-8", ".ico": "image/x-icon", ".webp": "image/webp", ".pdf": "application/pdf" };
const fileCache = new Map();
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const MARKETING = new Set(["landing.html", "terms.html", "privacy.html", "custom.html", "welcome.html", "demo.html", "signup.html"]);   // pages that carry the Google Ads tag
// immutable: a versioned file (/img/name.webp?v=<hash>); its address changes whenever it does, so browsers and Cloudflare keep it a year
function serveFile(req, res, file, status = 200, immutable = false){
  let f = fileCache.get(file);
  if(!f || process.env.NODE_ENV === "development"){
    let buf;
    try{ buf = fs.readFileSync(path.join(PUBLIC, file)); }catch(e){ return U.fail(req, res, 404, "not_found"); }
    const ext = path.extname(file);
    f = { buf, ext, etag: '"' + crypto.createHash("sha1").update(buf).digest("base64url").slice(0, 20) + '"',
      gz: /^\.(html|js|webmanifest|txt|svg)$/.test(ext) ? zlib.gzipSync(buf, { level: 9 }) : null };
    fileCache.set(file, f);
  }
  const headers = {
    "content-type": TYPES[f.ext] || "application/octet-stream",
    "cache-control": f.ext === ".html" || file === "sw.js" ? "no-cache" : immutable ? "public, max-age=31536000, immutable" : "public, max-age=86400",
    etag: f.etag, vary: "accept-encoding",
    ...(f.ext === ".html" ? { "content-security-policy": MARKETING.has(file) ? U.CSP_MARKETING : U.CSP } : {})
  };
  // the page hasn't changed since last time: tell the browser to use its copy (saves bandwidth on every visit)
  if(req.headers["if-none-match"] === f.etag){ res.writeHead(304, U.securityHeaders(req, headers)); return res.end(); }
  const gz = f.gz && U.acceptsGzip(req);
  if(gz) headers["content-encoding"] = "gzip";
  res.writeHead(status, U.securityHeaders(req, headers));
  res.end(req.method === "HEAD" ? undefined : gz ? f.gz : f.buf);
}
const redirect = (req, res, to) => { res.writeHead(302, U.securityHeaders(req, { location: to, "cache-control": "no-store" })); res.end(); };

// ---------- sign in, links, password ----------
// Only wrong passwords count: 10 for one email from one network, and 30 from one network (a business's staff share one Wi-Fi),
// in 15 minutes. Counting the email per network means someone guessing from elsewhere can't lock the real person out.
const loginPairLimit = U.limiter(10, 15 * 60 * 1000);
const loginIpLimit = U.limiter(30, 15 * 60 * 1000);
const linkLimit = U.limiter(30, 60 * 60 * 1000);
const pwLimit = U.limiter(10, 15 * 60 * 1000);

async function login(req, res){
  const b = await U.readJson(req, 10000);
  const email = U.cleanEmail(b.email), pw = String(b.password || ""), ip = U.clientIp(req), pair = email + "\n" + ip;
  if(loginIpLimit.blocked(ip) || loginPairLimit.blocked(pair)) return U.fail(req, res, 429, "rate_limited", "Too many wrong tries. Wait 15 minutes, then try again.");
  // counted before the password check (which takes a moment), so many tries sent at once can't all slip in; given back if it's right
  loginIpLimit.hit(ip); loginPairLimit.hit(pair);
  const u = Q.get("SELECT id, pw_hash, disabled, is_super FROM users WHERE email = ?", email);
  const match = await A.verifyPassword(pw, u && u.pw_hash ? u.pw_hash : await DUMMY_HASH);   // always one check, so a wrong email takes as long
  // looked up again: the person may have been removed while the password was being checked
  const ok = match && !!(u && u.pw_hash && !u.disabled) && !!Q.get("SELECT 1 AS x FROM users WHERE id = ? AND disabled = 0", u.id);
  if(!ok) return U.fail(req, res, 401, "bad_login", "That email and password don't match.");
  loginIpLimit.undo(ip); loginPairLimit.undo(pair);
  const t = S.create(u.id);
  U.send(req, res, 200, { ok: true, next: nextPage(u.id) }, { "set-cookie": U.cookie(req, COOKIE, t, 30 * 86400) });
}
// where a person goes after signing in: the BuildKeep owner to the Master Console, everyone else to the app
function nextPage(userId){
  const u = Q.get("SELECT is_super FROM users WHERE id = ?", userId);
  return u && u.is_super ? "/admin" : A.pickAccount(Q, userId) ? "/" : "/admin";
}
function linkInfo(req, res, url){
  if(!linkLimit("ip:" + U.clientIp(req))) return U.fail(req, res, 429, "rate_limited", "Too many tries. Wait a while, then try again.");
  const l = L.peek(url.searchParams.get("t") || "");
  if(!l) return U.fail(req, res, 404, "link_expired", "This link has expired or was already used. Ask for a new one.");
  U.send(req, res, 200, { kind: l.pw_hash ? "reset" : "setup", email: l.email, name: l.name, company: l.company_name || "BuildKeep" });
}
async function linkUse(req, res){
  if(!linkLimit("ip:" + U.clientIp(req))) return U.fail(req, res, 429, "rate_limited", "Too many tries. Wait a while, then try again.");
  const b = await U.readJson(req, 10000);
  const token = String(b.token || "");
  const expired = () => U.fail(req, res, 404, "link_expired", "This link has expired or was already used. Ask for a new one.");
  if(!L.peek(token)) return expired();
  const prob = A.passwordProblem(b.password); if(prob) return U.fail(req, res, 400, "weak_password", prob);
  const hash = await A.hashPassword(b.password);
  // checked again after the wait: if the same link is used twice at once, only the first one counts
  const l = L.peek(token);
  if(!l || !L.use(token)) return expired();
  const name = U.cleanText(b.name, 80);
  Q.run("UPDATE users SET pw_hash = ?, name = CASE WHEN ? <> '' THEN ? ELSE name END WHERE id = ?", hash, name, name, l.user_id);
  S.destroyAllFor(l.user_id);      // a new password signs out every other device
  closeStreams((cid, e) => e.userId === l.user_id);
  const t = S.create(l.user_id);
  U.send(req, res, 200, { ok: true, next: nextPage(l.user_id) }, { "set-cookie": U.cookie(req, COOKIE, t, 30 * 86400) });
}
async function changePassword(req, res, me, token){
  if(!pwLimit("u:" + me.user_id)) return U.fail(req, res, 429, "rate_limited", "Too many tries. Wait 15 minutes, then try again.");
  const b = await U.readJson(req, 10000);
  const u = Q.get("SELECT pw_hash FROM users WHERE id = ?", me.user_id);
  if(!u || !(await A.verifyPassword(String(b.current || ""), u.pw_hash))) return U.fail(req, res, 400, "bad_password", "Your current password isn't right.");
  const prob = A.passwordProblem(b.next); if(prob) return U.fail(req, res, 400, "weak_password", prob);
  const hash = await A.hashPassword(b.next);
  Q.run("UPDATE users SET pw_hash = ? WHERE id = ?", hash, me.user_id);
  // every other device is signed out, and its live updates stop now rather than at its next request
  Q.run("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?", me.user_id, me.token_hash);
  closeStreams((cid, e) => e.userId === me.user_id && e.session !== me.token_hash);
  U.send(req, res, 200, { ok: true });
}
// the AI cost check compares AI cost with this person's time: their own pay if set, else the customer's default
const withPay = me => (me.pay_rate != null ? { ...me, labor_rate: me.pay_rate } : me);
function meInfo(req, res, me){
  const out = { user: { id: me.user_id, email: me.email, name: me.name, role: me.role, owner: !!me.is_super },
    company: me.company_id ? { id: me.company_id, name: me.company_name, status: me.company_status, maxSites: Math.max(1, Number(me.max_sites) || 1), trialUntil: me.trial_until || null, ...(D.isDemo(me.company_id) ? { demo: true, demoHours: D.HOURS } : {}) } : null };
  if(me.company_id){
    out.ai = AI.summary(Q, AI.config(), withPay(me));
    if(me.role !== "admin"){ delete out.ai.laborRate; delete out.ai.jobs; delete out.ai.allowance; delete out.ai.spent; delete out.ai.calls; delete out.ai.model; delete out.ai.prices; }   // money details are for the Administrator only
    out.user.role = roleOf(me.role); out.user.sites = allowedSites(me);
    // people who have set up their sign-in; in a demo, everyone (nobody there has a password, the pretend teammates included)
    out.people = Q.all("SELECT u.id, u.name, u.email, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.company_id = ? AND (u.pw_hash IS NOT NULL OR ? = 1) ORDER BY m.created_at", me.company_id, D.isDemo(me.company_id) ? 1 : 0)
      .map(u => ({ id: u.id, name: u.name || u.email.split("@")[0], role: roleOf(u.role) }));
  }
  // every account this person belongs to, for the account switcher (a paused one is marked so it can't be picked)
  out.accounts = accountsOf(me.user_id);
  out.current = me.company_id || null;
  U.send(req, res, 200, out);
}
function accountsOf(userId){
  return Q.all("SELECT c.id, c.name, c.status, m.role FROM memberships m JOIN companies c ON c.id = m.company_id WHERE m.user_id = ? ORDER BY c.name COLLATE NOCASE, c.id", userId)
    .map(a => ({ id: a.id, name: a.name, role: roleOf(a.role), paused: a.status !== "active" }));
}
// works in another account this person belongs to; this device's live updates reconnect for the new account
async function switchAccount(req, res, me){
  const b = await U.readJson(req, 10000);
  const cid = String(b.companyId || "");
  const c = Q.get("SELECT c.status FROM memberships m JOIN companies c ON c.id = m.company_id WHERE m.user_id = ? AND m.company_id = ?", me.user_id, cid);
  if(!c) return U.fail(req, res, 404, "not_found", "You aren't part of that account.");
  if(c.status !== "active") return U.fail(req, res, 403, "suspended", "That account is paused. Contact BuildKeep.");
  if(!S.switchTo(me.token_hash, me.user_id, cid)) return U.fail(req, res, 404, "not_found", "You aren't part of that account.");
  closeStreams((x, e) => e.session === me.token_hash);
  U.send(req, res, 200, { ok: true, current: cid });
}

// ---------- the customer's records ----------
function getData(req, res, me){
  // records are stored as JSON text, so they're passed through without re-encoding
  const rows = Q.all("SELECT coll, id, data FROM docs WHERE company_id = ? ORDER BY coll, id", me.company_id);
  const groups = Object.fromEntries(COLLS.map(c => [c, []]));
  const only = allowedSites(me);
  for(const r of rows){
    if(!groups[r.coll]) continue;
    if(only){
      let d = null; if(r.coll === "equipment" || r.coll === "assets"){ try{ d = JSON.parse(r.data); }catch(e){} }
      const sid = siteOfDoc(r.coll, r.id, d);
      if(sid !== undefined && !only.includes(sid)) continue;
    }
    groups[r.coll].push(`{"id":${JSON.stringify(r.id)},"data":${only && isRulesDoc(r.coll, r.id) ? visibleRulesTxt(r.data, only) : r.data}}`);
  }
  const body = `{"collections":{${COLLS.map(c => `${JSON.stringify(c)}:[${groups[c].join(",")}]`).join(",")}}}`;
  U.send(req, res, 200, body, { "content-type": "application/json; charset=utf-8" });
}
async function putDoc(req, res, me, coll, id){
  if(!canWrite(me.role, coll)) return U.fail(req, res, 403, "forbidden", "Your role can't change this.");
  const b = await U.readJson(req, DOC_MAX + 4096);
  const data = b.data;
  if(!data || typeof data !== "object" || Array.isArray(data)) return U.fail(req, res, 400, "bad_request");
  // from here on nothing waits, so two saves can't interleave
  const prev = Q.get("SELECT data FROM docs WHERE company_id = ? AND coll = ? AND id = ?", me.company_id, coll, id);
  let od = null; if(prev){ try{ od = JSON.parse(prev.data); }catch(e){} }
  // each plan covers a set number of locations; BuildKeep raises it from the Master Console when a customer buys more
  if(coll === "sites" && !prev){
    const n = Q.get("SELECT COUNT(*) AS n FROM docs WHERE company_id = ? AND coll = 'sites'", me.company_id).n;
    const max = Math.max(1, Number(me.max_sites) || 1);
    if(n >= max) return U.fail(req, res, 403, "location_limit", D.isDemo(me.company_id) ? `The demo holds up to ${max} locations. In your own account, each building is added to your plan.` : `Your plan includes ${max === 1 ? "one location" : max + " locations"}. To add another, email support.buildkeeppro@gmail.com.`);
  }
  const only = allowedSites(me);
  if(only){
    if(coll === "sites" && !prev) return U.fail(req, res, 403, "forbidden", "Your access is limited to certain locations, so you can't add a new one.");
    for(const sid of [siteOfDoc(coll, id, data), prev ? siteOfDoc(coll, id, od) : undefined])
      if(sid !== undefined && !only.includes(sid)) return U.fail(req, res, 403, "forbidden", "You don't have access to that location.");
    // the work-division rules: they change only their own locations' rules; everyone else's are kept as they are
    if(isRulesDoc(coll, id)){
      const sites = Q.all("SELECT id FROM docs WHERE company_id = ? AND coll = 'sites'", me.company_id).map(x => x.id);
      const m = mergeRules(od && Array.isArray(od.rules) ? od.rules : [], data.rules === undefined ? [] : data.rules, only, sites);
      if(!m.rules) return U.fail(req, res, m.status, m.status === 400 ? "bad_request" : "forbidden", m.message);
      data.rules = m.rules;
    }
  }
  // who saved this record, set here so nobody can forge it; a manager changing a technician's entry is noted
  const who = { by: me.user_id, name: me.name || String(me.email || "").split("@")[0], role: roleOf(me.role) };
  data._meta = { ...who, at: A.now() };
  let edits = od && Array.isArray(od._edits) ? od._edits.slice(-19) : [];
  if(od && od._meta && od._meta.role === "technician" && od._meta.by !== me.user_id && who.role !== "technician") edits.push({ ...who, at: A.now() });
  if(edits.length) data._edits = edits; else delete data._edits;
  // only managers hand out work: a technician's save can't change who a task is assigned to
  if(coll === "equipment" && who.role === "technician" && data.plan && Array.isArray(data.plan.tasks)){
    const was = new Map(((od && od.plan && od.plan.tasks) || []).map(t => [t.id, t.assignee]));
    for(const t of data.plan.tasks){ if(was.get(t.id)) t.assignee = was.get(t.id); else delete t.assignee; }
  }
  const txt = JSON.stringify(data);
  if(txt.length > DOC_MAX) return U.fail(req, res, 413, "quota_exceeded", "That record is too large to save.");
  // a live demo is kept small: it's thrown away after a day
  const demo = D.isDemo(me.company_id), full = demo ? "The demo is full. Create a free account to keep going." : STORAGE_FULL;
  if(!prev && Q.get("SELECT COUNT(*) AS n FROM docs WHERE company_id = ?", me.company_id).n >= (demo ? D.MAX_DOCS : COMPANY_MAX_DOCS)) return U.fail(req, res, 413, "quota_exceeded", full);
  // a save that doesn't grow the account always goes through, so people can trim records even when storage is full
  const newBytes = Buffer.byteLength(txt), oldBytes = prev ? Buffer.byteLength(prev.data) : 0;
  if(newBytes > oldBytes && storageOf(me.company_id) - oldBytes + newBytes > (demo ? D.STORAGE_LIMIT : STORAGE_LIMIT)) return U.fail(req, res, 413, "quota_exceeded", full);
  Q.run(`INSERT INTO docs(company_id, coll, id, data, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(company_id, coll, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`, me.company_id, coll, id, txt, A.now());
  addStorage(me.company_id, newBytes - oldBytes);
  if(demo) markDemoUsed(me.company_id);
  broadcast(me.company_id, coll, id, txt, String(req.headers["x-client-id"] || ""), siteOfDoc(coll, id, data));
  U.send(req, res, 200, { ok: true });
}
function deleteDoc(req, res, me, coll, id){
  if(!canDelete(me.role)) return U.fail(req, res, 403, "forbidden", "Your role can't remove records.");
  const only = allowedSites(me);
  const old = Q.get("SELECT data FROM docs WHERE company_id = ? AND coll = ? AND id = ?", me.company_id, coll, id);
  let od = null; if(old && (only || coll === "equipment" || coll === "assets")){ try{ od = JSON.parse(old.data); }catch(e){} }
  const sid = siteOfDoc(coll, id, od);
  if(only){
    if(coll === "sites") return U.fail(req, res, 403, "forbidden", "Your access is limited to certain locations, so you can't remove one.");
    if(isRulesDoc(coll, id)) return U.fail(req, res, 403, "forbidden", "Your access is limited to certain locations, so you can't remove every rule.");
    if(sid !== undefined && !only.includes(sid)) return U.fail(req, res, 403, "forbidden", "You don't have access to that location.");
  }
  Q.run("DELETE FROM docs WHERE company_id = ? AND coll = ? AND id = ?", me.company_id, coll, id);
  if(old) addStorage(me.company_id, -Buffer.byteLength(old.data));
  broadcast(me.company_id, coll, id, null, String(req.headers["x-client-id"] || ""), sid);
  U.send(req, res, 200, { ok: true });
}
function events(req, res, me, url){
  res.writeHead(200, U.securityHeaders(req, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" }));
  res.write("retry: 4000\n\n");
  // the sign-in is kept so a password change or sign-out can close this device's live updates
  const entry = { res, client: String(url.searchParams.get("client") || "").slice(0, 64), userId: me.user_id, session: me.token_hash, sites: allowedSites(me) };
  const cid = me.company_id;
  let set = streams.get(cid); if(!set){ set = new Set(); streams.set(cid, set); }
  set.add(entry);
  // only drop the company's list if it's still this one (closeStreams may already have replaced it)
  res.on("close", () => { set.delete(entry); if(!set.size && streams.get(cid) === set) streams.delete(cid); });
}

// ---------- AI (API mode) ----------
// The last time Anthropic turned the server down (bad key, no credit, a spend limit), shown in your console until a
// call works again; and the last AI error of any kind, with Anthropic's own words, so a failure always says why.
let aiProblem = null, aiLastError = null, aiLastOk = null;
function noteAi(ok, e, action){
  if(ok){ aiProblem = null; aiLastOk = new Date().toISOString(); return; }
  const msg = String((e && e.message) || "").slice(0, 300), code = (e && e.code) || "upstream_error";
  if(code === "cancelled") return;
  aiLastError = { at: new Date().toISOString(), action: action || "", code, status: (e && e.status) || null, message: msg };
  console.error(`[buildkeep] AI ${action || "job"} failed: ${(e && e.status) || ""} ${code}${msg ? ": " + msg : ""}`);
  if(code === "ai_config"){
    aiProblem = { at: aiLastError.at, message:
      /credit balance|purchase credits/i.test(msg) ? "Your Anthropic credit has run out. Add credit in the Claude Console; customers use manual mode until then."
      : /usage limit|spend(ing)? (limit|cap)|regain access/i.test(msg) ? "Anthropic stopped AI because a spend limit was reached. Raise it in the Claude Console under Limits; customers use manual mode until then."
      : (e && e.status === 402) || /billing|payment/i.test(msg) ? "Anthropic reports a billing problem on your account. Check your payment details in the Claude Console; customers use manual mode until then."
      : (e && e.status === 404) || /^model:/i.test(msg) ? "Anthropic doesn't recognize the AI model name. Check AI_MODEL and AI_QUICK_MODEL in Render; customers use manual mode until then."
      : "Anthropic turned down the API key. Check ANTHROPIC_API_KEY in Render; customers use manual mode until then." };
  }
}
async function aiRequest(req, res, me){
  if(roleOf(me.role) === "readonly") return U.fail(req, res, 403, "forbidden", "View-only accounts can't use AI.");
  if(D.isDemo(me.company_id)) return U.fail(req, res, 403, "demo", "The demo runs in manual mode. AI works in your own account.");
  const b = await U.readJson(req, AI_BODY_MAX);
  const action = String(b.action || "");
  const images = (Array.isArray(b.images) ? b.images : []).slice(0, AI_IMG_MAX)
    .filter(im => im && /^image\/(jpeg|png|webp|gif)$/.test(im.type) && typeof im.data === "string" && im.data.length < 7000000 && /^[A-Za-z0-9+/=]+$/.test(im.data.slice(0, 200)));
  const cfg = AI.config();
  if(AI.ACTIONS[action] && AI.ACTIONS[action].perImage && !images.length) return U.fail(req, res, 400, "image_rejected", "No usable photo came with this request.");
  const messages = AI.buildMessages(b.kind === "text" ? b.messages : b.prompt, images);
  // From the check to the reservation nothing waits, so jobs started at the same moment each count the others.
  const d = AI.decide(Q, cfg, withPay(me), action, images.length || 1, { chars: AI.inputChars(messages), images: images.length });
  if(!d.ok){
    const out = { code: d.code };
    if(d.code === "prompt_too_long") out.message = "That's too much text for one AI request. Shorten it, or start a new chat.";
    if(me.role === "admin" && d.cost !== undefined){ out.cost = d.cost; out.value = d.value; }   // the value is minutes times pay: only for the Administrator
    return U.send(req, res, d.code === "rate_limited" ? 429 : d.code === "prompt_too_long" ? 400 : 409, out);
  }
  const ctl = new AbortController();
  res.on("close", () => { if(!res.writableEnded) ctl.abort(); });   // the person left: stop paying for the answer
  const signal = AbortSignal.any([ctl.signal, AbortSignal.timeout(150000)]);
  const price = AI.priceOf(cfg, d.tier);
  const log = (r, ok, cost) => AI.record(Q, { companyId: me.company_id, userId: me.user_id, action, model: r.model || price.model, images: images.length,
    inTok: r.inTok || 0, outTok: r.outTok || 0, cost, minutes: ok ? d.minutes : 0, ok });
  const done = r => log(r, true, r.cost != null ? r.cost : AI.costOf(price, r.inTok || 0, r.outTok || 0));
  // Cancelled, timed out or cut off after reaching Anthropic: it may still be billed, so it counts at least its estimate.
  // Not counted: Anthropic answered with an error (nothing billed), or the request never got there.
  const failed = e => {
    if(e && (e.status || e.sent === false)) return;
    const inTok = (e && e.inTok) || 0, outTok = Math.max((e && e.outTok) || 0, Math.ceil(String((e && e.text) || "").length / AI.CHARS_PER_TOKEN));
    log({ model: e && e.model, inTok, outTok }, false, Math.max(d.cost, AI.costOf(price, inTok, outTok)));
  };
  const release = AI.reserve(me.company_id, d.cost);   // counted as spent until it's recorded
  try{
    if(b.stream){
      res.writeHead(200, U.securityHeaders(req, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" }));
      try{
        const r = await AI.call(cfg, { tier: d.tier, messages, maxTokens: 2048, stream: true, signal, onDelta: t => res.write(JSON.stringify({ t }) + "\n") });
        done(r); noteAi(true, null, action);
        res.end(JSON.stringify({ done: true }) + "\n");
      }catch(e){
        failed(e);
        noteAi(false, e, action);
        if(!res.writableEnded) res.end(JSON.stringify({ error: { code: (e && e.code) || "upstream_error" } }) + "\n");
      }
      return;
    }
    try{
      const r = await AI.call(cfg, { tier: d.tier, messages, signal });
      done(r); noteAi(true, null, action);
      U.send(req, res, 200, { text: r.text });
    }catch(e){
      failed(e);
      noteAi(false, e, action);
      const code = (e && e.code) || "upstream_error";
      if(!res.writableEnded) U.send(req, res, code === "rate_limited" ? 429 : code === "ai_config" ? 503 : code === "cancelled" ? 499 : 502, { code });
    }
  }finally{ release(); }   // recorded (or not billable): no longer held back
}

// ---------- the customer's own settings and team ----------
async function companySettings(req, res, me){
  if(me.role !== "admin") return U.fail(req, res, 403, "forbidden", "Only the Administrator can change this.");
  const b = await U.readJson(req, 10000);
  const sets = [], args = [];
  if(b.aiMode === "on" || b.aiMode === "off"){ sets.push("ai_mode = ?"); args.push(b.aiMode); }
  if(b.laborRate !== undefined){
    const r = Number(b.laborRate);
    if(!(Number.isFinite(r) && r >= 0 && r <= 500)) return U.fail(req, res, 400, "bad_request", "Enter a labor rate between $0 and $500 an hour.");
    sets.push("labor_rate = ?"); args.push(Math.round(r * 100) / 100);
  }
  if(b.name !== undefined){ const n = U.cleanText(b.name, 80); if(n){ sets.push("name = ?"); args.push(n); } }
  if(sets.length) Q.run(`UPDATE companies SET ${sets.join(", ")} WHERE id = ?`, ...args, me.company_id);
  U.send(req, res, 200, { ok: true, ai: AI.summary(Q, AI.config(), companyRow(me.company_id)) });
}
// show.pay: each person's pay; show.lastLogin: when they last signed in. Both are for the Administrator (and you) only.
// The people in one account (their memberships there). last_login is when they last signed in to this account.
function teamList(companyId, show = {}){
  return Q.all(`SELECT u.id, u.email, u.name, m.role, m.sites, m.pay_rate, (u.pw_hash IS NULL) AS pending, m.last_login
      FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.company_id = ? ORDER BY m.created_at, u.id`, companyId)
    .map(u => { const o = { ...u, email: /@demo\.invalid$/.test(u.email) ? "" : u.email, role: roleOf(u.role), pending: !!u.pending, sites: allowedSites(u) }; if(!show.pay) delete o.pay_rate; if(!show.lastLogin) delete o.last_login; return o; });
}
function team(req, res, me){
  if(!isMgr(me.role)) return U.fail(req, res, 403, "forbidden", "Only the Administrator, a general manager or a manager can see the team list.");
  const admin = me.role === "admin", only = allowedSites(me);
  let users = teamList(me.company_id, { pay: admin, lastLogin: admin });
  // Someone limited to some locations sees only the people who share one of them (people at every location included, and
  // the Administrator always). Leaving the others out, rather than listing them without their email, means a manager at one
  // hotel learns nothing about another hotel's staff. Everyone's name is still in /api/me's people, so a task assigned to
  // someone elsewhere still shows who has it. Sign-in times and pay are for the Administrator only.
  if(only) users = users.filter(u => !u.sites || u.sites.some(s => only.includes(s)));
  U.send(req, res, 200, admin ? { users, defaultRate: Number(me.labor_rate) || 0 } : { users });   // the default pay rate is pay too
}
const r0 = role => ['admin', 'gm'].includes(roleOf(role));
const cleanPay = v => { if(v === null || v === "" || v === undefined) return null; const r = Number(v); return Number.isFinite(r) && r >= 0 && r <= 500 ? Math.round(r * 100) / 100 : undefined; };
async function teamPay(req, res, me){
  if(me.role !== "admin") return U.fail(req, res, 403, "forbidden", "Only the Administrator can set pay.");
  const b = await U.readJson(req, 10000);
  const tgt = memberOf(String(b.userId || ""), me.company_id);
  if(!tgt) return U.fail(req, res, 404, "not_found");
  if(r0(tgt.role)) return U.fail(req, res, 400, "bad_request", "Pay isn't tracked for the Administrator or general managers.");
  const r = cleanPay(b.rate); if(r === undefined) return U.fail(req, res, 400, "bad_request", "Enter pay between $0 and $500 an hour, or leave it empty to use the default.");
  Q.run("UPDATE memberships SET pay_rate = ? WHERE user_id = ? AND company_id = ?", r, tgt.user_id, me.company_id);
  U.send(req, res, 200, { users: teamList(me.company_id, { pay: true, lastLogin: true }) });
}
// one person's membership in this account (with their sign-in details), or undefined
const memberOf = (userId, companyId) => Q.get("SELECT m.user_id, m.role, m.sites, u.pw_hash, u.is_super FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.user_id = ? AND m.company_id = ?", userId, companyId);
// the plain sign-in page, for someone who already has a password
const signInUrl = req => `${publicUrl(req)}/login`;
// Adds a person to an account. One email is one person: someone who already has a BuildKeep sign-in (for another account)
// is added to this one too, with the role and pay given here, and keeps their one password. The reply looks the same either
// way, so it doesn't tell whether the email is used elsewhere: { link, users }, where the link is a setup link for someone
// new (or someone who never finished setting up) and the sign-in page for everyone else.
async function teamInvite(req, res, me){
  if(me.role !== "admin") return U.fail(req, res, 403, "forbidden", "Only the Administrator can invite people.");
  const b = await U.readJson(req, 10000);
  if(D.isDemo(me.company_id)) return demoInvite(req, res, me, b);
  const email = U.cleanEmail(b.email), role = b.role ? roleOf(b.role) : "technician";
  if(!U.validEmail(email)) return U.fail(req, res, 400, "bad_email", "Enter a full email address.");
  const pay = r0(role) ? null : cleanPay(b.payRate); if(pay === undefined) return U.fail(req, res, 400, "bad_request", "Enter pay between $0 and $500 an hour, or leave it empty.");
  const sites = inviteSites(me.company_id, b.sites, role); if(sites === undefined) return U.fail(req, res, 400, "bad_request", "One of those locations doesn't exist.");
  const out = Q.tx(() => {
    const ex = Q.get("SELECT id, pw_hash FROM users WHERE email = ?", email);
    if(ex && memberOf(ex.id, me.company_id)) return { status: 409, code: "already_member", message: "That person is already on this account's team." };
    if(Q.get("SELECT COUNT(*) AS n FROM memberships WHERE company_id = ?", me.company_id).n >= 50) return { status: 409, code: "team_full", message: "This account already has 50 people." };
    const id = ex ? ex.id : A.newId(), at = A.now();
    if(!ex) Q.run("INSERT INTO users(id, company_id, email, name, created_at) VALUES (?, NULL, ?, ?, ?)", id, email, U.cleanText(b.name, 80), at);
    Q.run("INSERT INTO memberships(user_id, company_id, role, sites, pay_rate, created_at) VALUES (?, ?, ?, ?, ?, ?)", id, me.company_id, role, sites, pay, at);
    return { link: ex && ex.pw_hash ? signInUrl(req) : linkUrl(req, L.create("setup", id)) };
  });
  if(out.status) return U.fail(req, res, out.status, out.code, out.message);
  U.send(req, res, 200, { link: out.link, users: teamList(me.company_id, { pay: true, lastLogin: true }) });
}
// In a demo, adding a person makes a pretend teammate so the visitor can try roles, pay, locations and dividing the work.
// The email box is ignored: nothing is sent, no sign-in link is made, and the teammate gets a made-up address that can
// never match a real BuildKeep sign-in. They go when the demo is deleted.
function demoInvite(req, res, me, b){
  const role = b.role ? roleOf(b.role) : "technician", name = U.cleanText(b.name, 80) || "Teammate";
  const pay = r0(role) ? null : cleanPay(b.payRate); if(pay === undefined) return U.fail(req, res, 400, "bad_request", "Enter pay between $0 and $500 an hour, or leave it empty.");
  const sites = inviteSites(me.company_id, b.sites, role); if(sites === undefined) return U.fail(req, res, 400, "bad_request", "One of those locations doesn't exist.");
  const out = Q.tx(() => {
    if(Q.get("SELECT COUNT(*) AS n FROM memberships WHERE company_id = ?", me.company_id).n >= 10) return { status: 409, code: "team_full", message: "The demo holds up to 10 people. In your own account you can add up to 50." };
    const id = A.newId(), at = A.now();
    Q.run("INSERT INTO users(id, company_id, email, name, created_at) VALUES (?, NULL, ?, ?, ?)", id, `team-${crypto.randomBytes(8).toString("hex")}@demo.invalid`, name, at);
    Q.run("INSERT INTO memberships(user_id, company_id, role, sites, pay_rate, created_at) VALUES (?, ?, ?, ?, ?, ?)", id, me.company_id, role, sites, pay, at);
    return {};
  });
  if(out.status) return U.fail(req, res, out.status, out.code, out.message);
  U.send(req, res, 200, { link: null, demo: true, users: teamList(me.company_id, { pay: true, lastLogin: true }) });
}
// locations picked when adding someone (optional): "" for every location, a JSON list, or undefined if one isn't real
function inviteSites(companyId, list, role){
  if(!Array.isArray(list) || roleOf(role) === "admin") return "";
  const real = new Set(Q.all("SELECT id FROM docs WHERE company_id = ? AND coll = 'sites'", companyId).map(r => r.id));
  list = [...new Set(list.map(String))];
  if(list.some(x => !real.has(x))) return undefined;
  return list.length && list.length < real.size ? JSON.stringify(list) : "";
}
async function teamRole(req, res, me){
  if(me.role !== "admin") return U.fail(req, res, 403, "forbidden", "Only the Administrator can change roles.");
  const b = await U.readJson(req, 10000);
  const role = roleOf(b.role), id = String(b.userId || "");
  if(!ROLES.includes(role) || !b.role) return U.fail(req, res, 400, "bad_request", "Pick a role.");
  if(id === me.user_id) return U.fail(req, res, 400, "self", "You can't change your own role.");
  if(!memberOf(id, me.company_id)) return U.fail(req, res, 404, "not_found");
  Q.run((r0(role) ? "UPDATE memberships SET role = ?, pay_rate = NULL" + (role === "admin" ? ", sites = ''" : "") : "UPDATE memberships SET role = ?") + " WHERE user_id = ? AND company_id = ?", role, id, me.company_id);
  U.send(req, res, 200, { users: teamList(me.company_id, { pay: true, lastLogin: true }) });
}
async function teamSites(req, res, me){
  if(me.role !== "admin") return U.fail(req, res, 403, "forbidden", "Only the Administrator can change who sees which locations.");
  const b = await U.readJson(req, 10000);
  const id = String(b.userId || "");
  const u = memberOf(id, me.company_id);
  if(!u) return U.fail(req, res, 404, "not_found");
  if(roleOf(u.role) === "admin") return U.fail(req, res, 400, "bad_request", "The Administrator always sees every location.");
  const real = new Set(Q.all("SELECT id FROM docs WHERE company_id = ? AND coll = 'sites'", me.company_id).map(r => r.id));
  const list = [...new Set((Array.isArray(b.sites) ? b.sites : []).map(String))];
  if(list.some(x => !real.has(x))) return U.fail(req, res, 400, "bad_request", "One of those locations doesn't exist.");
  Q.run("UPDATE memberships SET sites = ? WHERE user_id = ? AND company_id = ?", list.length && list.length < real.size ? JSON.stringify(list) : "", id, me.company_id);
  closeStreams((cid, e) => cid === me.company_id && e.userId === id);   // their live connection reconnects with the new limits
  U.send(req, res, 200, { users: teamList(me.company_id, { pay: true, lastLogin: true }) });
}
async function teamLink(req, res, me){
  if(me.role !== "admin") return U.fail(req, res, 403, "forbidden", "Only the Administrator can do this.");
  if(D.isDemo(me.company_id)) return U.fail(req, res, 403, "demo", "That works in your own account.");
  const b = await U.readJson(req, 10000);
  // a password reset covers every account the person belongs to: they have one password
  const u = memberOf(String(b.userId || ""), me.company_id);
  if(!u) return U.fail(req, res, 404, "not_found");
  U.send(req, res, 200, { link: linkUrl(req, L.create(u.pw_hash ? "reset" : "setup", u.user_id)) });
}
async function teamRemove(req, res, me){
  if(me.role !== "admin") return U.fail(req, res, 403, "forbidden", "Only the Administrator can remove people.");
  const b = await U.readJson(req, 10000);
  const id = String(b.userId || "");
  if(id === me.user_id) return U.fail(req, res, 400, "self", "You can't remove yourself.");
  if(!memberOf(id, me.company_id)) return U.fail(req, res, 404, "not_found");
  Q.tx(() => {
    Q.run("DELETE FROM memberships WHERE user_id = ? AND company_id = ?", id, me.company_id);
    dropIfNoAccounts([id]);
  });
  closeStreams((cid, e) => cid === me.company_id && e.userId === id);   // their open screens of this account stop getting its changes
  U.send(req, res, 200, { users: teamList(me.company_id, { pay: true, lastLogin: true }) });
}
// People left in no account are deleted, with their sign-ins and links (never the BuildKeep owner). Anyone still in another
// account keeps their sign-in; a device that was working in a removed account moves to another one on its next request.
function dropIfNoAccounts(ids){
  for(const id of ids) Q.run("DELETE FROM users WHERE id = ? AND is_super = 0 AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = users.id)", id);
}

// ---------- your console ----------
const TRIAL_DAYS = 14;
// the last day of a free trial that starts today (UTC), as YYYY-MM-DD
const trialEnd = () => new Date(Date.now() + TRIAL_DAYS * 86400000).toISOString().slice(0, 10);
function overview(){
  const cfg = AI.config(), now = new Date(), since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const companies = Q.all(`SELECT c.*,
      (SELECT COUNT(*) FROM memberships m WHERE m.company_id = c.id) AS users,
      (SELECT COUNT(*) FROM docs d WHERE d.company_id = c.id AND d.coll = 'equipment' AND COALESCE(json_extract(d.data, '$.kind'), '') <> 'vehicle') AS equipment,
      (SELECT COUNT(*) FROM docs d WHERE d.company_id = c.id AND d.coll = 'equipment' AND json_extract(d.data, '$.kind') = 'vehicle') AS vehicles,
      (SELECT COUNT(*) FROM docs d WHERE d.company_id = c.id AND d.coll = 'sites') AS sites,
      (SELECT MAX(updated_at) FROM docs d WHERE d.company_id = c.id) AS last_change,
      (SELECT u.id FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.company_id = c.id AND m.role = 'admin' ORDER BY m.created_at LIMIT 1) AS admin_id,
      (SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.company_id = c.id AND m.role = 'admin' ORDER BY m.created_at LIMIT 1) AS admin_email,
      (SELECT u.pw_hash IS NULL FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.company_id = c.id AND m.role = 'admin' ORDER BY m.created_at LIMIT 1) AS admin_pending,
      (SELECT COALESCE(SUM(cost), 0) FROM ai_usage a WHERE a.company_id = c.id AND a.at >= ?) AS spent,
      (SELECT COALESCE(SUM(minutes_saved), 0) FROM ai_usage a WHERE a.company_id = c.id AND a.at >= ?) AS minutes
    FROM companies c WHERE c.id NOT LIKE 'demo-%' ORDER BY c.created_at DESC`, since, since);
  const total = Q.get("SELECT COALESCE(SUM(cost), 0) AS s, COUNT(*) AS n FROM ai_usage WHERE at >= ?", since);
  return { companies, warning: STORAGE_WARNING, demos: demoCounts(), ai: { keySet: !!cfg.key, enabled: cfg.enabled, model: cfg.main.model, prices: cfg.main, quick: cfg.quick, spent: total.s, calls: total.n, defaultAllowance: cfg.defaultAllowance, problem: aiProblem, lastError: aiLastError, lastOk: aiLastOk } };
}
// Adds a customer with its Administrator (call inside Q.tx). An Administrator email that already has a BuildKeep sign-in
// (for another customer) gets Administrator access to this one as well, and a plain sign-in link: they keep their one password.
function createCustomer(req, c){
  const ex = Q.get("SELECT id, pw_hash FROM users WHERE email = ?", c.email), uid = ex ? ex.id : A.newId(), at = A.now();
  Q.run("INSERT INTO companies(id, name, ai_mode, ai_allowance, labor_rate, notes, max_sites, trial_until, stripe_session, stripe_customer, stripe_subscription, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    c.id, c.name, c.aiMode === "off" ? "off" : "on", c.allowance, c.rate, U.cleanText(c.notes, 500), c.maxSites, c.trial ? trialEnd() : null, c.stripeSession || null, c.stripeCustomer || null, c.stripeSubscription || null, at);
  if(!ex) Q.run("INSERT INTO users(id, company_id, email, name, created_at) VALUES (?, NULL, ?, ?, ?)", uid, c.email, U.cleanText(c.adminName, 80), at);
  Q.run("INSERT INTO memberships(user_id, company_id, role, created_at) VALUES (?, ?, 'admin', ?)", uid, c.id, at);
  return { existing: !!(ex && ex.pw_hash), link: ex && ex.pw_hash ? signInUrl(req) : linkUrl(req, L.create("setup", uid)) };
}

// ---------- online signup: Stripe sends the customer to /welcome after checkout ----------
// The page posts the checkout's id here. BuildKeep reads that checkout from Stripe, and the first time opens the
// customer's account (plan size, AI allowance and free trial set from what they bought). The Administrator gets a link
// to set their password; once it's set, the page just points them to sign in.
const welcomeLimit = U.limiter(20, 60 * 60 * 1000);
const PLANS = {   // the tier on each Stripe payment link: what the Master Console shows and the AI allowance in dollars
  home: { label: "Homes, up to 5,000 sq ft · $5/mo", ai: 1 }, s10k: { label: "Up to 10,000 sq ft · $12/mo", ai: 3 },
  s25k: { label: "10,001 to 25,000 sq ft · $19/mo", ai: 5 }, s50k: { label: "25,001 to 50,000 sq ft · $35/mo", ai: 6 },
  s100k: { label: "50,001 to 100,000 sq ft · $49/mo", ai: 8 }, s150k: { label: "100,001 to 150,000 sq ft · $75/mo", ai: 10 },
  s250k: { label: "150,001 to 250,000 sq ft · $99/mo", ai: 10 }
};
const WELCOME_DAYS = 30;   // how long after checkout the page still opens the account or hands out a setup link
// a checkout that couldn't open an account is sent to you once, so you can add the customer by hand
const alertedSessions = new Set();
function alertStuck(sid, why){
  if(alertedSessions.has(sid)) return;
  alertedSessions.add(sid);
  AL.send("Signup needs you", `Someone finished checkout, but BuildKeep couldn't open their account: ${why}. Find them in Stripe (checkout ${sid}) and add them in the Master Console.`, { tags: ["warning"], click: "https://dashboard.stripe.com/payments" });
}
// Opens the customer's account from a finished Stripe checkout, once. Both ways in use it: the welcome page the buyer
// lands on, and Stripe's checkout.session.completed webhook (for a buyer who closes the tab before the page loads).
// Whichever comes first makes the account; the stripe_session check inside the transaction, and its unique index, mean
// the other finds it there and makes nothing. s is the checkout (its subscription expanded when BuildKeep could read it).
// Returns true if this call made the account.
function openFromCheckout(req, s, sid){
  const cd = s.customer_details || {}, email = U.cleanEmail(cd.email);
  const plan = PLANS[(s.metadata || {}).tier] || null, sub = s.subscription && typeof s.subscription === "object" ? s.subscription : null;
  const name = U.cleanText(cd.business_name || cd.name || email.split("@")[0], 80) || "New customer";
  const customer = typeof s.customer === "string" ? s.customer : s.customer && s.customer.id;
  const notes = ["Signed up online " + A.now().slice(0, 10), plan ? plan.label : "", cd.phone || "", customer || ""].filter(Boolean).join(" · ");
  // on a free trial: the subscription says so; if Stripe couldn't be asked, a $0 subscription checkout is one
  const trial = sub ? sub.status === "trialing" : s.mode === "subscription" && Number(s.amount_total) === 0;
  const opts = { id: A.newId(), name, email, adminName: cd.individual_name || cd.name || "", allowance: plan ? plan.ai : AI.config().defaultAllowance, rate: 19,
    maxSites: 1, aiMode: "on", trial, notes, stripeSession: sid, stripeCustomer: customer || null,
    stripeSubscription: sub ? sub.id : typeof s.subscription === "string" ? s.subscription : null };
  let made = false;
  try{ Q.tx(() => { if(!Q.get("SELECT 1 AS x FROM companies WHERE stripe_session = ?", sid)){ createCustomer(req, opts); made = true; } }); }
  catch(e){ made = false; if(!Q.get("SELECT 1 AS x FROM companies WHERE stripe_session = ?", sid)) throw e; }   // both ways at once: one account
  if(made){
    console.log(`[buildkeep] Online signup: ${name} (${plan ? plan.label : "unknown plan"})`);
    const trialEnds = trial ? new Date(Date.now() + TRIAL_DAYS * 86400000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Chicago" }) : "";
    AL.send(trial ? "New free trial: " + name : "New customer: " + name,
      [name + " · " + (plan ? plan.label : "Plan not recognized"), email + (cd.phone ? " · " + cd.phone : ""),
        trial ? "Trial ends " + trialEnds + "; their first payment ends it in BuildKeep by itself." : "Paid now.",
        "They set their password from the page they land on after paying. If their card in the Master Console still says they haven't, send them the setup link from there."].join("\n"),
      { tags: ["tada"], click: publicUrl(req) + "/admin" });
  }
  return made;
}
// a checkout BuildKeep can open an account from: finished, a subscription, with an email address
const checkoutOk = s => !!s && s.status === "complete" && s.mode === "subscription" && U.validEmail(U.cleanEmail((s.customer_details || {}).email));
async function welcome(req, res){
  if(!welcomeLimit("ip:" + U.clientIp(req))) return U.fail(req, res, 429, "rate_limited", "Too many tries. Wait a while, then try again.");
  const b = await U.readJson(req, 10000);
  const sid = String(b.sessionId || "");
  if(!/^cs_(live|test)_[A-Za-z0-9]{10,200}$/.test(sid)) return U.fail(req, res, 400, "bad_request", "This page needs the link from your checkout.");
  const done = Q.get("SELECT id, name, trial_until, created_at FROM companies WHERE stripe_session = ?", sid);
  if(done) return U.send(req, res, 200, welcomeReply(req, done));
  if(!ST.configured()){ alertStuck(sid, "the Stripe key isn't set in Render"); return U.fail(req, res, 503, "not_ready", "Online setup isn't turned on yet."); }
  let s;
  try{ s = await ST.checkoutSession(sid); }
  catch(e){ console.warn("[buildkeep] Couldn't read a Stripe checkout: " + e.message); alertStuck(sid, "Stripe couldn't be reached (" + e.message.slice(0, 80) + ")"); return U.fail(req, res, 502, "stripe_unreachable", "We couldn't reach our payment provider. Refresh this page in a minute."); }
  if(!s) return U.fail(req, res, 404, "not_found", "We couldn't find that checkout.");
  if(s.status !== "complete" || s.mode !== "subscription") return U.fail(req, res, 409, "not_complete", "That checkout isn't finished.");
  if(Date.now() / 1000 - Number(s.created) > WELCOME_DAYS * 86400) return U.fail(req, res, 410, "too_old", "That checkout is too old to open an account from here.");
  if(!U.validEmail(U.cleanEmail((s.customer_details || {}).email))) return U.fail(req, res, 409, "no_email", "That checkout has no email address.");
  openFromCheckout(req, s, sid);
  return U.send(req, res, 200, welcomeReply(req, Q.get("SELECT id, name, trial_until, created_at FROM companies WHERE stripe_session = ?", sid)));
}
// ---------- free signup: anyone can open an account ----------
// Free accounts have everything except AI (which costs the server's owner money; turn it on per customer in the console).
// Emails that already have a sign-in are refused, so nobody can get a link into someone else's account.
const signupLimit = U.limiter(5, 60 * 60 * 1000);
const FREE_NOTE = "Free signup";
const FREE_MAX_SITES = 10, FREE_PER_DAY = 50;   // the daily cap keeps a flood of signups from filling the disk
async function signup(req, res){
  const b = await U.readJson(req, 2000);
  const name = U.cleanText(b.company, 80), adminName = U.cleanText(b.name, 80), email = U.cleanEmail(b.email);
  if(!name || !adminName) return U.fail(req, res, 400, "bad_request", "Enter your name and your business or building name.");
  if(!U.validEmail(email)) return U.fail(req, res, 400, "bad_request", "Enter a valid email address.");
  if(!signupLimit("ip:" + U.clientIp(req))) return U.fail(req, res, 429, "rate_limited", "Too many tries. Wait a while, then try again.");
  if(Q.get("SELECT 1 AS x FROM users WHERE email = ?", email)) return U.fail(req, res, 409, "exists", "That email already has a BuildKeep account. Sign in instead.");
  const dayAgo = new Date(Date.now() - 86400000).toISOString();
  if(Q.get("SELECT COUNT(*) AS n FROM companies WHERE notes LIKE ? AND created_at >= ?", FREE_NOTE + "%", dayAgo).n >= FREE_PER_DAY) return U.fail(req, res, 503, "busy", "We've had a lot of signups today. Try again tomorrow.");
  const id = A.newId();
  const out = Q.tx(() => {
    const made = createCustomer(req, { id, name, email, adminName, allowance: 0, rate: 19, maxSites: FREE_MAX_SITES, aiMode: "off", trial: false, notes: FREE_NOTE + " " + A.now().slice(0, 10) });
    Q.run("UPDATE companies SET ai_allowed = 0 WHERE id = ?", id);
    return made;
  });
  console.log("[buildkeep] Free signup: " + name);
  AL.send("New free account: " + name, adminName + " · " + email, { tags: ["tada"], click: publicUrl(req) + "/admin" });
  return U.send(req, res, 200, { ok: true, link: out.link });
}

// ---------- Stripe webhook: billing changes after signup ----------
// Stripe posts events here (set the endpoint up in Stripe and its signing secret in STRIPE_WEBHOOK_SECRET). Events are
// matched to a customer by their Stripe customer id (saved at online signup, or entered in the Master Console); events
// for anyone else are ignored. Each event is handled once, however often Stripe resends it.
//   invoice.paid (more than $0)     the trial ends; a pause that a Stripe event made is lifted; the billing note clears
//   invoice.payment_failed          a "payment failed" note on the customer's card, and an alert to you
//   subscription deleted/canceled   the account is paused, with a note, and an alert to you
//   subscription updated            a scheduled cancellation gets a note and an alert; past due gets a note
const billDay = sec => new Date((Number(sec) || Date.now() / 1000) * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Chicago" });
const money = cents => "$" + (Number(cents || 0) / 100).toFixed(2).replace(/\.00$/, "");
function stripeEvent(ev){
  const o = (ev.data && ev.data.object) || {}, alerts = [];
  const cust = typeof o.customer === "string" ? o.customer : o.customer && o.customer.id;
  const sub = ev.type.startsWith("customer.subscription.") ? o.id : (typeof o.subscription === "string" ? o.subscription : "") || (o.parent && o.parent.subscription_details && o.parent.subscription_details.subscription) || "";
  const c = (cust && Q.get("SELECT * FROM companies WHERE stripe_customer = ?", cust)) || (sub && Q.get("SELECT * FROM companies WHERE stripe_subscription = ?", sub));
  if(!c) return { handled: false, alerts };
  const set = (fields) => { const k = Object.keys(fields); Q.run(`UPDATE companies SET ${k.map(x => x + " = ?").join(", ")} WHERE id = ?`, ...k.map(x => fields[x]), c.id); };
  const pause = note => {
    set({ status: "suspended", billing_paused: c.status === "active" ? 1 : c.billing_paused, billing_note: note });
    alerts.push(["Canceled: " + c.name, `${note}. BuildKeep paused the account. Their records stay until you delete the customer.`, "warning"]);
  };
  if(ev.type === "invoice.paid"){
    if(Number(o.amount_paid) > 0){
      const endedTrial = !!c.trial_until, resume = c.billing_paused && c.status !== "active";
      set({ trial_until: null, billing_note: "", ...(resume ? { status: "active", billing_paused: 0 } : {}) });
      if(endedTrial) alerts.push(["Paid: " + c.name, `First payment of ${money(o.amount_paid)} went through, so BuildKeep ended their free trial. Downloads and AI are open.`, "moneybag"]);
      else if(resume) alerts.push(["Paid again: " + c.name, `A payment of ${money(o.amount_paid)} went through, so BuildKeep turned the account back on.`, "moneybag"]);
    }
  }else if(ev.type === "invoice.payment_failed"){
    const note = `Payment of ${money(o.amount_due)} failed ${billDay(ev.created)}`;
    set({ billing_note: note });
    alerts.push(["Payment failed: " + c.name, `${note}. Stripe will retry. If it keeps failing, Stripe cancels the subscription and BuildKeep pauses the account.`, "warning"]);
  }else if(ev.type === "customer.subscription.deleted"){
    if(c.status !== "suspended" || !/^Subscription canceled/.test(c.billing_note)) pause(`Subscription canceled ${billDay(o.ended_at || o.canceled_at || ev.created)}`);
  }else if(ev.type === "customer.subscription.updated"){
    if(["canceled", "unpaid", "incomplete_expired"].includes(o.status)){
      if(c.status !== "suspended" || !/^Subscription (canceled|unpaid)/.test(c.billing_note)) pause(`Subscription ${o.status === "unpaid" ? "unpaid" : "canceled"} ${billDay(o.canceled_at || ev.created)}`);
    }else if(o.cancel_at_period_end || o.cancel_at){
      const note = `Cancels ${billDay(o.cancel_at || o.current_period_end || (o.items && o.items.data && o.items.data[0] && o.items.data[0].current_period_end))}`;
      if(c.billing_note !== note){ set({ billing_note: note }); alerts.push(["Cancellation: " + c.name, `${note}${o.status === "trialing" ? ", at the end of their free trial" : ""}. They keep access until then.`, "warning"]); }
    }else if(o.status === "past_due"){
      if(!/^Payment/.test(c.billing_note)) set({ billing_note: "Payment past due" });
    }else if(["active", "trialing"].includes(o.status) && /^Cancels /.test(c.billing_note)){
      set({ billing_note: "" });   // they took the cancellation back
    }
  }else return { handled: false, alerts };
  return { handled: true, company: c.id, alerts };
}
async function stripeWebhook(req, res){
  const secret = String(process.env.STRIPE_WEBHOOK_SECRET || "").trim();
  if(!secret) return U.fail(req, res, 503, "not_configured", "Stripe webhooks aren't set up.");
  const raw = (await U.readBody(req, 1024 * 1024)).toString("utf8");
  if(!ST.verifySignature(raw, req.headers["stripe-signature"], secret)) return U.fail(req, res, 400, "bad_signature", "The Stripe signature didn't match.");
  let ev; try{ ev = JSON.parse(raw); }catch(e){ return U.fail(req, res, 400, "bad_json"); }
  if(!ev || typeof ev.id !== "string" || typeof ev.type !== "string") return U.fail(req, res, 400, "bad_request");
  if(ev.type === "checkout.session.completed") return stripeCheckoutEvent(req, res, ev);
  let out = { duplicate: true, handled: false, alerts: [] };
  Q.tx(() => {
    if(Q.get("SELECT 1 AS x FROM stripe_events WHERE id = ?", ev.id)) return;
    Q.run("INSERT INTO stripe_events(id, type, at) VALUES (?, ?, ?)", ev.id, ev.type, A.now());
    out = { duplicate: false, ...stripeEvent(ev) };
  });
  if(out.company && Q.get("SELECT status FROM companies WHERE id = ?", out.company).status !== "active") closeStreams(cid => cid === out.company);
  for(const [title, msg, tag] of out.alerts) AL.send(title, msg, { tags: [tag], click: publicUrl(req) + "/admin" });
  if(out.handled) console.log(`[buildkeep] Stripe ${ev.type} for customer ${out.company}`);
  return U.send(req, res, 200, { received: true, duplicate: out.duplicate, handled: out.handled });
}

// checkout.session.completed: open the account if the welcome page hasn't already. The checkout is read again from
// Stripe (as the welcome page does) to see the subscription's trial; if Stripe can't be reached the event is left
// unrecorded and answered 502, so Stripe sends it again later.
async function stripeCheckoutEvent(req, res, ev){
  const seen = () => !!Q.get("SELECT 1 AS x FROM stripe_events WHERE id = ?", ev.id);
  const record = () => Q.run("INSERT OR IGNORE INTO stripe_events(id, type, at) VALUES (?, ?, ?)", ev.id, ev.type, A.now());
  if(seen()) return U.send(req, res, 200, { received: true, duplicate: true, handled: false });
  const o = (ev.data && ev.data.object) || {}, sid = String(o.id || "");
  let made = false, handled = false;
  if(/^cs_(live|test)_[A-Za-z0-9]{10,200}$/.test(sid) && o.mode === "subscription" && !Q.get("SELECT 1 AS x FROM companies WHERE stripe_session = ?", sid)){
    let s = o;
    if(ST.configured()){
      try{ s = (await ST.checkoutSession(sid)) || o; }
      catch(e){ console.warn("[buildkeep] Webhook couldn't read a Stripe checkout: " + e.message); return U.fail(req, res, 502, "stripe_unreachable", "Stripe couldn't be reached; send again."); }
    }
    if(seen()) return U.send(req, res, 200, { received: true, duplicate: true, handled: false });   // the same event, handled while we waited
    if(checkoutOk(s)){ made = openFromCheckout(req, s, sid); handled = true; }
  }else if(Q.get("SELECT 1 AS x FROM companies WHERE stripe_session = ?", sid)) handled = true;   // the welcome page got there first
  record();
  return U.send(req, res, 200, { received: true, duplicate: false, handled, created: made });
}

function welcomeReply(req, c){
  const u = Q.get("SELECT u.id, u.email, u.pw_hash FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.company_id = ? AND m.role = 'admin' ORDER BY m.created_at LIMIT 1", c.id);
  const setup = !!(u && !u.pw_hash && Date.now() - Date.parse(c.created_at) < WELCOME_DAYS * 86400000);
  return { company: c.name, email: u ? u.email : "", trialUntil: c.trial_until || null, kind: setup ? "setup" : "signin", link: setup ? linkUrl(req, L.create("setup", u.id)) : signInUrl(req) };
}

async function admin(req, res, me, url){
  const p = url.pathname, m = req.method;
  if(p === "/api/admin/overview" && m === "GET") return U.send(req, res, 200, overview());
  if(p === "/api/admin/companies" && m === "POST"){
    const b = await U.readJson(req, 10000);
    const name = U.cleanText(b.name, 80), email = U.cleanEmail(b.adminEmail);
    if(!name) return U.fail(req, res, 400, "bad_request", "Enter the business or company name.");
    if(!U.validEmail(email)) return U.fail(req, res, 400, "bad_email", "Enter the Administrator's full email address.");
    const cid = A.newId(), cfg = AI.config();
    const allowance = b.aiAllowance !== undefined && Number(b.aiAllowance) >= 0 ? Number(b.aiAllowance) : cfg.defaultAllowance;
    const rate = b.laborRate !== undefined && Number(b.laborRate) >= 0 ? Number(b.laborRate) : 19;
    const maxSites = b.maxSites === undefined ? 1 : Number(b.maxSites);
    if(!(Number.isInteger(maxSites) && maxSites >= 1 && maxSites <= 500)) return U.fail(req, res, 400, "bad_request", "Locations must be a whole number from 1 to 500.");
    const out = Q.tx(() => createCustomer(req, { id: cid, name, email, adminName: b.adminName, allowance, rate, maxSites, aiMode: b.aiMode, trial: b.trial === true, notes: b.notes }));
    return U.send(req, res, 200, { id: cid, link: out.link, existing: out.existing });
  }
  let mm = p.match(/^\/api\/admin\/companies\/([A-Za-z0-9_-]{1,40})$/);
  if(mm && m === "PUT"){
    const b = await U.readJson(req, 10000);
    const c = companyRow(mm[1]); if(!c) return U.fail(req, res, 404, "not_found");
    const sets = [], args = [];
    if(b.status === "active" || b.status === "suspended"){ sets.push("status = ?"); args.push(b.status); }
    if(typeof b.aiAllowed === "boolean"){ sets.push("ai_allowed = ?"); args.push(b.aiAllowed ? 1 : 0); }
    if(b.aiAllowance !== undefined){ const v = Number(b.aiAllowance); if(!(v >= 0 && v <= 10000)) return U.fail(req, res, 400, "bad_request", "Enter an allowance between $0 and $10,000."); sets.push("ai_allowance = ?"); args.push(Math.round(v * 100) / 100); }
    if(b.name !== undefined){ const n = U.cleanText(b.name, 80); if(n){ sets.push("name = ?"); args.push(n); } }
    if(b.notes !== undefined){ sets.push("notes = ?"); args.push(U.cleanText(b.notes, 500)); }
    if(b.maxSites !== undefined){ const v = Number(b.maxSites); if(!(Number.isInteger(v) && v >= 1 && v <= 500)) return U.fail(req, res, 400, "bad_request", "Locations must be a whole number from 1 to 500."); sets.push("max_sites = ?"); args.push(v); }
    if(typeof b.trial === "boolean"){ sets.push("trial_until = ?"); args.push(b.trial ? trialEnd() : null); }
    if(b.stripeCustomer !== undefined){
      const v = String(b.stripeCustomer || "").trim();
      if(v && !/^cus_[A-Za-z0-9]{6,60}$/.test(v)) return U.fail(req, res, 400, "bad_request", "A Stripe customer ID starts with cus_. Copy it from the customer's page in Stripe.");
      sets.push("stripe_customer = ?"); args.push(v || null);
    }
    if(b.status === "active"){ sets.push("billing_paused = 0"); }
    if(b.billingNote === ""){ sets.push("billing_note = ''"); }
    if(sets.length) Q.run(`UPDATE companies SET ${sets.join(", ")} WHERE id = ?`, ...args, mm[1]);
    if(b.status === "suspended") closeStreams(cid => cid === mm[1]);
    return U.send(req, res, 200, { ok: true });
  }
  // delete a cancelled hotel for good: it must be paused first, and you type its name to confirm
  if(mm && m === "DELETE"){
    const b = await U.readJson(req, 10000);
    const c = companyRow(mm[1]); if(!c) return U.fail(req, res, 404, "not_found");
    if(c.status !== "suspended") return U.fail(req, res, 409, "not_paused", "Pause the customer before deleting it.");
    if(U.cleanText(b.confirm, 80).toLowerCase() !== String(c.name).trim().toLowerCase()) return U.fail(req, res, 400, "confirm_mismatch", "Type the customer's name exactly as shown to delete it.");
    deleteCompany(mm[1]);
    console.log("[buildkeep] Deleted customer " + c.name);
    return U.send(req, res, 200, { ok: true });
  }
  mm = p.match(/^\/api\/admin\/companies\/([A-Za-z0-9_-]{1,40})\/users$/);
  if(mm && m === "GET") return U.send(req, res, 200, { users: teamList(mm[1], { lastLogin: true }) });
  mm = p.match(/^\/api\/admin\/companies\/([A-Za-z0-9_-]{1,40})\/export$/);
  if(mm && m === "GET"){
    const c = companyRow(mm[1]); if(!c) return U.fail(req, res, 404, "not_found");
    const rows = Q.all("SELECT coll, id, data FROM docs WHERE company_id = ?", mm[1]);
    const collections = Object.fromEntries(COLLS.map(k => [k, []]));
    for(const r of rows) if(collections[r.coll]) collections[r.coll].push({ id: r.id, data: JSON.parse(r.data) });
    const slug = c.name.replace(/[^a-z0-9]+/gi, "-").toLowerCase().replace(/^-|-$/g, "") || "company";
    return U.send(req, res, 200, JSON.stringify({ app: "BuildKeep", version: 1, exportedAt: new Date().toISOString(), settings: {}, collections }), {
      "content-type": "application/json; charset=utf-8", "content-disposition": `attachment; filename="buildkeep-${slug}-${new Date().toISOString().slice(0, 10)}.json"` });
  }
  if(p === "/api/admin/link" && m === "POST"){
    const b = await U.readJson(req, 10000);
    const u = Q.get("SELECT id, pw_hash FROM users WHERE id = ?", String(b.userId || ""));
    if(!u) return U.fail(req, res, 404, "not_found");
    return U.send(req, res, 200, { link: linkUrl(req, L.create(u.pw_hash ? "reset" : "setup", u.id)) });
  }
  // send today's backup to R2 now, to check the setup works
  if(p === "/api/admin/backup/offsite" && m === "POST"){
    if(!R2.configured()) return U.fail(req, res, 409, "not_configured", "Off-site backup isn't set up. Add the four R2_ settings in Render.");
    const out = await offsiteBackup(dailyBackup(db, DATA_DIR));
    return out.ok ? U.send(req, res, 200, out) : U.fail(req, res, 502, "upload_failed", out.error);
  }
  if(p === "/api/admin/backup" && m === "GET"){
    const tmp = path.join(DATA_DIR, `download-${Date.now()}.db`);
    try{
      db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      const buf = fs.readFileSync(tmp);
      res.writeHead(200, U.securityHeaders(req, { "content-type": "application/octet-stream", "cache-control": "no-store",
        "content-disposition": `attachment; filename="buildkeep-database-${new Date().toISOString().slice(0, 10)}.db"` }));
      res.end(buf);
    }finally{ fs.rmSync(tmp, { force: true }); }
    return;
  }
  return U.fail(req, res, 404, "not_found");
}

// ---------- live demo (server/demo.js) ----------
// Removes a customer for good: its records, memberships and sign-ins, and people who are in no other account.
// The AI cost totals stay, without who ran them.
function deleteCompany(id){
  closeStreams(cid => cid === id);
  Q.tx(() => {
    const people = Q.all("SELECT user_id FROM memberships WHERE company_id = ?", id).map(x => x.user_id);
    Q.run("UPDATE ai_usage SET user_id = NULL WHERE company_id = ?", id);   // keep the AI cost totals, drop who ran them
    Q.run("UPDATE users SET company_id = NULL WHERE company_id = ?", id);    // the old column would take people in other accounts with it
    Q.run("DELETE FROM companies WHERE id = ?", id);                         // its memberships and records go with it
    dropIfNoAccounts(people);                                                // and people in no other account, with their sign-ins and links
  });
  storageUsed.delete(id);
}
// demos older than a day are deleted (hourly, and before each new one opens)
function cleanDemos(){
  const cutoff = new Date(Date.now() - D.HOURS * 3600 * 1000).toISOString();
  const old = Q.all("SELECT id FROM companies WHERE id LIKE 'demo-%' AND created_at < ?", cutoff);
  for(const c of old) deleteCompany(c.id);
  if(old.length) console.log(`[buildkeep] Removed ${old.length} old demo${old.length === 1 ? "" : "s"}`);
  return old.length;
}
const markDemoUsed = companyId => Q.run("UPDATE demo_starts SET used = 1 WHERE company_id = ? AND used = 0", companyId);
// for your console: demos open now, and how many were opened (and clicked around in) lately
function demoCounts(){
  const ago = d => new Date(Date.now() - d * 86400000).toISOString();
  const span = d => Q.get("SELECT COUNT(*) AS n, COALESCE(SUM(used), 0) AS used FROM demo_starts WHERE at >= ?", ago(d));
  return { live: Q.get("SELECT COUNT(*) AS n FROM companies WHERE id LIKE 'demo-%'").n, today: span(1), week: span(7), month: span(30) };
}
const demoLimit = U.limiter(6, 60 * 60 * 1000);   // demos one network can open in an hour
const demoAlerts = { day: "", n: 0 };              // at most 10 phone alerts a day about demos
async function startDemo(req, res, me){
  await U.readJson(req, 1000);
  if(me && D.isDemo(me.company_id)) return U.send(req, res, 200, { ok: true, next: "/" });   // already in one: back to it
  if(me) return U.fail(req, res, 409, "signed_in", "You're signed in to a BuildKeep account. Sign out first, or open the demo in a private window.");
  if(!demoLimit("ip:" + U.clientIp(req))) return U.fail(req, res, 429, "rate_limited", "You've opened a lot of demos. Wait a while, then try again.");
  cleanDemos();
  if(Q.get("SELECT COUNT(*) AS n FROM companies WHERE id LIKE 'demo-%'").n >= D.MAX_LIVE) return U.fail(req, res, 503, "busy", "The demo is busy right now. Try again in a few minutes.");
  let docs;
  try{ docs = D.sampleDocs(); }catch(e){ console.error("[buildkeep] Demo sample couldn't be read", e); return U.fail(req, res, 503, "not_ready", "The demo isn't available right now."); }
  const cid = D.PREFIX + A.newId(), uid = A.newId(), at = A.now();
  Q.tx(() => {
    Q.run(`INSERT INTO companies(id, name, status, ai_mode, ai_allowed, ai_allowance, labor_rate, notes, max_sites, created_at)
      VALUES (?, 'BuildKeep demo', 'active', 'off', 0, 0, 19, 'Live demo', 3, ?)`, cid, at);
    // no password, so nobody can sign in to it again; the address can never receive mail
    Q.run("INSERT INTO users(id, company_id, email, name, created_at) VALUES (?, NULL, ?, 'Demo visitor', ?)", uid, `demo-${crypto.randomBytes(8).toString("hex")}@demo.invalid`, at);
    Q.run("INSERT INTO memberships(user_id, company_id, role, created_at) VALUES (?, ?, 'admin', ?)", uid, cid, at);
    for(const d of docs) Q.run("INSERT INTO docs(company_id, coll, id, data, updated_at) VALUES (?, ?, ?, ?, ?)", cid, d.coll, d.id, JSON.stringify(d.data), at);
    Q.run("INSERT INTO demo_starts(at, company_id) VALUES (?, ?)", at, cid);
  });
  const t = S.create(uid, 1);
  const day = D.todayCentral();
  if(demoAlerts.day !== day){ demoAlerts.day = day; demoAlerts.n = 0; }
  if(++demoAlerts.n <= 10){
    const c = demoCounts();
    AL.send("Someone opened the demo", `${c.today.n} demo${c.today.n === 1 ? "" : "s"} opened in the last 24 hours, ${c.week.n} this week.${demoAlerts.n === 10 ? " That's the last demo alert today." : ""}`, { tags: ["eyes"], priority: 3, click: publicUrl(req) + "/admin" });
  }
  console.log("[buildkeep] Demo opened");
  U.send(req, res, 200, { ok: true, next: "/" }, { "set-cookie": U.cookie(req, COOKIE, t, 86400) });
}

// ---------- routing ----------
async function api(req, res, url){
  const p = url.pathname, m = req.method;
  // Stripe's server posts here; it proves itself with a signature, not a cookie, so it comes before the checks below
  if(p === "/api/stripe/webhook" && m === "POST") return stripeWebhook(req, res);
  // changes must come from BuildKeep's own pages (blocks other sites posting with your cookie)
  if(m !== "GET" && m !== "HEAD"){
    if(req.headers["x-plantkeep"] !== "1") return U.fail(req, res, 403, "forbidden");
    if(req.headers.origin && !sameOrigin(req, req.headers.origin)) return U.fail(req, res, 403, "forbidden");
  }
  const token = U.parseCookies(req)[COOKIE];
  const me = token ? S.lookup(token) : null;
  if(p === "/api/login" && m === "POST") return login(req, res);
  if(p === "/api/logout" && m === "POST"){
    if(token && token.length <= 200){ const th = A.hashToken(token); closeStreams((cid, e) => e.session === th); }   // this device's live updates stop too
    S.destroy(token);
    if(me && D.isDemo(me.company_id)) deleteCompany(me.company_id);   // leaving the demo throws it away now, not in a day
    return U.send(req, res, 200, { ok: true }, { "set-cookie": U.cookie(req, COOKIE, "", 0) });
  }
  if(p === "/api/link" && m === "GET") return linkInfo(req, res, url);
  if(p === "/api/link" && m === "POST") return linkUse(req, res);
  if(p === "/api/welcome" && m === "POST") return welcome(req, res);
  if(p === "/api/demo" && m === "POST") return startDemo(req, res, me);
  if(p === "/api/signup" && m === "POST") return signup(req, res);
  if(!me) return U.fail(req, res, 401, "signed_out", "Sign in again.");
  if(p === "/api/me" && m === "GET") return meInfo(req, res, me);
  // printable log forms for a building type: for customers, not during a free trial (like the other downloads)
  const fm = p.match(/^\/api\/forms\/([a-z-]{2,30})\.pdf$/);
  if(fm && m === "GET"){
    if(!me.company_id) return U.fail(req, res, 403, "forbidden");
    if(me.trial_until) return U.fail(req, res, 403, "trial", "Downloads open when your plan starts.");
    if(D.isDemo(me.company_id)) return U.fail(req, res, 403, "demo", "Downloads work in your own account.");
    let buf; try{ buf = fs.readFileSync(path.join(FORMS, fm[1] + ".pdf")); }catch(e){ return U.fail(req, res, 404, "not_found"); }
    res.writeHead(200, U.securityHeaders(req, { "content-type": "application/pdf", "cache-control": "private, max-age=3600",
      "content-disposition": `attachment; filename="buildkeep-log-forms-${fm[1]}.pdf"` }));
    return res.end(buf);
  }
  if(p === "/api/password" && m === "POST") return changePassword(req, res, me, token);
  if(p.startsWith("/api/admin/")) return me.is_super ? admin(req, res, me, url) : U.fail(req, res, 403, "forbidden");
  if(p === "/api/switch" && m === "POST") return switchAccount(req, res, me);
  // Every tab in a browser shares one sign-in. The app says which account its screen shows (x-company, or ?company= for live
  // updates), so a tab still showing one account never reads or saves another's records after a switch in another tab.
  const want = String(req.headers["x-company"] || url.searchParams.get("company") || "");
  if(want && want !== me.company_id) return U.fail(req, res, 409, "account_changed", "This device switched to another account. Reload the page.");
  if(!me.company_id) return U.fail(req, res, 403, "no_company", "This sign-in isn't part of a company account.");
  if(me.company_status !== "active") return U.fail(req, res, 403, "suspended", "This account is paused. Contact BuildKeep.");
  if(p === "/api/data" && m === "GET") return getData(req, res, me);
  const d = p.match(/^\/api\/docs\/([a-z]+)\/([^/]+)$/);
  if(d){
    const coll = d[1]; let id; try{ id = decodeURIComponent(d[2]); }catch(e){ id = ""; }
    if(!COLLS.includes(coll) || !ID_RE.test(id)) return U.fail(req, res, 400, "bad_request");
    if(m === "PUT") return putDoc(req, res, me, coll, id);
    if(m === "DELETE") return deleteDoc(req, res, me, coll, id);
  }
  if(p === "/api/events" && m === "GET") return events(req, res, me, url);
  if(p === "/api/ai" && m === "POST") return aiRequest(req, res, me);
  if(p === "/api/company" && m === "PUT") return companySettings(req, res, me);
  if(p === "/api/team" && m === "GET") return team(req, res, me);
  if(p === "/api/team/invite" && m === "POST") return teamInvite(req, res, me);
  if(p === "/api/team/link" && m === "POST") return teamLink(req, res, me);
  if(p === "/api/team/remove" && m === "POST") return teamRemove(req, res, me);
  if(p === "/api/team/role" && m === "POST") return teamRole(req, res, me);
  if(p === "/api/team/pay" && m === "POST") return teamPay(req, res, me);
  if(p === "/api/team/sites" && m === "POST") return teamSites(req, res, me);
  return U.fail(req, res, 404, "not_found");
}

const PAGES = { "/manifest.webmanifest": "manifest.webmanifest", "/sw.js": "sw.js", "/icon-192.png": "icon-192.png", "/icon-512.png": "icon-512.png",
  "/apple-touch-icon.png": "apple-touch-icon.png", "/favicon.png": "icon-192.png", "/robots.txt": "robots.txt", "/privacy": "privacy.html", "/terms": "terms.html", "/custom": "custom.html", "/welcome": "welcome.html", "/home": "landing.html", "/demo": "demo.html", "/signup": "signup.html" };

async function handle(req, res){
  try{
    let url;
    try{ url = new URL(req.url, "http://localhost"); }catch(e){ return U.fail(req, res, 400, "bad_request", "That address isn't valid."); }   // e.g. "//x:99999/"
    const p = url.pathname;
    if(p.startsWith("/api/")) return await api(req, res, url);
    if(req.method !== "GET" && req.method !== "HEAD") return U.fail(req, res, 405, "method_not_allowed");
    if(p === "/healthz") return U.send(req, res, 200, "ok");
    if(PAGES[p]) return serveFile(req, res, PAGES[p]);
    if(/^\/img\/[a-z0-9-]+\.(webp|png)$/.test(p)) return serveFile(req, res, p.slice(1), 200, /^[0-9a-f]{8}$/.test(url.searchParams.get("v") || ""));   // the home page's screenshots
    const token = U.parseCookies(req)[COOKIE];
    const me = token ? S.lookup(token) : null;
    if(p === "/login") return me && !url.searchParams.get("t") ? redirect(req, res, me.company_id && !me.is_super ? "/" : "/admin") : serveFile(req, res, "login.html");
    if(p === "/admin") return me && me.is_super ? serveFile(req, res, "admin.html") : redirect(req, res, "/login?next=/admin");
    if(p === "/" || p === "/index.html"){
      if(!me) return serveFile(req, res, "landing.html");   // signed out: the BuildKeep home page
      if(!me.company_id) return redirect(req, res, "/admin");
      return serveFile(req, res, "app.html");
    }
    return U.fail(req, res, 404, "not_found", "Page not found.");
  }catch(e){
    if(!(e && e.status)) console.error("[buildkeep]", e);
    if(res.headersSent){ try{ res.end(); }catch(x){} return; }
    if(e && e.status) return U.fail(req, res, e.status, e.code || "bad_request");
    U.fail(req, res, 500, "server_error", "Something went wrong on the server.");
  }
}

// ---------- start ----------
// handle() never lets an error escape; this catch is the last guard so one bad request can't stop the server
const server = http.createServer((req, res) => {
  handle(req, res).catch(e => {
    console.error("[buildkeep]", e);
    try{ if(!res.headersSent) U.fail(req, res, 500, "server_error", "Something went wrong on the server."); else res.end(); }catch(x){ try{ res.destroy(); }catch(y){} }
  });
});
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
// can't listen (the port is taken, say): stop, so the host restarts it, rather than run without serving anyone
server.on("error", e => { console.error("[buildkeep] server error", e); process.exit(1); });
// the owner account is ready before the first request comes in
ensureOwner().catch(e => console.error("[buildkeep] owner account", e))
  .then(() => server.listen(PORT, () => console.log(`[buildkeep] listening on port ${PORT}, data in ${DATA_DIR}`)));

function housekeeping(){
  try{ S.purge(); }catch(e){ console.error("[buildkeep] purge", e); }
  try{ cleanDemos(); }catch(e){ console.error("[buildkeep] demo cleanup", e); }
  let file = null;
  try{ file = dailyBackup(db, DATA_DIR); }catch(e){ console.error("[buildkeep] backup failed", e); }
  if(file && R2.configured() && !fs.existsSync(file + ".offsite")) offsiteBackup(file).catch(() => {});
}
// Copies the day's backup to Cloudflare R2 (if set up), once; a marker file next to it records that it went.
// A failure is logged and sent to you as an alert at most once a day; the next housekeeping run (every 6 hours) tries again.
let offsiteAlertDay = "";
async function offsiteBackup(file){
  try{
    const out = await R2.upload(file);
    fs.writeFileSync(file + ".offsite", new Date().toISOString());
    console.log(`[buildkeep] Off-site backup saved: ${out.key}${out.deleted.length ? `, removed ${out.deleted.length} older than ${R2.KEEP_DAYS} days` : ""}`);
    return { ok: true, ...out };
  }catch(e){
    console.error("[buildkeep] Off-site backup failed: " + e.message);
    const day = new Date().toISOString().slice(0, 10);
    if(offsiteAlertDay !== day){ offsiteAlertDay = day; AL.send("Backup upload failed", `Today's database backup couldn't be copied to Cloudflare R2: ${e.message}. The copy on the server is fine; BuildKeep tries again in 6 hours.`, { tags: ["warning"] }); }
    return { ok: false, error: e.message };
  }
}
setTimeout(housekeeping, 5000).unref();
setInterval(() => { try{ cleanDemos(); }catch(e){ console.error("[buildkeep] demo cleanup", e); } }, 3600 * 1000).unref();
setInterval(housekeeping, 6 * 3600 * 1000).unref();

function shutdown(){
  console.log("[buildkeep] shutting down");
  closeStreams(() => true);
  server.close(() => { try{ db.close(); }catch(e){} process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

module.exports = { server };
