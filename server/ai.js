"use strict";
// API mode: every AI job runs on the server with your Anthropic key, is priced before it runs,
// and only runs when it costs less than the engineer's time it saves at that hotel's labor rate.

const env = (k, d) => (process.env[k] === undefined || process.env[k] === "" ? d : process.env[k]);
const num = (k, d) => { const v = Number(env(k, d)); return Number.isFinite(v) && v >= 0 ? v : d; };

function config(){
  return {
    key: env("ANTHROPIC_API_KEY", ""),
    base: env("ANTHROPIC_BASE_URL", "https://api.anthropic.com").replace(/\/+$/, ""),
    enabled: env("AI_ENABLED", "1") !== "0",
    // prices in US dollars per million tokens; change these if Anthropic's prices change and the cost check follows
    main: { model: env("AI_MODEL", "claude-sonnet-5"), in: num("AI_PRICE_IN", 2), out: num("AI_PRICE_OUT", 10) },
    quick: { model: env("AI_QUICK_MODEL", "claude-haiku-4-5-20251001"), in: num("AI_QUICK_PRICE_IN", 1), out: num("AI_QUICK_PRICE_OUT", 5) },
    maxPerHour: num("AI_MAX_CALLS_PER_HOUR", 200),
    defaultAllowance: num("AI_MONTHLY_ALLOWANCE", 10)
  };
}

// What each AI job saves: minutes of engineer time (per photo for plate reading), and typical request size.
// Typical sizes are replaced by this server's real averages once it has 5 or more of that job this month.
const ACTIONS = {
  plate:      { label: "Read a data plate photo",               minutes: 1.5, tier: "main",  in: 5300, out: 170,  perImage: true },   // ~4,700 image tokens at full detail
  plan:       { label: "Write a PM plan",                        minutes: 20,  tier: "main",  in: 2850, out: 2250 },
  review:     { label: "Double-check a PM plan",                 minutes: 5,   tier: "main",  in: 1850, out: 250 },
  contractor: { label: "Check contractor rules for one item",    minutes: 15,  tier: "main",  in: 900,  out: 700 },
  life:       { label: "Estimate life and replacement cost",     minutes: 10,  tier: "main",  in: 450,  out: 180 },
  parts:      { label: "Suggest spare parts",                    minutes: 10,  tier: "main",  in: 900,  out: 700 },
  parse:      { label: "Read a pasted equipment list",           minutes: 5,   tier: "quick", in: 1500, out: 1500 },
  property:   { label: "Look up property-wide inspections",      minutes: 30,  tier: "main",  in: 750,  out: 1500 },
  logs:       { label: "Look up required in-house logs",         minutes: 20,  tier: "main",  in: 650,  out: 1200 },
  chat:       { label: "Answer a troubleshooting question",      minutes: 5,   tier: "main",  in: 2500, out: 500 },
  test:       { label: "Test the AI connection",                 minutes: 0,   tier: "quick", in: 40,   out: 10 }
};

const monthStart = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString(); };
const round = (x, n = 4) => Math.round(x * 10 ** n) / 10 ** n;
const priceOf = (cfg, tier) => (tier === "quick" ? cfg.quick : cfg.main);
const costOf = (p, inTok, outTok) => (inTok * p.in + outTok * p.out) / 1e6;

// expected cost of one unit of a job (one photo for plate reading).
// Kept for a minute (every account page asks for all ten jobs); a finished job clears its own entry so the average stays current.
const unitCache = new Map();   // "action|model|price in|price out|month" -> { cost, at }
const UNIT_TTL = 60000;
function unitCost(Q, cfg, action){
  const a = ACTIONS[action]; if(!a) return 0;
  const p = priceOf(cfg, a.tier);
  const key = [action, p.model, p.in, p.out, monthStart()].join("|");
  const hit = unitCache.get(key);
  if(hit && Date.now() - hit.at < UNIT_TTL) return hit.cost;
  let cost = costOf(p, a.in, a.out);
  const rows = Q.all(`SELECT input_tokens AS i, output_tokens AS o, images FROM ai_usage WHERE action = ? AND model = ? AND ok = 1 AND at >= ? ORDER BY id DESC LIMIT 50`, action, p.model, monthStart());
  if(rows.length >= 5){
    // use real token counts at today's prices, so a price change shows up at once
    let t = 0, units = 0;
    for(const r of rows){ t += costOf(p, r.i, r.o); units += a.perImage ? Math.max(1, r.images) : 1; }
    cost = t / Math.max(1, units);
  }
  unitCache.set(key, { cost, at: Date.now() });
  return cost;
}
const forgetUnitCost = action => { for(const k of unitCache.keys()) if(k.startsWith(action + "|")) unitCache.delete(k); };

// Jobs that have started but haven't finished, per customer. Anthropic only reports the cost when a job ends, so without this
// thirty jobs started at once would all see the same "spent so far" and together run far past the allowance or the hourly cap.
const inflight = new Map();   // company id -> { cost, calls }
function reserve(companyId, cost){
  let f = inflight.get(companyId);
  if(!f){ f = { cost: 0, calls: 0 }; inflight.set(companyId, f); }
  f.cost += cost; f.calls++;
  let done = false;
  return () => {   // call when the job is recorded or given up; calling twice is harmless
    if(done) return; done = true;
    f.cost -= cost; f.calls--;
    if(f.calls <= 0 && inflight.get(companyId) === f) inflight.delete(companyId);
  };
}
const pending = companyId => inflight.get(companyId) || { cost: 0, calls: 0 };

