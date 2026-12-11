"use strict";
// Starts a fake Anthropic API and a real BuildKeep server on free ports, for the tests.
const http = require("node:http");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function freePort(){
  return new Promise(res => { const s = http.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
}

// width and height of a base64 JPEG (from its start-of-frame marker), or null
function jpegSize(b64){
  try{
    const b = Buffer.from(String(b64 || ""), "base64");
    if(b[0] !== 0xFF || b[1] !== 0xD8) return null;
    let i = 2;
    while(i + 9 < b.length){
      if(b[i] !== 0xFF){ i++; continue; }
      const m = b[i + 1], len = b.readUInt16BE(i + 2);
      if(m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
      i += 2 + len;
    }
  }catch(e){}
  return null;
}

// fake Anthropic: answers by looking at the prompt, reports token usage, can stream
function fakeAnthropic(){
  const calls = [], stripeCalls = [], alerts = [], r2Calls = [], r2 = {};
  const state = { mode: "ok", delayMs: 0 };
  const planJson = { identified: "Test unit", confidence: "high", specs: [], caution: "", tasks: [
    { title: "Clean the condenser coil", intervalDays: 90, minutes: 20, tools: "coil brush", steps: ["Turn off power", "Brush the coil"], why: "Airflow.", months: [] },
    { title: "Check the drain", intervalDays: 30, minutes: 5, tools: "", steps: ["Look at the drain", "Clear it"], why: "Leaks.", months: [] }],
    skipped: [], life: { typicalYears: 9, lowYears: 7, highYears: 11, costLow: 3000, costHigh: 5000, costPer: "unit", basis: "Test." } };
  // a vehicle plan: by mileage or time, whichever comes first, with shop work kept out of the tasks
  const vehiclePlan = { identified: "2019 Ford Transit 250 cargo van", confidence: "high", specs: ["Oil: 5W-30, 6 qt"], caution: "Source: Ford's scheduled maintenance guide.", tasks: [
    { title: "Change engine oil and filter", intervalMiles: 5000, intervalDays: 182, minutes: 45, tools: "floor jack, jack stands, drain pan", steps: ["Park on level ground, engine off", "Drain the oil", "Replace the filter", "Refill"], why: "Clean oil protects the engine.", months: [] },
    { title: "Check tire pressure and tread", intervalDays: 30, minutes: 10, tools: "tire gauge", steps: ["Check cold pressures", "Look at the tread"], why: "Safe handling.", months: [] },
    { title: "Rotate tires", intervalMiles: 7500, intervalDays: 365, minutes: 40, tools: "floor jack, jack stands, torque wrench", steps: ["Loosen lugs", "Rotate", "Torque"], why: "Even wear.", months: [] }],
    shop: [{ title: "Brake fluid flush", intervalDays: 1095, why: "Old fluid absorbs water and corrodes the brake parts." }, { title: "Transmission fluid change", intervalMiles: 150000, intervalDays: 3650, why: "Protects the transmission." }],
    skipped: [{ task: "Replace brake pads", reason: "Shop work." }], life: { typicalYears: 10, lowYears: 8, highYears: 14, costLow: 45000, costHigh: 55000, costPer: "unit", basis: "Test van." } };
  function answer(text, imgs){
    const many = text.match(/These (\d+) photos each show an equipment data plate/);
    // state.unreadable = n: photo n of a group comes back unreadable; state.partial: a single photo is only partly read
    if(many) return JSON.stringify(Array.from({ length: Number(many[1]) }, (_, i) => i + 1 === state.unreadable
      ? { photo: i + 1, name: "", make: "", model: "", serial: "", year: "", notes: "", readable: false }
      : { photo: i + 1, name: "Washer", make: "Speed Queen", model: "SC20XR", serial: "AI" + (i + 1), year: "2020", notes: "", readable: true }));
    if(/This photo shows an equipment data plate/.test(text)) return JSON.stringify(state.partial
      ? { name: "Ice machine", make: "Hoshizaki", model: "KM-515MAJ", serial: "", year: "", notes: "Serial worn off", readable: false }
      : { name: "Ice machine", make: "Hoshizaki", model: "KM-515MAJ", serial: "HZ1", year: "2021", notes: "", readable: true });
    if(/reviewing a preventive maintenance plan/.test(text)) return '{"remove":[]}';
    if(/preventive maintenance \(PM\) plan for one vehicle/.test(text)) return "```json\n" + JSON.stringify(vehiclePlan) + "\n```";
    if(/preventive maintenance \(PM\) plan/.test(text)) return "```json\n" + JSON.stringify(planJson) + "\n```";
    // state.ctMix: an answer that mixes required, warranty, installation and money-saving items
    if(/outside contractor work to pay for/.test(text)) return JSON.stringify(state.ctMix ? { items: [
      { title: "State boiler inspection", category: "law", intervalDays: 365, vendor: "State boiler inspector", basis: "State rule.", condition: "" },
      { title: "Factory-authorized startup", category: "warranty", intervalDays: 365, vendor: "Maker", basis: "Warranty.", condition: "" },
      { title: "Electrical installation inspection", category: "code", intervalDays: 365, vendor: "Electrician", basis: "New work.", condition: "" },
      { title: "Refrigerant leak check", category: "recommended", intervalDays: 365, vendor: "EPA-certified HVAC technician", basis: "Catches a slow leak before it ruins the $6,000 compressor; the check costs about $150.", condition: "" }
    ], notWorth: [] } : { items: [{ title: "Annual service", category: "recommended", intervalDays: 365, vendor: "Contractor", basis: "Test.", condition: "" }], notWorth: [] });
    if(/typical service life/.test(text)) return JSON.stringify(planJson.life);
    if(/\{"ok":true\}/.test(text)) return '{"ok":true}';
    return "LEVEL: DIY\nCheck the breaker first, then the thermostat.";
  }
  const server = http.createServer((req, res) => {
    let body = "", chunks = []; req.on("data", c => { body += c; chunks.push(c); }); req.on("end", async () => {
      const bodyBuf = Buffer.concat(chunks);
      // fake Cloudflare R2 (S3 API) under /r2/<bucket>/: PUT, list (GET with list-type=2) and DELETE; state.r2Fail answers 500
      if(req.url.startsWith("/r2/")){
        const u = new URL(req.url, "http://x"), key = decodeURIComponent(u.pathname.split("/").slice(3).join("/"));
        r2Calls.push({ method: req.method, key, auth: req.headers.authorization || "", hash: req.headers["x-amz-content-sha256"], date: req.headers["x-amz-date"] });
        if(state.r2Fail || !/^AWS4-HMAC-SHA256 Credential=r2key\//.test(req.headers.authorization || "")){ res.writeHead(state.r2Fail ? 500 : 403); return res.end("<Error/>"); }
        if(req.method === "PUT"){ r2[key] = Buffer.from(bodyBuf); res.writeHead(200); return res.end(); }
        if(req.method === "DELETE"){ delete r2[key]; res.writeHead(204); return res.end(); }
        const prefix = u.searchParams.get("prefix") || "";
        res.writeHead(200, { "content-type": "application/xml" });
        return res.end(`<ListBucketResult>${Object.keys(r2).filter(k => k.startsWith(prefix)).map(k => `<Contents><Key>${k}</Key></Contents>`).join("")}</ListBucketResult>`);
      }
      // fake ntfy: alerts to the owner
      if(req.url === "/ntfy"){ let a = {}; try{ a = JSON.parse(body); }catch(e){} alerts.push(a); res.writeHead(200, { "content-type": "application/json" }); return res.end("{}"); }
      // fake Stripe: checkout sessions the test puts in state.checkouts
      const cs = req.url.match(/^\/v1\/checkout\/sessions\/([^?]+)\?expand%5B%5D=subscription$/);
      if(cs){
        stripeCalls.push(decodeURIComponent(cs[1]));
        if(req.headers.authorization !== "Bearer rk_test_fakekey"){ res.writeHead(401); return res.end("{}"); }
        if(state.stripeDown){ res.writeHead(500); return res.end("{}"); }
        const s = (state.checkouts || {})[decodeURIComponent(cs[1])];
        res.writeHead(s ? 200 : 404, { "content-type": "application/json" });
        return res.end(JSON.stringify(s || { error: { type: "invalid_request_error" } }));
      }
      let j = {}; try{ j = JSON.parse(body); }catch(e){}
      const last = (j.messages || [])[j.messages ? j.messages.length - 1 : 0] || {};
      const text = Array.isArray(last.content) ? last.content.filter(c => c.type === "text").map(c => c.text).join("") : String(last.content || "");
      const imgs = Array.isArray(last.content) ? last.content.filter(c => c.type === "image").length : 0;
      // the order of the parts ("Photo 1:", img, "Photo 2:", img, prompt) and each JPEG's size in pixels
      const order = Array.isArray(last.content) ? last.content.map(c => c.type === "image" ? "img" : /^Photo \d+:$/.test(c.text) ? c.text : "prompt") : [];
      const dims = Array.isArray(last.content) ? last.content.filter(c => c.type === "image").map(c => jpegSize(c.source && c.source.data)) : [];
      calls.push({ key: req.headers["x-api-key"], model: j.model, stream: !!j.stream, text: text.slice(0, 160), full: text, images: imgs, max: j.max_tokens, order, dims });
      if(state.delayMs) await new Promise(r => setTimeout(r, state.delayMs));
      if(req.headers["x-api-key"] !== "test-key" || state.mode === "401"){ res.writeHead(401, { "content-type": "application/json" }); return res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } })); }
      if(state.mode === "500"){ res.writeHead(500); return res.end("{}"); }
      if(state.mode === "limit"){ res.writeHead(400, { "content-type": "application/json" }); return res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "You have reached your specified API usage limits. You will regain access on 2026-10-01 at 00:00 UTC." } })); }
      if(state.mode === "billing"){ res.writeHead(402, { "content-type": "application/json" }); return res.end(JSON.stringify({ type: "error", error: { type: "billing_error", message: "There is an issue with your payment method." } })); }
      if(state.mode === "badreq"){ res.writeHead(400, { "content-type": "application/json" }); return res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "messages.0.content.1.text: Field required" } })); }
      if(state.mode === "model404"){ res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "model: " + j.model } })); }
      if(state.mode === "credit"){ res.writeHead(400, { "content-type": "application/json" }); return res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits." } })); }
      const reply = answer(text, imgs);
      const usage = { input_tokens: 1000 + imgs * 1500, output_tokens: 200 };
      if(j.stream){
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: usage.input_tokens } } })}\n\n`);
        for(const part of reply.match(/.{1,8}/gs)) res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: part } })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: usage.output_tokens } })}\n\n`);
        res.end(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", content: [{ type: "text", text: reply }], usage }));
    });
  });
  return { server, calls, state, stripeCalls, alerts, r2Calls, r2 };
}

