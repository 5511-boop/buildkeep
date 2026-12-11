"use strict";
// Reads a finished Stripe checkout so an online signup can open its BuildKeep account right away.
// STRIPE_SECRET_KEY: a restricted key that can only read Checkout Sessions and Subscriptions (rk_live_...).
const BASE = String(process.env.STRIPE_API_BASE || "https://api.stripe.com").replace(/\/+$/, "");
const key = () => String(process.env.STRIPE_SECRET_KEY || "").trim();
const configured = () => /^(rk|sk)_(live|test)_[A-Za-z0-9]+$/.test(key());

// the checkout session with its subscription, or null if Stripe has no such session
async function checkoutSession(id){
  const r = await fetch(`${BASE}/v1/checkout/sessions/${encodeURIComponent(id)}?expand%5B%5D=subscription`, {
    headers: { authorization: "Bearer " + key() }, signal: AbortSignal.timeout(10000) });
  if(r.status === 404) return null;
  if(!r.ok) throw new Error(`Stripe answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

// Stripe signs each webhook: header "t=<unix time>,v1=<hex HMAC-SHA256 of '<t>.<raw body>' with the endpoint secret>".
// Only the exact bytes Stripe sent will match, and an old timestamp (a replayed request) is refused.
const crypto = require("node:crypto");
function verifySignature(raw, header, secret, toleranceSec = 300, nowSec = Date.now() / 1000){
  if(!secret || !header || typeof raw !== "string") return false;
  const parts = String(header).split(",").map(x => x.split("=")), t = Number((parts.find(p => p[0] === "t") || [])[1]);
  if(!Number.isFinite(t) || Math.abs(nowSec - t) > toleranceSec) return false;
  const want = Buffer.from(crypto.createHmac("sha256", secret).update(`${t}.${raw}`, "utf8").digest("hex"));
  return parts.filter(p => p[0] === "v1" && p[1]).some(p => { const got = Buffer.from(p[1]); return got.length === want.length && crypto.timingSafeEqual(got, want); });
}

module.exports = { configured, checkoutSession, verifySignature };