// Request size. Each message is already cut at 60,000 characters; this caps the whole request (a long chat adds up).
const MAX_INPUT_CHARS = 120000;
const CHARS_PER_TOKEN = 3.5;
const IMAGE_TOKENS = 1600;   // a photo the page has already shrunk
function inputChars(msgs){
  let n = 0;
  for(const m of msgs || []){
    if(typeof m.content === "string") n += m.content.length;
    else if(Array.isArray(m.content)) for(const c of m.content) if(c && c.type === "text") n += String(c.text || "").length;
  }
  return n;
}
function monthSpend(Q, companyId){
  const r = Q.get("SELECT COALESCE(SUM(cost), 0) AS s, COUNT(*) AS n, COALESCE(SUM(minutes_saved), 0) AS m FROM ai_usage WHERE company_id = ? AND at >= ?", companyId, monthStart());
  return { spent: r.s, calls: r.n, minutes: r.m };
}
// "trial": a free trial has no AI (like no downloads); both open when the first payment ends the trial
const aiState = (cfg, co) => !cfg.key ? "no_key" : !cfg.enabled ? "paused" : co.trial_until ? "trial" : !co.ai_allowed ? "blocked" : co.ai_mode !== "on" ? "off" : "on";

// Should this job run on AI for this hotel right now? size = { chars, images }: the request's real size.
// A job that is allowed should be reserved (reserve()) right away, before anything else can run.
function decide(Q, cfg, co, action, n = 1, size = {}){
  const a = ACTIONS[action];
  if(!a) return { ok: false, code: "bad_request" };
  const state = aiState(cfg, co);
  if(state === "no_key" || state === "paused") return { ok: false, code: "ai_config" };
  if(state !== "on") return { ok: false, code: "ai_off" };
  const chars = Number(size.chars) || 0;
  if(chars > MAX_INPUT_CHARS) return { ok: false, code: "prompt_too_long" };
  const units = a.perImage ? Math.max(1, n) : 1;
  const p = priceOf(cfg, a.tier);
  // the typical size, or this job's real size when it's bigger (a long chat, a big pasted list)
  const sizedIn = Math.ceil(chars / CHARS_PER_TOKEN) + (Number(size.images) || 0) * IMAGE_TOKENS;
  const cost = Math.max(unitCost(Q, cfg, action) * units, costOf(p, sizedIn, a.out * units));
  const value = a.minutes * units * (Number(co.labor_rate) || 0) / 60;
  const m = monthSpend(Q, co.company_id), f = pending(co.company_id);
  if(m.spent + f.cost + cost > (Number(co.ai_allowance) || 0)) return { ok: false, code: "budget", cost, value };
  if(action !== "test" && cost >= value) return { ok: false, code: "not_worth_it", cost, value };
  const hour = Q.get("SELECT COUNT(*) AS n FROM ai_usage WHERE company_id = ? AND at >= ?", co.company_id, new Date(Date.now() - 3600000).toISOString()).n;
  if(hour + f.calls >= cfg.maxPerHour) return { ok: false, code: "rate_limited", cost, value };
  return { ok: true, cost, value, units, minutes: a.minutes * units, tier: a.tier };
}

// the settings screen: each job's AI cost next to the engineer's time
function summary(Q, cfg, co){
  const m = monthSpend(Q, co.company_id);
  const rate = Number(co.labor_rate) || 0;
  const jobs = Object.entries(ACTIONS).filter(([k]) => k !== "test").map(([k, a]) => {
    const cost = unitCost(Q, cfg, k), value = a.minutes * rate / 60;
    return { action: k, label: a.label + (a.perImage ? " (each)" : ""), cost: round(cost), value: round(value, 2), auto: cost < value };
  });
  return {
    state: aiState(cfg, co), mode: co.ai_mode, allowed: !!co.ai_allowed, laborRate: rate,
    allowance: Number(co.ai_allowance) || 0, spent: round(m.spent), calls: m.calls, minutesSaved: Math.round(m.minutes),
    model: cfg.main.model, prices: { in: cfg.main.in, out: cfg.main.out }, jobs
  };
}

