"use strict";

const TRUST_PROXY = process.env.TRUST_PROXY !== "0";   // Render and similar hosts sit in front of the app

const isHttps = req => (TRUST_PROXY && String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https") || !!(req.socket && req.socket.encrypted);
// The host's proxy adds the address it saw to the END of X-Forwarded-For. Anything before it came from the browser and can be made up.
const proxyIp = req => (TRUST_PROXY && String(req.headers["x-forwarded-for"] || "").split(",").map(s => s.trim()).filter(Boolean).pop()) || (req.socket && req.socket.remoteAddress) || "?";

// Behind Cloudflare that address is one of Cloudflare's servers, shared by many visitors. Cloudflare puts the visitor's own
// address in CF-Connecting-IP (replacing anything the browser sent), so that header is used, but only when the request
// really came from a Cloudflare address (https://www.cloudflare.com/ips/): the site can also be reached directly on
// onrender.com, where anyone could send the header. TRUST_CF_HEADER=1 trusts it always (only if direct access is blocked).
const CF_V4 = ["173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20",
  "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22"];
const CF_V6 = ["2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32"];
function v4(ip){
  const p = String(ip).split(".");
  if(p.length !== 4 || !p.every(x => /^\d{1,3}$/.test(x) && Number(x) <= 255)) return null;
  return p.reduce((a, x) => a * 256 + Number(x), 0);
}
function v6(ip){
  let s = String(ip).toLowerCase(); if(!/^[0-9a-f:.]+$/.test(s) || !s.includes(":")) return null;
  const dot = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);   // ::ffff:1.2.3.4
  if(dot){ const n = v4(dot[2]); if(n === null) return null; s = dot[1] + (n >>> 16).toString(16) + ":" + (n & 0xffff).toString(16); }
  const halves = s.split("::"); if(halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [], tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const parts = [...head, ...Array(Math.max(0, fill)).fill("0"), ...tail];
  if(parts.length !== 8 || !parts.every(x => /^[0-9a-f]{1,4}$/.test(x))) return null;
  return parts.reduce((a, x) => (a << 16n) + BigInt(parseInt(x, 16)), 0n);
}
const inV4 = (n, cidr) => { const [b, l] = cidr.split("/"); const m = Number(l) ? (0xffffffff << (32 - Number(l))) >>> 0 : 0; return ((n & m) >>> 0) === ((v4(b) & m) >>> 0); };
const inV6 = (n, cidr) => { const [b, l] = cidr.split("/"); const sh = 128n - BigInt(l); return (n >> sh) === (v6(b) >> sh); };
function isCloudflare(ip){
  const s = String(ip || "").replace(/^::ffff:(?=\d+\.)/i, "");
  const a = v4(s); if(a !== null) return CF_V4.some(c => inV4(a, c));
  const b = v6(s); return b !== null && CF_V6.some(c => inV6(b, c));
}
const validIp = s => v4(s) !== null || v6(s) !== null;
let cfWarned = false;
function clientIp(req){
  const hop = proxyIp(req), cf = String(req.headers["cf-connecting-ip"] || "").trim();
  if(!TRUST_PROXY || !cf || !validIp(cf)) return hop;
  if(process.env.TRUST_CF_HEADER === "1" || isCloudflare(hop)) return cf;
  if(!cfWarned){ cfWarned = true; console.warn(`[buildkeep] Ignoring CF-Connecting-IP: the request came from ${hop}, which isn't a Cloudflare address.`); }
  return hop;
}

// The pages use inline scripts and styles; everything a person types is escaped before it's shown.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net",   // jsdelivr and wasm: the on-device plate reader
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob:",
  "connect-src 'self' data: https://cdn.jsdelivr.net",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'"
].join("; ");
// public marketing pages only (home, terms, privacy): also allows the Google Ads tag. The app and console keep the strict policy.
const G = "https://www.googletagmanager.com https://*.googletagmanager.com https://www.google.com https://*.google.com https://googleads.g.doubleclick.net https://*.doubleclick.net https://www.googleadservices.com https://*.google-analytics.com";
const CSP_MARKETING = CSP
  .replace("script-src 'self' 'unsafe-inline'", "script-src 'self' 'unsafe-inline' " + G)
  .replace("img-src 'self' data: blob:", "img-src 'self' data: blob: " + G)
  .replace("connect-src 'self'", "connect-src 'self' " + G) + "; frame-src https://td.doubleclick.net https://www.googletagmanager.com";

