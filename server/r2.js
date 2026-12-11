"use strict";
// Off-site copy of the daily database backup in Cloudflare R2, through its S3-compatible API (no SDK: requests are
// signed with AWS Signature Version 4 here). Set R2_ENDPOINT (https://<account id>.r2.cloudflarestorage.com), R2_BUCKET,
// R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY; without all four nothing is uploaded. Copies older than KEEP_DAYS are deleted.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const KEEP_DAYS = 30, PREFIX = "backups/";
const env = k => String(process.env[k] || "").trim();
const cfg = () => ({ endpoint: env("R2_ENDPOINT").replace(/\/+$/, ""), bucket: env("R2_BUCKET"), key: env("R2_ACCESS_KEY_ID"), secret: env("R2_SECRET_ACCESS_KEY") });
const configured = () => { const c = cfg(); return !!(c.endpoint && c.bucket && c.key && c.secret); };

const sha256 = b => crypto.createHash("sha256").update(b).digest("hex");
const hmac = (k, s) => crypto.createHmac("sha256", k).update(s, "utf8").digest();
const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());

// AWS Signature Version 4: the Authorization header for one request. headers are the extra headers to sign
// (lower-case names); host and x-amz-date are always signed. payloadHash is the hex SHA-256 of the body.
function sign({ method, url, headers = {}, payloadHash, accessKey, secretKey, region, service, amzDate }){
  const u = new URL(url), date = amzDate.slice(0, 8);
  const h = { host: u.host, "x-amz-date": amzDate };
  for(const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = v;
  const names = Object.keys(h).sort();
  const canonHeaders = names.map(n => `${n}:${String(h[n]).trim().replace(/\s+/g, " ")}\n`).join("");
  const canonPath = u.pathname.split("/").map(seg => enc(decodeURIComponent(seg))).join("/") || "/";
  const query = [...u.searchParams].map(([k, v]) => [enc(k), enc(v)]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0).map(p => p.join("=")).join("&");
  const creq = [method, canonPath, query, canonHeaders, names.join(";"), payloadHash].join("\n");
  const scope = `${date}/${region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(creq)].join("\n");
  const kSign = hmac(hmac(hmac(hmac("AWS4" + secretKey, date), region), service), "aws4_request");
  const signature = crypto.createHmac("sha256", kSign).update(toSign, "utf8").digest("hex");
  return { authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`, signature, headers: h };
}

async function call(method, key, { body, query = "" } = {}){
  const c = cfg(), url = `${c.endpoint}/${enc(c.bucket)}/${key.split("/").map(enc).join("/")}${query}`;
  const payloadHash = sha256(body || ""), amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const extra = { "x-amz-content-sha256": payloadHash, ...(body ? { "content-type": "application/octet-stream" } : {}) };
  const s = sign({ method, url, headers: extra, payloadHash, accessKey: c.key, secretKey: c.secret, region: "auto", service: "s3", amzDate });
  const { host, ...send } = s.headers;
  const r = await fetch(url, { method, headers: { ...send, authorization: s.authorization }, body: body || undefined, signal: AbortSignal.timeout(120000) });
  const text = await r.text();
  if(!r.ok) throw new Error(`R2 ${method} ${key || "(list)"} answered ${r.status}: ${text.slice(0, 200)}`);
  return text;
}

// uploads one backup file, then deletes copies older than KEEP_DAYS; returns what it did
async function upload(file, now = new Date()){
  const name = path.basename(file), key = PREFIX + name;
  await call("PUT", key, { body: fs.readFileSync(file) });
  const list = await call("GET", "", { query: `?list-type=2&prefix=${enc(PREFIX)}` });
  const cutoff = new Date(now.getTime() - KEEP_DAYS * 86400000).toISOString().slice(0, 10), deleted = [];
  for(const m of list.matchAll(/<Key>([^<]+)<\/Key>/g)){
    const k = m[1].replace(/&amp;/g, "&"), d = (k.match(/plantkeep-(\d{4}-\d{2}-\d{2})\.db$/) || [])[1];
    if(d && d < cutoff){ await call("DELETE", k); deleted.push(k); }
  }
  return { key, deleted };
}

module.exports = { configured, upload, sign, KEEP_DAYS };