function record(Q, row){
  Q.run(`INSERT INTO ai_usage(company_id, user_id, at, action, model, images, input_tokens, output_tokens, cost, minutes_saved, ok) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.companyId, row.userId || null, new Date().toISOString(), row.action, row.model, row.images || 0, row.inTok || 0, row.outTok || 0, row.cost || 0, row.minutes || 0, row.ok ? 1 : 0);
  if(row.ok) forgetUnitCost(row.action);
}

// turn the page's request into Anthropic's message format; photos go with the last user message
function buildMessages(input, images){
  const msgs = [];
  const list = Array.isArray(input) ? input : [{ role: "user", content: String(input || "") }];
  for(const m of list){
    const role = m && m.role === "assistant" ? "assistant" : "user", text = String((m && m.content) || "").slice(0, 60000);
    if(!text) continue;
    const last = msgs[msgs.length - 1];
    if(last && last.role === role) last.content += "\n\n" + text; else msgs.push({ role, content: text });
  }
  if(!msgs.length || msgs[0].role !== "user") msgs.unshift({ role: "user", content: "Hello." });
  if(msgs[msgs.length - 1].role !== "user") msgs.push({ role: "user", content: "Continue." });
  if(images && images.length){
    // several photos: label each one ("Photo 1:" before the first image) so Claude keeps them apart
    const last = msgs[msgs.length - 1], parts = [];
    images.forEach((im, i) => {
      if(images.length > 1) parts.push({ type: "text", text: `Photo ${i + 1}:` });
      parts.push({ type: "image", source: { type: "base64", media_type: im.type, data: im.data } });
    });
    last.content = [...parts, { type: "text", text: last.content }];
  }
  return msgs;
}

// Anthropic turned the account down (no credit, a spend limit reached, a billing problem): hotels use manual mode until it's fixed
const ACCOUNT_RE = /credit balance|purchase credits|billing|payment|usage limit|spend(ing)? (limit|cap)|regain access/i;
function mapStatus(status, message){
  if(status === 401 || status === 402 || status === 403) return "ai_config";
  if(ACCOUNT_RE.test(message || "")) return "ai_config";
  if(status === 404) return "ai_config";   // Anthropic doesn't know the model name (retired or mistyped): manual until it's fixed
  if(status === 429 || status === 529) return "rate_limited";
  if(status === 413) return "image_rejected";
  if(status === 400) return /image/i.test(message || "") ? "image_rejected" : "bad_request";
  return "upstream_error";
}

// One call to Anthropic; streams text to onDelta when given.
// A failure carries `status` when Anthropic answered with an error (nothing billed), and sent: false when the request
// never reached Anthropic. Anything else (cancelled, timed out, cut off) may still be billed.
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"]);
async function call(cfg, { tier, messages, maxTokens, stream, onDelta, signal }){
  const p = priceOf(cfg, tier);
  const body = { model: p.model, max_tokens: maxTokens || (tier === "quick" ? 4096 : 8192), messages };
  if(stream) body.stream = true;
  let r;
  try{
    r = await fetch(cfg.base + "/v1/messages", {
      method: "POST", signal,
      headers: { "content-type": "application/json", "x-api-key": cfg.key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify(body)
    });
  }catch(e){
    const cause = e && e.cause && e.cause.code;
    throw { code: e && e.name === "AbortError" ? "cancelled" : "upstream_error", sent: !NOT_SENT.has(cause), model: p.model };
  }
  if(!r.ok){
    let m = ""; try{ m = ((await r.json()).error || {}).message || ""; }catch(e){}
    throw { code: mapStatus(r.status, m), message: m.slice(0, 300), status: r.status };
  }
  let text = "", inTok = 0, outTok = 0;
  if(stream && r.body){
    const dec = new TextDecoder(); let buf = "";
    try{
      for await (const chunk of r.body){
        buf += dec.decode(chunk, { stream: true });
        let i;
        while((i = buf.indexOf("\n\n")) >= 0){
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = block.split("\n").find(l => l.startsWith("data:")); if(!line) continue;
          let ev; try{ ev = JSON.parse(line.slice(5)); }catch(e){ continue; }
          if(ev.type === "message_start" && ev.message && ev.message.usage) inTok = (ev.message.usage.input_tokens || 0) + (ev.message.usage.cache_creation_input_tokens || 0) + (ev.message.usage.cache_read_input_tokens || 0);
          else if(ev.type === "content_block_delta" && ev.delta && ev.delta.type === "text_delta"){ text += ev.delta.text; if(onDelta) onDelta(ev.delta.text); }
          else if(ev.type === "message_delta" && ev.usage) outTok = ev.usage.output_tokens || outTok;
          else if(ev.type === "error") throw { code: ev.error && ev.error.type === "overloaded_error" ? "rate_limited" : "upstream_error", text, inTok, outTok };
        }
      }
    }catch(e){
      if(e && e.code) throw { ...e, inTok, outTok, model: p.model };
      throw { code: e && e.name === "AbortError" ? "cancelled" : "upstream_error", text, inTok, outTok, model: p.model };
    }
  } else {
    let j;
    try{ j = await r.json(); }
    catch(e){ throw { code: e && e.name === "AbortError" ? "cancelled" : "upstream_error", model: p.model }; }
    text = (j.content || []).filter(c => c.type === "text").map(c => c.text).join("");
    const u = j.usage || {};
    inTok = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0); outTok = u.output_tokens || 0;
  }
  return { text, inTok, outTok, model: p.model, cost: costOf(p, inTok, outTok) };
}

module.exports = { ACCOUNT_RE, config, ACTIONS, decide, summary, record, buildMessages, call, monthSpend, unitCost, aiState, costOf, priceOf,
  reserve, inputChars, MAX_INPUT_CHARS, CHARS_PER_TOKEN };