async function start(extraEnv = {}){
  const fake = fakeAnthropic();
  const aport = await freePort();
  await new Promise(r => fake.server.listen(aport, "127.0.0.1", r));
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ffweb-"));
  const env = { ...process.env, PORT: String(port), DATA_DIR: dataDir, ADMIN_EMAIL: "owner@example.com", ADMIN_PASSWORD: "owner-password-123",
    ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: `http://127.0.0.1:${aport}`, TRUST_PROXY: "1",
    STRIPE_SECRET_KEY: "rk_test_fakekey", STRIPE_API_BASE: `http://127.0.0.1:${aport}`,
    STRIPE_WEBHOOK_SECRET: "whsec_testsecret123", ALERT_NTFY_TOPIC: "bk-test-alerts", ALERT_EMAIL: "owner@example.com", NTFY_URL: `http://127.0.0.1:${aport}/ntfy`,
    ...(typeof extraEnv === "function" ? extraEnv(aport) : extraEnv) };
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(__dirname, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
  let log = ""; child.stdout.on("data", d => log += d); child.stderr.on("data", d => log += d);
  const base = `http://127.0.0.1:${port}`;
  for(let i = 0; i < 100; i++){ try{ const r = await fetch(base + "/healthz"); if(r.ok) break; }catch(e){} await new Promise(r => setTimeout(r, 100)); }
  return { base, port, dataDir, fake, child, log: () => log,
    stop: async () => { child.kill("SIGTERM"); await new Promise(r => child.on("exit", r)); fake.server.close(); fs.rmSync(dataDir, { recursive: true, force: true }); } };
}

// a tiny cookie-keeping client for the API tests
function client(base){
  let cookie = "";
  const call = async (method, p, body, headers = {}) => {
    const r = await fetch(base + p, { method, redirect: "manual", headers: { "content-type": "application/json", "x-plantkeep": "1", ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = r.headers.get("set-cookie"); if(sc){ const m = sc.match(/pk_session=([^;]*)/); if(m) cookie = m[1] ? "pk_session=" + m[1] : ""; }
    let j = null; const t = await r.text(); try{ j = JSON.parse(t); }catch(e){ j = t; }
    return { status: r.status, body: j, headers: r.headers };
  };
  return { call, get cookie(){ return cookie; }, set cookie(v){ cookie = v; } };
}

module.exports = { start, client, freePort };