function securityHeaders(req, extra = {}){
  const h = {
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
    "permissions-policy": "geolocation=(), microphone=(), payment=(), usb=()",
    ...extra
  };
  if(isHttps(req)) h["strict-transport-security"] = "max-age=31536000; includeSubDomains";
  return h;
}

const zlib = require("node:zlib");
const acceptsGzip = req => /\bgzip\b/.test(String(req.headers["accept-encoding"] || ""));
const GZIP_ASYNC_MIN = 64 * 1024;   // bigger than this is compressed off the main thread, so one big download doesn't stall everyone else
function send(req, res, status, body, headers = {}){
  const isObj = body !== null && typeof body === "object" && !Buffer.isBuffer(body);
  let payload = isObj ? JSON.stringify(body) : body == null ? "" : body;
  const h = { "content-type": isObj ? "application/json; charset=utf-8" : "text/plain; charset=utf-8", "cache-control": "no-store", ...headers };
  // big answers (a hotel's records, a backup) go compressed
  if(typeof payload === "string" && payload.length > 2048 && acceptsGzip(req)){
    if(payload.length >= GZIP_ASYNC_MIN){
      zlib.gzip(payload, (err, gz) => {
        if(res.headersSent || res.destroyed) return;   // the person left, or something else already answered
        try{
          if(!err){ h["content-encoding"] = "gzip"; h.vary = "accept-encoding"; }
          res.writeHead(status, securityHeaders(req, h));
          res.end(err ? payload : gz);
        }catch(e){ console.error("[buildkeep] sending a response failed", e); try{ res.destroy(); }catch(x){} }   // never left hanging
      });
      return;
    }
    payload = zlib.gzipSync(payload); h["content-encoding"] = "gzip"; h.vary = "accept-encoding";
  }
  res.writeHead(status, securityHeaders(req, h));
  res.end(payload);
}
const fail = (req, res, status, code, message) => send(req, res, status, { code, message: message || code });

function readBody(req, limit){
  return new Promise((resolve, reject) => {
    let size = 0; const parts = [];
    req.on("data", c => {
      size += c.length;
      if(size > limit){ reject({ status: 413, code: "too_large" }); req.destroy(); return; }
      parts.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", () => reject({ status: 400, code: "bad_request" }));
  });
}
async function readJson(req, limit = 1024 * 1024){
  const buf = await readBody(req, limit);
  if(!buf.length) return {};
  try{ const v = JSON.parse(buf.toString("utf8")); if(v && typeof v === "object") return v; }catch(e){}
  throw { status: 400, code: "bad_json" };
}

function parseCookies(req){
  const out = {};
  for(const part of String(req.headers.cookie || "").split(";")){
    const i = part.indexOf("="); if(i < 0) continue;
    const k = part.slice(0, i).trim(); if(!k) continue;
    try{ out[k] = decodeURIComponent(part.slice(i + 1).trim()); }catch(e){ out[k] = part.slice(i + 1).trim(); }
  }
  return out;
}
function cookie(req, name, value, maxAgeSec){
  return [`${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAgeSec}`, isHttps(req) ? "Secure" : ""].filter(Boolean).join("; ");
}

// small in-memory limiter: at most `max` hits per `windowMs` for a key.
// limit(key) counts a hit and says whether it's allowed; limit.blocked(key) only looks; limit.hit(key) only counts;
// limit.undo(key) takes one hit back (a try counted up front that turned out fine).
function limiter(max, windowMs){
  const hits = new Map();
  setInterval(() => { const t = Date.now(); for(const [k, v] of hits) if(v.reset < t) hits.delete(k); }, Math.min(windowMs, 60000)).unref();
  const entry = key => {
    const t = Date.now(); let v = hits.get(key);
    if(!v || v.reset < t){ v = { n: 0, reset: t + windowMs }; hits.set(key, v); }
    return v;
  };
  const limit = key => { const v = entry(key); v.n++; return v.n <= max; };
  limit.blocked = key => entry(key).n >= max;
  limit.hit = key => { entry(key).n++; };
  limit.undo = key => { const v = hits.get(key); if(v && v.n > 0) v.n--; };
  return limit;
}

const cleanEmail = e => String(e || "").trim().toLowerCase().slice(0, 200);
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
const cleanText = (s, n) => String(s == null ? "" : s).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n);

module.exports = { acceptsGzip, isHttps, clientIp, isCloudflare, securityHeaders, send, fail, readBody, readJson, parseCookies, cookie, limiter, cleanEmail, validEmail, cleanText, CSP, CSP_MARKETING };
