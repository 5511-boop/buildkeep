"use strict";
// API tests: run with `npm test`. Starts a real server and a fake Anthropic API.
const fs = require("node:fs");
const path = require("node:path");
const { start, client } = require("./harness");

const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log((ok ? "PASS " : "FAIL ") + name + (ok ? "" : "  -> " + JSON.stringify(detail))); };
const PLAN_PROMPT = "You are an experienced hotel maintenance planner writing a preventive maintenance (PM) plan for an in-house hotel maintenance engineer.\nReply with only JSON";
const sleep = ms => new Promise(r => setTimeout(r, ms));
// a device's live-update stream: .text is what arrived, .ended turns true when the server closes it
function openStream(base, cookie, clientId){
  const ctl = new AbortController(), st = { text: "", ended: false, ctl };
  st.done = fetch(base + "/api/events?client=" + clientId, { headers: { cookie }, signal: ctl.signal })
    .then(async res => { for await (const ch of res.body) st.text += Buffer.from(ch).toString(); st.ended = true; }).catch(() => {});
  return st;
}
const rulesOf = body => ((body.collections.team || []).find(x => x.id === "rules") || { data: { rules: [] } }).data.rules;

(async () => {
  const h = await start();
  const { base, fake } = h;
  try{
    let r = await fetch(base + "/healthz");
    check("health check answers", r.ok && (await r.text()) === "ok");
    {
      const img = await fetch(base + "/img/app-logs.webp?v=1eb95757"), plain = await fetch(base + "/img/app-logs.webp"), page = await fetch(base + "/"), api = await fetch(base + "/api/me");
      check("versioned images are cached for a year, unversioned ones for a day", img.status === 200 && img.headers.get("content-type") === "image/webp"
        && img.headers.get("cache-control") === "public, max-age=31536000, immutable" && plain.headers.get("cache-control") === "public, max-age=86400");
      check("pages and the API are never cached", page.headers.get("cache-control") === "no-cache" && api.headers.get("cache-control") === "no-store");
      check("an image path outside the pattern isn't served", (await fetch(base + "/img/../server/index.js")).status === 404 && (await fetch(base + "/img/x.svg")).status === 404);
    }
    {
      // an address the URL parser can't read gets a 400; it used to stop the whole server
      const net = require("node:net");
      const raw = text => new Promise(resolve => {
        let out = ""; const s = net.connect(h.port, "127.0.0.1", () => s.write(text));
        const fin = () => resolve(out);
        s.on("data", d => out += d); s.on("close", fin); s.on("error", fin); setTimeout(() => { s.destroy(); fin(); }, 3000);
      });
      const r1 = await raw("GET //x:99999/ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
      const r2 = await raw("GET //%zz/ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
      const after = await fetch(base + "/healthz").then(x => x.text()).catch(e => "down: " + e.message);
      check("a malformed address gets a 400 and the server keeps running", /^HTTP\/1\.1 400/.test(r1) && /^HTTP\/1\.1 400/.test(r2) && after === "ok", { r1: r1.slice(0, 40), r2: r2.slice(0, 40), after });
    }
    check("security headers are set", r.headers.get("x-content-type-options") === "nosniff" && r.headers.get("x-frame-options") === "DENY" && r.headers.get("referrer-policy") === "same-origin");
    r = await fetch(base + "/", { redirect: "manual" });
    const home = await r.text();
    check("signed-out visitors get the home page with a sign-in link", r.status === 200 && /Your building's maintenance, on record/.test(home) && /href="\/login"/.test(home));
    r = await fetch(base + "/home");
    check("the home page is also at /home, even when signed in", r.status === 200 && /BuildKeep LLC/.test(await r.text()));
    r = await fetch(base + "/", { redirect: "manual", headers: { "x-forwarded-proto": "https" } });
    check("HTTPS visits get HSTS", /max-age=31536000/.test(r.headers.get("strict-transport-security") || ""));

    const owner = client(base);
    r = await owner.call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" }, { "x-plantkeep": "" });
    check("changes without BuildKeep's header are refused (cross-site protection)", r.status === 403);
    r = await owner.call("POST", "/api/login", { email: "owner@example.com", password: "wrong-password-1" });
    check("wrong password is refused", r.status === 401 && r.body.code === "bad_login");
    r = await owner.call("POST", "/api/login", { email: "OWNER@example.com ", password: "owner-password-123" });
    check("owner signs in (email not case sensitive) and goes to the console", r.status === 200 && r.body.next === "/admin" && !!owner.cookie);
    r = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json", "x-plantkeep": "1" }, body: JSON.stringify({ email: "owner@example.com", password: "owner-password-123" }) });
    const sc = r.headers.get("set-cookie") || "";
    check("session cookie is HttpOnly and SameSite", /HttpOnly/.test(sc) && /SameSite=Lax/.test(sc));
    r = await owner.call("GET", "/api/me");
    check("owner is marked as owner with no hotel", r.body.user.owner === true && r.body.company === null);

    // hotel A
    r = await owner.call("POST", "/api/admin/companies", { name: "Hotel A", adminEmail: "a@hotel.test" });
    check("owner adds a hotel and gets a setup link", r.status === 200 && /\/login\?t=/.test(r.body.link), r.body);
    const tokenA = new URL(r.body.link).searchParams.get("t"), companyA = r.body.id;
    const a = client(base);
    r = await a.call("GET", "/api/link?t=" + encodeURIComponent(tokenA));
    check("setup link shows the hotel", r.status === 200 && r.body.kind === "setup" && r.body.company === "Hotel A");
    r = await a.call("POST", "/api/link", { token: tokenA, name: "Ann", password: "short" });
    check("a weak password is refused", r.status === 400 && r.body.code === "weak_password");
    r = await a.call("POST", "/api/link", { token: tokenA, name: "Ann", password: "hotel-a-password" });
    check("setup link sets the password and signs in", r.status === 200 && r.body.next === "/" && !!a.cookie);
    r = await a.call("POST", "/api/link", { token: tokenA, name: "Ann", password: "hotel-a-password" });
    check("a setup link works only once", r.status === 404 && r.body.code === "link_expired");
    r = await a.call("GET", "/api/me");
    check("hotel admin sees their hotel and API mode on", r.body.company.name === "Hotel A" && r.body.user.role === "admin" && r.body.ai.state === "on" && r.body.ai.jobs.every(j => j.auto), r.body.ai);
    const plateJob = r.body.ai.jobs.find(j => j.action === "plate");
    check("cost check: a full-detail plate photo costs about a penny vs about 48¢ of time at $19/hr", plateJob.cost > 0.008 && plateJob.cost < 0.015 && plateJob.value === 0.48 && plateJob.auto === true, plateJob);
    r = await fetch(base + "/", { redirect: "manual", headers: { cookie: a.cookie } });
    check("signed-in hotel user gets the app", r.status === 200 && /text\/html/.test(r.headers.get("content-type")) && /frame-ancestors 'none'/.test(r.headers.get("content-security-policy") || ""));

    // records
    r = await a.call("PUT", "/api/docs/sites/s1", { data: { name: "Main building", state: "MO" } });
    check("save a record", r.status === 200);
    r = await a.call("GET", "/api/data");
    check("records come back", r.body.collections.sites.length === 1 && r.body.collections.sites[0].data.name === "Main building" && Array.isArray(r.body.collections.equipment));
    r = await a.call("PUT", "/api/docs/templates/big", { data: { name: "Big template", notes: "q".repeat(200000) } });
    {
      const gzr = await fetch(base + "/api/data", { headers: { cookie: a.cookie, "accept-encoding": "gzip" } });
      const enc = gzr.headers.get("content-encoding"), body = await gzr.json();
      check("a big records download comes compressed and whole", r.status === 200 && enc === "gzip" && body.collections.templates.some(t => t.id === "big" && t.data.notes.length === 200000), enc);
    }
    await a.call("DELETE", "/api/docs/templates/big");
    r = await a.call("PUT", "/api/docs/secrets/x1", { data: {} });
    check("unknown collections are refused", r.status === 400);
    r = await a.call("PUT", "/api/docs/sites/" + encodeURIComponent("bad id!"), { data: {} });
    check("bad record ids are refused", r.status === 400);
    r = await a.call("PUT", "/api/docs/sites/s2", { data: [1, 2] });
    check("records must be objects", r.status === 400);

    // hotel B can't see or touch hotel A
    r = await owner.call("POST", "/api/admin/companies", { name: "Hotel B", adminEmail: "b@hotel.test" });
    const b = client(base);
    await b.call("POST", "/api/link", { token: new URL(r.body.link).searchParams.get("t"), name: "Bo", password: "hotel-b-password" });
    r = await b.call("GET", "/api/data");
    check("another hotel can't see these records", r.body.collections.sites.length === 0);
    await b.call("DELETE", "/api/docs/sites/s1");
    r = await a.call("GET", "/api/data");
    check("another hotel can't delete these records", r.body.collections.sites.length === 1);

    // live updates
    const a2 = client(base);
    await a2.call("POST", "/api/login", { email: "a@hotel.test", password: "hotel-a-password" });
    const ctl = new AbortController(); let got = "";
    const es = fetch(base + "/api/events?client=phone", { headers: { cookie: a.cookie }, signal: ctl.signal }).then(async res => { for await (const ch of res.body) got += Buffer.from(ch).toString(); }).catch(() => {});
    const esB = []; const ctlB = new AbortController();
    fetch(base + "/api/events?client=bphone", { headers: { cookie: b.cookie }, signal: ctlB.signal }).then(async res => { for await (const ch of res.body) esB.push(Buffer.from(ch).toString()); }).catch(() => {});
    await new Promise(r2 => setTimeout(r2, 300));
    await a2.call("PUT", "/api/docs/equipment/e1", { data: { name: "Ice machine" } }, { "x-client-id": "computer" });
    await a.call("PUT", "/api/docs/equipment/e2", { data: { name: "Own change" } }, { "x-client-id": "phone" });
    await new Promise(r2 => setTimeout(r2, 300));
    ctl.abort(); ctlB.abort(); await es;
    check("a change on one device reaches the others live", /event: change/.test(got) && /"id":"e1"/.test(got) && /Ice machine/.test(got), got.slice(0, 300));
    check("a device doesn't get its own change echoed back", !/"id":"e2"/.test(got));
    check("live updates never cross to another hotel", !esB.join("").includes("Ice machine"));

    // API mode
    r = await a.call("POST", "/api/ai", { kind: "json", action: "plan", prompt: PLAN_PROMPT });
    check("API mode: a PM plan comes back", r.status === 200 && /Clean the condenser coil/.test(r.body.text), r.body);
    let last = fake.calls[fake.calls.length - 1];
    check("the server uses its own key and the main model", last.key === "test-key" && last.model === "claude-sonnet-5" && last.max === 8192, last);
    r = await a.call("POST", "/api/ai", { kind: "json", action: "plate", prompt: "These 2 photos each show an equipment data plate (nameplate) at a hotel.", images: [{ type: "image/jpeg", data: "QUJD" }, { type: "image/png", data: "REVG" }] });
    last = fake.calls[fake.calls.length - 1];
    check("photos are passed along with the request", r.status === 200 && last.images === 2 && /AI2/.test(r.body.text), { s: r.status, last });
    check("several photos go labeled in order: Photo 1, image, Photo 2, image, then the question", JSON.stringify(last.order) === JSON.stringify(["Photo 1:", "img", "Photo 2:", "img", "prompt"]), last.order);
    const nCalls = fake.calls.length;
    r = await a.call("POST", "/api/ai", { kind: "json", action: "plate", prompt: "x", images: [{ type: "text/html", data: "PHNjcmlwdD4=" }] });
    check("anything that isn't a photo is dropped, and a plate request with no photo never reaches the AI", r.status === 400 && r.body.code === "image_rejected" && fake.calls.length === nCalls);
    const sr = await fetch(base + "/api/ai", { method: "POST", headers: { "content-type": "application/json", "x-plantkeep": "1", cookie: a.cookie }, body: JSON.stringify({ kind: "text", action: "chat", stream: true, messages: [{ role: "user", content: "Rules" }, { role: "user", content: "No heat in 214" }] }) });
    const lines = (await sr.text()).trim().split("\n").map(l => JSON.parse(l));
    check("chat answers stream in pieces", lines.length > 3 && lines.filter(l => l.t).map(l => l.t).join("").startsWith("LEVEL: DIY") && lines[lines.length - 1].done === true);
    r = await a.call("GET", "/api/me");
    check("AI use is recorded with its cost and time saved", r.body.ai.calls === 3 && r.body.ai.spent > 0 && r.body.ai.minutesSaved >= 25, r.body.ai);
    r = await a.call("POST", "/api/ai", { kind: "json", action: "hack", prompt: "x" });
    check("unknown AI jobs are refused", r.status === 409 && r.body.code === "bad_request");
    {
      const before = fake.calls.length, big = "x".repeat(50000);
      r = await a.call("POST", "/api/ai", { kind: "text", action: "chat", messages: [{ role: "user", content: big }, { role: "user", content: big }, { role: "user", content: big }] });
      check("an AI request with too much text in all is refused before it reaches Anthropic", r.status === 400 && r.body.code === "prompt_too_long" && /too much text/.test(r.body.message) && fake.calls.length === before, { s: r.status, b: r.body });
    }

    // cost check and switches
    r = await a.call("PUT", "/api/company", { laborRate: 0.01 });
    check("labor rate saves", r.status === 200 && r.body.ai.laborRate === 0.01);
    r = await a.call("POST", "/api/ai", { kind: "json", action: "plan", prompt: PLAN_PROMPT });
    check("when AI would cost more than the engineer's time, it doesn't run", r.status === 409 && r.body.code === "not_worth_it" && r.body.cost > r.body.value, r.body);
    r = await a.call("GET", "/api/me");
    check("settings show which jobs stop being automatic", r.body.ai.jobs.every(j => !j.auto));
    await a.call("PUT", "/api/company", { laborRate: 19 });
    await owner.call("PUT", "/api/admin/companies/" + companyA, { aiAllowance: 0.0001 });
    r = await a.call("POST", "/api/ai", { kind: "json", action: "plan", prompt: PLAN_PROMPT });
    check("the monthly AI allowance is enforced", r.status === 409 && r.body.code === "budget");
    await owner.call("PUT", "/api/admin/companies/" + companyA, { aiAllowance: 10 });
    await a.call("PUT", "/api/company", { aiMode: "off" });
    r = await a.call("POST", "/api/ai", { kind: "json", action: "plan", prompt: PLAN_PROMPT });
    check("API off: no AI at all", r.status === 409 && r.body.code === "ai_off");
    await a.call("PUT", "/api/company", { aiMode: "on" });
    await owner.call("PUT", "/api/admin/companies/" + companyA, { aiAllowed: false });
    r = await a.call("POST", "/api/ai", { kind: "json", action: "plan", prompt: PLAN_PROMPT });
    check("your switch turns AI off for a hotel", r.status === 409 && r.body.code === "ai_off");
    await owner.call("PUT", "/api/admin/companies/" + companyA, { aiAllowed: true });
    fake.state.mode = "401";
    r = await a.call("POST", "/api/ai", { kind: "json", action: "plan", prompt: PLAN_PROMPT });
    check("a bad server key is reported as a setup problem", r.status === 503 && r.body.code === "ai_config");
    r = await owner.call("GET", "/api/admin/overview");
    check("your console shows the key problem", /turned down the API key/.test((r.body.ai.problem || {}).message || ""), r.body.ai.problem);
    fake.state.mode = "credit";
    r = await a.call("POST", "/api/ai", { kind: "json", action: "plan", prompt: PLAN_PROMPT });
    check("out of Anthropic credit: the hotel is sent to manual mode, not shown an error", r.status === 503 && r.body.code === "ai_config", r);
    r = await owner.call("GET", "/api/admin/overview");
    check("your console says the credit ran out", /credit has run out/.test((r.body.ai.problem || {}).message || ""), r.body.ai.problem);
    fake.state.mode = "limit";
    r = await a.call("POST", "/api/ai", { kind: "json", action: "plan", prompt: PLAN_PROMPT });
    const limitManual = r.status === 503 && r.body.code === "ai_config";
    r = await owner.call("GET", "/api/admin/overview");
    check("a spend limit reached at Anthropic sends hotels to manual mode and your console says so", limitManual && /spend limit was reached/.test((r.body.ai.problem || {}).message || ""), r.body.ai.problem);
    fake.state.mode = "billing";
    r = await a.call("POST", "/api/ai", { kind: "json", action: "plan", prompt: PLAN_PROMPT });
    const billManual = r.status === 503 && r.body.code === "ai_config";
    r = await owner.call("GET", "/api/admin/overview");
    check("a billing problem at Anthropic sends hotels to manual mode and your console says so", billManual && /billing problem/.test((r.body.ai.problem || {}).message || ""), r.body.ai.problem);
    fake.state.mode = "badreq";
    r = await a.call("POST", "/api/ai", { kind: "json", action: "plate", prompt: "This photo shows an equipment data plate (nameplate) at a hotel.", images: [{ type: "image/jpeg", data: "QUJD" }] });
    const badCode = r.body.code;
    r = await owner.call("GET", "/api/admin/overview");
    const le = r.body.ai.lastError || {};
    check("any other AI failure is kept with Anthropic's own words for your console", badCode === "bad_request" && le.code === "bad_request" && le.status === 400 && le.action === "plate" && /Field required/.test(le.message), { badCode, le });
    check("and it's written to the server log", /AI plate failed: 400 bad_request: messages\.0\.content\.1\.text: Field required/.test(h.log()), h.log().slice(-400));
    fake.state.mode = "model404";
    r = await a.call("POST", "/api/ai", { kind: "json", action: "plan", prompt: PLAN_PROMPT });
    const modelManual = r.status === 503 && r.body.code === "ai_config";
    r = await owner.call("GET", "/api/admin/overview");
    check("a retired or mistyped model name sends hotels to manual mode and shows in your console", modelManual && /model name/.test((r.body.ai.problem || {}).message || ""), r.body.ai.problem);
    fake.state.mode = "ok";
    r = await a.call("POST", "/api/ai", { kind: "json", action: "plan", prompt: PLAN_PROMPT });
    const okAgain = r.status === 200;
    r = await owner.call("GET", "/api/admin/overview");
    check("the problem clears once AI works again", okAgain && r.body.ai.problem === null, r.body.ai.problem);

    // AI spending can't run past the allowance, even with many jobs at once (each is reserved until it's recorded)
    r = await owner.call("POST", "/api/admin/companies", { name: "Hotel C", adminEmail: "c@hotel.test", aiAllowance: 0.05 });
    const companyC = r.body.id, c = client(base);
    await c.call("POST", "/api/link", { token: new URL(r.body.link).searchParams.get("t"), name: "Cy", password: "hotel-c-password" });
    fake.state.delayMs = 300;
    const burst = await Promise.all(Array.from({ length: 30 }, () => c.call("POST", "/api/ai", { kind: "json", action: "chat", prompt: "No heat in 214" })));
    fake.state.delayMs = 0;
    {
      const okN = burst.filter(x => x.status === 200).length, budgetN = burst.filter(x => x.status === 409 && x.body.code === "budget").length;
      r = await c.call("GET", "/api/me");
      check("30 AI jobs at once can't spend past a $0.05 allowance", okN >= 1 && okN + budgetN === 30 && r.body.ai.spent <= 0.05 && r.body.ai.calls === okN, { okN, budgetN, spent: r.body.ai.spent, calls: r.body.ai.calls });
    }
    {
      // the person leaves while Anthropic is still working: Anthropic may bill it, so it counts
      const callsBefore = r.body.ai.calls, spentBefore = r.body.ai.spent, fakeBefore = fake.calls.length;
      fake.state.delayMs = 1500;
      const stop = new AbortController();
      const pend = fetch(base + "/api/ai", { method: "POST", signal: stop.signal, headers: { "content-type": "application/json", "x-plantkeep": "1", cookie: c.cookie }, body: JSON.stringify({ kind: "json", action: "chat", prompt: "Walk-in cooler is warm" }) }).catch(() => "stopped");
      await sleep(400); stop.abort(); await pend; await sleep(300);
      fake.state.delayMs = 0;
      r = await c.call("GET", "/api/me");
      check("an AI job cancelled after it reached Anthropic still counts toward the allowance", fake.calls.length === fakeBefore + 1 && r.body.ai.calls === callsBefore + 1 && r.body.ai.spent > spentBefore, { fake: fake.calls.length - fakeBefore, calls: r.body.ai.calls, callsBefore, spent: r.body.ai.spent, spentBefore });
    }
    await owner.call("PUT", "/api/admin/companies/" + companyC, { aiAllowance: 5 });
    await c.call("PUT", "/api/company", { laborRate: 0.36 });   // a troubleshooting answer (5 minutes) is then worth 3¢
    r = await c.call("POST", "/api/ai", { kind: "json", action: "chat", prompt: "No heat in 214" });
    {
      const shortOk = r.status === 200;
      r = await c.call("POST", "/api/ai", { kind: "text", action: "chat", messages: [{ role: "user", content: "y".repeat(50000) }, { role: "user", content: "y".repeat(50000) }] });
      check("a long AI request is priced by its real size (100,000 characters is about 6¢, more than the 3¢ it saves)", shortOk && r.status === 409 && r.body.code === "not_worth_it" && r.body.cost > 0.05 && Math.abs(r.body.value - 0.03) < 1e-9, { shortOk, s: r.status, b: r.body });
    }

    // team
    r = await a.call("POST", "/api/team/invite", { email: "tech@hotel.test", role: "member" });
    check("hotel admin invites a teammate", r.status === 200 && /\/login\?t=/.test(r.body.link) && r.body.users.length === 2 && r.body.users[1].pending === true);
    const tech = client(base);
    await tech.call("POST", "/api/link", { token: new URL(r.body.link).searchParams.get("t"), name: "Tim", password: "tech-password-1" });
    r = await tech.call("GET", "/api/data");
    check("teammate sees the hotel's records", r.body.collections.sites.length === 1);
    await a.call("PUT", "/api/company", { laborRate: 0.01 });
    const refusal = await tech.call("POST", "/api/ai", { kind: "json", action: "plan", prompt: PLAN_PROMPT });
    await a.call("PUT", "/api/company", { laborRate: 19 });
    check("an AI refusal shows a manager no cost or time value (the value is pay)", refusal.status === 409 && refusal.body.code === "not_worth_it" && refusal.body.cost === undefined && refusal.body.value === undefined, refusal.body);
    // roles
    const siteId = r.body.collections.sites[0].id;
    r = await tech.call("PUT", "/api/docs/sites/" + siteId, { data: { name: "x" } });
    check("a legacy member keeps full record access (same as manager)", r.status === 200);
    r = await a.call("POST", "/api/team/invite", { email: "tech2@hotel.test", role: "technician" });
    const t2 = client(base); await t2.call("POST", "/api/link", { token: new URL(r.body.link).searchParams.get("t"), name: "Tess", password: "tech-password-2" });
    r = await a.call("POST", "/api/team/invite", { email: "ro@hotel.test", role: "readonly" });
    const ro = client(base); await ro.call("POST", "/api/link", { token: new URL(r.body.link).searchParams.get("t"), name: "Gina", password: "ro-password-12" });
    r = await t2.call("PUT", "/api/docs/equipment/e-tech", { data: { name: "Pump", siteId } });
    check("a technician can save equipment", r.status === 200);
    r = await t2.call("PUT", "/api/docs/sites/" + siteId, { data: { name: "hacked" } });
    check("a technician can't change locations", r.status === 403);
    r = await t2.call("PUT", "/api/docs/templates/t1", { data: { name: "t" } });
    check("a technician can't save templates", r.status === 403);
    r = await t2.call("DELETE", "/api/docs/equipment/e-tech");
    check("a technician can't remove records", r.status === 403);
    r = await ro.call("GET", "/api/data");
    check("a read-only user sees everything", r.status === 200 && r.body.collections.equipment.length >= 1);
    r = await ro.call("PUT", "/api/docs/equipment/e-ro", { data: { name: "Nope", siteId } });
    check("a read-only user can't save anything", r.status === 403);
    r = await ro.call("DELETE", "/api/docs/equipment/e-tech");
    check("a read-only user can't remove anything", r.status === 403);
    r = await ro.call("POST", "/api/ai", { action: "test" });
    check("a read-only user can't use AI", r.status === 403);
    // vehicles are equipment records of kind "vehicle": the same role rules, AI allowance, export and console counts
    {
      const van = { name: "Shop van", kind: "vehicle", siteId, installYear: 2019, make: "Ford", model: "Transit 250", plate: "KS 123", vin: "1FTYR2CM0KKA12345", meter: 42000, meterStart: 42000, meterUnit: "miles", systemId: "vehicles", assetTypeId: "road-vehicle", regExpires: "2027-01-31",
        plan: { tasks: [{ id: "oil", title: "Change engine oil and filter", intervalDays: 182, intervalMeter: 5000, lastDone: null }] } };
      r = await t2.call("PUT", "/api/docs/equipment/v-tech", { data: van });
      check("vehicles: a technician can add a vehicle", r.status === 200);
      r = await t2.call("PUT", "/api/docs/equipment/v-tech", { data: { ...van, meter: 47600, plan: { tasks: [{ ...van.plan.tasks[0], lastDone: "2026-10-01", lastMeter: 47600 }] } } });
      const got = (await a.call("GET", "/api/data")).body.collections.equipment.find(e => e.id === "v-tech");
      check("vehicles: a technician can log a task with its mileage", r.status === 200 && got && got.data.meter === 47600 && got.data.plan.tasks[0].lastMeter === 47600, got && got.data);
      r = await t2.call("DELETE", "/api/docs/equipment/v-tech");
      check("vehicles: a technician can't remove a vehicle", r.status === 403);
      r = await ro.call("PUT", "/api/docs/equipment/v-ro", { data: { ...van, name: "Nope" } });
      check("vehicles: a read-only user can't add one", r.status === 403);
      r = await ro.call("PUT", "/api/docs/equipment/v-tech", { data: { ...van, meter: 1 } });
      check("vehicles: ... or change one", r.status === 403);
      const before = (await a.call("GET", "/api/me")).body.ai;
      r = await t2.call("POST", "/api/ai", { kind: "json", action: "plan", prompt: "You are an experienced fleet maintenance planner writing a preventive maintenance (PM) plan for one vehicle, to be done by the in-house maintenance engineer of a hotel.\nReply with only JSON" });
      const after = (await a.call("GET", "/api/me")).body.ai;
      check("vehicles: the AI vehicle plan comes back by mileage, with shop work apart", r.status === 200 && /"intervalMiles":5000/.test(r.body.text) && /"shop"/.test(r.body.text), r.body);
      check("vehicles: and counts toward the AI allowance as a plan job", after.calls === before.calls + 1 && after.spent > before.spent, { before, after });
      const ov = (await owner.call("GET", "/api/admin/overview")).body.companies.find(c => c.id === companyA);
      check("vehicles: the Master Console counts vehicles apart from equipment", ov.vehicles === 1 && ov.equipment === (await a.call("GET", "/api/data")).body.collections.equipment.length - 1, ov);
      const ex = await (await fetch(base + "/api/admin/companies/" + companyA + "/export", { headers: { cookie: owner.cookie } })).json();
      check("vehicles: an account export has the vehicle with its mileage and dates", (v => v && v.data.vin === "1FTYR2CM0KKA12345" && v.data.meter === 47600 && v.data.regExpires === "2027-01-31")(ex.collections.equipment.find(e => e.id === "v-tech")));
      r = await a.call("DELETE", "/api/docs/equipment/v-tech");
      check("vehicles: an Administrator can remove one", r.status === 200 && !(await a.call("GET", "/api/data")).body.collections.equipment.some(e => e.id === "v-tech"));
    }
    r = await ro.call("GET", "/api/me");
    check("everyone can see who is on the team (names only)", r.body.people.length >= 3 && r.body.people.every(p => p.email === undefined) && r.body.user.role === "readonly");
    const roId = (await a.call("GET", "/api/team")).body.users.find(u => u.email === "ro@hotel.test").id;
    r = await a.call("POST", "/api/team/role", { userId: roId, role: "manager" });
    check("an admin can change someone's role", r.status === 200 && r.body.users.find(u => u.id === roId).role === "manager");
    r = await ro.call("PUT", "/api/docs/equipment/e-ro", { data: { name: "Now ok", siteId } });
    check("the new role applies right away", r.status === 200);
    r = await t2.call("POST", "/api/team/role", { userId: roId, role: "admin" });
    check("only an admin can change roles", r.status === 403);
    check("and the message names the Administrator", r.body.message === "Only the Administrator can change roles.", r.body);
    const meId = (await a.call("GET", "/api/me")).body.user.id;
    r = await a.call("POST", "/api/team/role", { userId: meId, role: "readonly" });
    check("an admin can't demote themselves", r.status === 400);
    // general manager, pay, stamps, and who can hand out work
    r = await a.call("POST", "/api/team/invite", { email: "gm@hotel.test", role: "gm", name: "Gail", payRate: 31.5 });
    check("an admin invites a general manager, and no pay is kept for them", r.status === 200 && r.body.users.find(u => u.email === "gm@hotel.test").role === "gm" && r.body.users.find(u => u.email === "gm@hotel.test").pay_rate === null);
    const gm = client(base); await gm.call("POST", "/api/link", { token: new URL(r.body.link).searchParams.get("t"), name: "Gail", password: "gm-password-123" });
    r = await a.call("POST", "/api/team/invite", { email: "bad@hotel.test", payRate: 9999 });
    check("pay must be sensible", r.status === 400);
    r = await gm.call("GET", "/api/team");
    check("pay is only for administrators to see", r.status === 200 && r.body.users.every(u => u.pay_rate === undefined));
    check("a general manager's team list has no sign-in times and no default pay", r.body.users.every(u => u.last_login === undefined) && r.body.defaultRate === undefined, r.body);
    r = await a.call("GET", "/api/team");
    check("the Administrator's team list keeps sign-in times and the default pay", r.body.users.every(u => "last_login" in u) && r.body.defaultRate === 19, r.body);
    r = await gm.call("POST", "/api/team/pay", { userId: roId, rate: 40 });
    check("a general manager can't set pay", r.status === 403 && r.body.message === "Only the Administrator can set pay.", r.body);
    const gmId = (await a.call("GET", "/api/team")).body.users.find(u => u.email === "gm@hotel.test").id;
    r = await a.call("POST", "/api/team/pay", { userId: gmId, rate: 28 });
    check("pay can't be set for a general manager", r.status === 400);
    r = await a.call("POST", "/api/team/pay", { userId: roId, rate: 28 });
    check("an administrator sets someone's pay", r.status === 200 && r.body.users.find(u => u.id === roId).pay_rate === 28);
    r = await a.call("POST", "/api/team/pay", { userId: roId, rate: "" });
    check("an empty rate goes back to the default", r.status === 200 && r.body.users.find(u => u.id === roId).pay_rate === null);
    r = await t2.call("GET", "/api/team");
    check("a technician can't pull the team list", r.status === 403);
    r = await t2.call("GET", "/api/me");
    check("a technician's account info has no pay or spending figures", r.status === 200 && r.body.ai.laborRate === undefined && r.body.ai.jobs === undefined && r.body.ai.allowance === undefined);
    r = await gm.call("GET", "/api/me");
    check("a general manager sees no pay or spending figures either", r.body.ai.laborRate === undefined && r.body.ai.spent === undefined);
    r = await gm.call("PUT", "/api/docs/team/rules", { data: { rules: [{ id: "r1", userId: gmId, kind: "system", value: "HVAC" }] } });
    check("a general manager can divide the work", r.status === 200);
    r = await t2.call("PUT", "/api/docs/team/rules", { data: { rules: [] } });
    check("a technician can't divide the work", r.status === 403);
    r = await gm.call("PUT", "/api/docs/equipment/e-assign", { data: { name: "AHU", siteId, plan: { tasks: [{ id: "t1", title: "Filters", assignee: gmId }, { id: "t2", title: "Belts" }] } } });
    check("managers save equipment with assignments", r.status === 200);
    r = await t2.call("PUT", "/api/docs/equipment/e-assign", { data: { name: "AHU", siteId, plan: { tasks: [{ id: "t1", title: "Filters", assignee: "someone-else" }, { id: "t2", title: "Belts", assignee: "me" }] } } });
    r = await t2.call("GET", "/api/data");
    const ea = r.body.collections.equipment.find(e => e.id === "e-assign").data;
    check("a technician's save can't change who a task is assigned to", ea.plan.tasks.find(t => t.id === "t1").assignee === gmId && ea.plan.tasks.find(t => t.id === "t2").assignee === undefined);
    check("saved records say who saved them, set by the server", ea._meta && ea._meta.role === "technician" && ea._meta.name === "Tess" && !!ea._meta.at);
    r = await t2.call("PUT", "/api/docs/equipment/e-assign", { data: { ...ea, _meta: { by: "x", name: "Forged", role: "admin" }, _edits: [{ name: "Forged" }] } });
    r = await gm.call("GET", "/api/data"); const e2 = r.body.collections.equipment.find(e => e.id === "e-assign").data;
    check("a forged stamp is ignored", e2._meta.name === "Tess" && !e2._edits);
    r = await gm.call("PUT", "/api/docs/equipment/e-assign", { data: { ...e2, notes: "fixed by gm" } });
    r = await gm.call("GET", "/api/data"); const e3 = r.body.collections.equipment.find(e => e.id === "e-assign").data;
    check("a manager changing a technician's entry is noted", e3._meta.role === "gm" && e3._edits.length === 1 && e3._edits[0].name === "Gail" && e3._edits[0].role === "gm");
    await a.call("DELETE", "/api/docs/equipment/e-assign"); await a.call("DELETE", "/api/docs/team/rules");
    for(const u of (await a.call("GET", "/api/team")).body.users) if(/gm@/.test(u.email)) await a.call("POST", "/api/team/remove", { userId: u.id });
    // locations: one by default, more when BuildKeep adds them
    r = await a.call("PUT", "/api/docs/sites/s2", { data: { name: "Second building" } });
    check("a plan includes one location by default", r.status === 403 && r.body.code === "location_limit");
    r = await a.call("GET", "/api/me");
    check("the app knows how many locations the plan includes", r.body.company.maxSites === 1);
    check("a customer isn't on a free trial unless you start one", r.body.company.trialUntil === null);
    {
      const pdf = await fetch(base + "/api/forms/hotel.pdf", { headers: { cookie: a.cookie } });
      const head = Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString();
      check("a customer can download the printable log forms for a building type", pdf.status === 200 && pdf.headers.get("content-type") === "application/pdf" && head === "%PDF-" && /attachment/.test(pdf.headers.get("content-disposition")));
      check("... but not for a type that doesn't exist, or when signed out", (await fetch(base + "/api/forms/castle.pdf", { headers: { cookie: a.cookie } })).status === 404
        && (await fetch(base + "/api/forms/hotel.pdf")).status === 401 && (await fetch(base + "/api/forms/..%2Fpackage.json", { headers: { cookie: a.cookie } })).status === 404);
    }
    await owner.call("PUT", "/api/admin/companies/" + companyA, { trial: true });
    check("during a free trial the log forms don't download", (await fetch(base + "/api/forms/hotel.pdf", { headers: { cookie: a.cookie } })).status === 403);
    r = await a.call("POST", "/api/ai", { kind: "json", action: "plan", prompt: PLAN_PROMPT });
    check("during a free trial AI doesn't run", r.status === 409 && r.body.code === "ai_off", r);
    r = await a.call("GET", "/api/me");
    check("... and the app is told AI is a trial-locked feature", r.body.ai.state === "trial", r.body.ai);
    r = await a.call("GET", "/api/me");
    check("starting a free trial gives the app its last day, 14 days out", r.body.company.trialUntil === new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10), r.body.company);
    r = await owner.call("GET", "/api/admin/overview");
    check("the Master Console shows the trial", !!r.body.companies.find(x => x.id === companyA).trial_until);
    await owner.call("PUT", "/api/admin/companies/" + companyA, { trial: false });
    r = await a.call("GET", "/api/me");
    check("ending the trial opens full access", r.body.company.trialUntil === null && r.body.ai.state === "on", r.body.ai);
    r = await owner.call("PUT", "/api/admin/companies/" + companyA, { maxSites: 0 });
    check("the location count must be sensible", r.status === 400);
    await owner.call("PUT", "/api/admin/companies/" + companyA, { maxSites: 2 });
    r = await owner.call("GET", "/api/admin/overview");
    check("the Master Console shows locations used and included", (c => c && c.sites === 1 && c.max_sites === 2)(r.body.companies.find(x => x.id === companyA)));
    r = await a.call("PUT", "/api/docs/sites/s1", { data: { name: "Main building", state: "MO" } });
    check("editing an existing location is never blocked by the limit", r.status === 200);
    // per-location access
    r = await a.call("PUT", "/api/docs/sites/s2", { data: { name: "Second building" } });
    check("after BuildKeep adds a location, the customer can set it up", r.status === 200);
    await a.call("PUT", "/api/docs/equipment/e-s2", { data: { name: "Boiler", siteId: "s2" } });
    await a.call("PUT", "/api/docs/logs/s2", { data: { items: [] } });
    r = await t2.call("POST", "/api/team/sites", { userId: roId, sites: ["s2"] });
    check("only an admin can limit locations", r.status === 403);
    r = await a.call("POST", "/api/team/sites", { userId: roId, sites: ["nope"] });
    check("limits must name real locations", r.status === 400);
    r = await a.call("POST", "/api/team/sites", { userId: meId, sites: ["s2"] });
    check("admins can't be limited", r.status === 400 && r.body.message === "The Administrator always sees every location.", r.body);
    r = await a.call("POST", "/api/team/sites", { userId: roId, sites: ["s2"] });
    check("an admin limits someone to one location", r.status === 200 && JSON.stringify(r.body.users.find(u => u.id === roId).sites) === '["s2"]');
    r = await ro.call("GET", "/api/data");
    check("a limited person only gets that location's records", r.body.collections.sites.length === 1 && r.body.collections.sites[0].id === "s2"
      && r.body.collections.equipment.every(e => e.data.siteId === "s2") && r.body.collections.equipment.length === 1 && r.body.collections.logs.every(l => l.id === "s2"));
    r = await ro.call("GET", "/api/me");
    check("the app is told about the limit", JSON.stringify(r.body.user.sites) === '["s2"]');
    {
      // the work-division rules: a limited person sees and changes only their locations' rules (and sees the every-location ones)
      const roStream = openStream(base, ro.cookie, "ro-phone");
      await sleep(200);
      await a.call("PUT", "/api/docs/team/rules", { data: { rules: [
        { id: "rA", userId: meId, kind: "system", value: "hvac", siteId: null },
        { id: "rB", userId: meId, kind: "system", value: "hvac", siteId },
        { id: "rC", userId: roId, kind: "system", value: "plumbing", siteId: "s2" }] } });
      await sleep(300);
      const roRules = rulesOf((await ro.call("GET", "/api/data")).body);
      check("a limited person only gets the rules for every location and for their own locations", JSON.stringify(roRules.map(x => x.id)) === '["rA","rC"]', roRules);
      check("live updates of the rules leave out other locations' rules too", /"rC"/.test(roStream.text) && /"rA"/.test(roStream.text) && !/"rB"/.test(roStream.text), roStream.text.slice(-400));
      roStream.ctl.abort();
      r = await ro.call("PUT", "/api/docs/team/rules", { data: { rules: [roRules[0], { ...roRules[1], userId: meId }, { id: "rD", userId: roId, kind: "name", value: "boiler", siteId: "s2" }] } });
      let all = rulesOf((await a.call("GET", "/api/data")).body);
      check("a limited person's save changes only their locations' rules; the rest stay as they were, in order", r.status === 200 && JSON.stringify(all.map(x => x.id)) === '["rA","rC","rD","rB"]'
        && all.find(x => x.id === "rC").userId === meId && all.find(x => x.id === "rB").siteId === siteId && all.find(x => x.id === "rA").userId === meId, { s: r.status, all });
      const putRules = async rules => (await ro.call("PUT", "/api/docs/team/rules", { data: { rules } })).status;
      const roView = async () => rulesOf((await ro.call("GET", "/api/data")).body);
      const ids = list => JSON.stringify(list.map(x => x.id));
      let cur = await roView();
      const refused = [await putRules([...cur, { id: "rX", userId: roId, kind: "system", value: "hvac", siteId }]), (await ro.call("DELETE", "/api/docs/team/rules")).status];
      all = rulesOf((await a.call("GET", "/api/data")).body);
      check("a limited person can't add a rule for another location or remove all the rules", refused.every(s => s === 403) && ids(all) === '["rA","rC","rD","rB"]', { refused, all });
      // the every-location rule rA (hvac -> the Administrator) stays as it was set
      const removeA = await putRules(cur.filter(x => x.id !== "rA"));
      cur = await roView();
      const changeA = await putRules(cur.map(x => x.id === "rA" ? { ...x, userId: roId } : x));
      all = rulesOf((await a.call("GET", "/api/data")).body);
      const rA = all.filter(x => x.id === "rA");
      check("a limited person removing or changing a rule for every location leaves it as the Administrator set it", removeA === 200 && changeA === 200
        && rA.length === 1 && rA[0].userId === meId && rA[0].siteId === null && all.some(x => x.id === "rB" && x.siteId === siteId), { removeA, changeA, all });
      // The app's own way to add "hvac -> Gina" for someone who sees one location: no location picker, so it's sent for
      // every location, and the every-location hvac rule is dropped from the list. Only her location gets it.
      cur = await roView();
      const addZ = await putRules(cur.filter(x => !(x.kind === "system" && x.value === "hvac" && !x.siteId)).concat({ id: "rZ", userId: roId, kind: "system", value: "hvac", siteId: null }));
      all = rulesOf((await a.call("GET", "/api/data")).body);
      const hvac = all.filter(x => x.kind === "system" && x.value === "hvac");
      check("a rule a limited person adds for every location counts only at their location, replacing theirs for the same equipment there", addZ === 200
        && JSON.stringify(hvac.map(x => [x.id, x.userId === roId ? "ro" : x.userId === meId ? "me" : x.userId, x.siteId])) === JSON.stringify([["rZ~s2", "ro", "s2"], ["rA", "me", null], ["rB", "me", siteId]]), { addZ, all });
      await a.call("DELETE", "/api/docs/team/rules");
      // the team list: only people who share a location with them (people at every location count), and no sign-in times
      const t2Id = (await a.call("GET", "/api/team")).body.users.find(u => u.email === "tech2@hotel.test").id;
      await a.call("POST", "/api/team/sites", { userId: t2Id, sites: [siteId] });
      r = await ro.call("GET", "/api/team");
      const seen = r.status === 200 ? r.body.users.map(u => u.email) : [];
      check("a limited manager's team list shows only the people who share a location with them, with no sign-in times",
        !seen.includes("tech2@hotel.test") && ["a@hotel.test", "tech@hotel.test", "ro@hotel.test"].every(e => seen.includes(e)) && r.body.users.every(u => u.last_login === undefined && u.pay_rate === undefined), r.body);
      await a.call("POST", "/api/team/sites", { userId: t2Id, sites: [siteId, "s2"] });
    }
    r = await ro.call("PUT", "/api/docs/equipment/e-ro", { data: { name: "Sneak", siteId } });
    check("a limited person can't change another location's equipment", r.status === 403);
    r = await ro.call("PUT", "/api/docs/equipment/e-s2", { data: { name: "Boiler", siteId } });
    check("or move equipment to a location they can't see", r.status === 403);
    r = await ro.call("PUT", "/api/docs/equipment/e-new", { data: { name: "Pump", siteId: "s2" } });
    check("a limited person works normally at their location", r.status === 200);
    r = await ro.call("PUT", "/api/docs/sites/s3", { data: { name: "New" } });
    check("a limited person can't add locations", r.status === 403);
    r = await ro.call("DELETE", "/api/docs/equipment/e-tech");
    check("a limited person can't remove another location's records", r.status === 403);
    r = await ro.call("PUT", "/api/docs/logs/" + siteId, { data: { items: [] } });
    check("or another location's logs", r.status === 403);
    r = await a.call("POST", "/api/team/sites", { userId: roId, sites: [siteId, "s2"] });
    check("checking every location clears the limit", r.status === 200 && r.body.users.find(u => u.id === roId).sites === null);
    r = await ro.call("GET", "/api/data");
    check("and they see everything again", r.body.collections.sites.length === 2);
    await a.call("POST", "/api/team/sites", { userId: roId, sites: ["s2"] });
    await a.call("POST", "/api/team/role", { userId: roId, role: "admin" });
    r = await ro.call("GET", "/api/me");
    check("making someone an admin removes their limit", r.body.user.sites === null);
    await a.call("POST", "/api/team/role", { userId: roId, role: "manager" });
    for(const [c, id] of [["equipment", "e-s2"], ["equipment", "e-new"], ["logs", "s2"], ["sites", "s2"]]) await a.call("DELETE", `/api/docs/${c}/${id}`);
    for(const u of (await a.call("GET", "/api/team")).body.users) if(/tech2@|ro@/.test(u.email)) await a.call("POST", "/api/team/remove", { userId: u.id });
    await a.call("DELETE", "/api/docs/equipment/e-tech"); await a.call("DELETE", "/api/docs/equipment/e-ro");
    r = await tech.call("PUT", "/api/company", { aiMode: "off" });
    check("a teammate who isn't an admin can't change settings", r.status === 403);
    r = await tech.call("POST", "/api/team/invite", { email: "x@hotel.test" });
    check("a teammate who isn't an admin can't invite", r.status === 403);
    r = await a.call("POST", "/api/team/invite", { email: "TECH@hotel.test" });
    check("inviting someone who is already on this team is refused", r.status === 409 && r.body.code === "already_member" && r.body.message === "That person is already on this account's team.", r.body);
    const techId = (await a.call("GET", "/api/team")).body.users.find(u => u.email === "tech@hotel.test").id;
    r = await b.call("POST", "/api/team/remove", { userId: techId });
    check("another hotel's admin can't remove this teammate", r.status === 404);
    r = await a.call("POST", "/api/team/link", { userId: techId });
    check("admin can make a password reset link", r.status === 200 && /\/login\?t=/.test(r.body.link));
    r = await a.call("POST", "/api/team/remove", { userId: techId });
    check("admin removes a teammate", r.status === 200 && r.body.users.length === 1);
    r = await tech.call("GET", "/api/data");
    check("a removed teammate is signed out", r.status === 401);

    // password change
    const sA = openStream(base, a.cookie, "a-phone"), sA2 = openStream(base, a2.cookie, "a2-phone");
    await sleep(200);
    r = await a.call("POST", "/api/password", { current: "nope-nope-nope", next: "new-hotel-a-password" });
    check("password change needs the current password", r.status === 400);
    r = await a.call("POST", "/api/password", { current: "hotel-a-password", next: "new-hotel-a-password" });
    check("password changes", r.status === 200);
    await sleep(300);
    check("a password change closes other devices' live updates at once, but not this device's", sA2.ended && !sA.ended, { other: sA2.ended, self: sA.ended });
    sA.ctl.abort();
    r = await a2.call("GET", "/api/data");
    check("other devices are signed out after a password change", r.status === 401);
    r = await a.call("GET", "/api/data");
    check("this device stays signed in", r.status === 200);

    // owner tools
    r = await fetch(base + "/api/admin/backup", { headers: { cookie: owner.cookie } });
    const buf = Buffer.from(await r.arrayBuffer());
    check("owner downloads the whole database", r.status === 200 && buf.slice(0, 15).toString() === "SQLite format 3");
    r = await fetch(base + "/api/admin/companies/" + companyA + "/export", { headers: { cookie: owner.cookie } });
    const ex = await r.json();
    check("owner exports one hotel as a BuildKeep backup", ex.app === "BuildKeep" && ex.collections.sites.length === 1 && ex.collections.equipment.length === 2);
    r = await a.call("GET", "/api/admin/overview");
    check("hotel users can't open your console", r.status === 403);
    r = await owner.call("GET", "/api/admin/overview");
    const ca = r.body.companies.find(c => c.id === companyA);
    check("console shows each hotel's AI spend and equipment", ca && ca.spent > 0 && ca.equipment === 2 && r.body.ai.keySet === true, ca);
    await owner.call("PUT", "/api/admin/companies/" + companyA, { status: "suspended" });
    r = await a.call("GET", "/api/data");
    check("a paused hotel can't use the app", r.status === 403 && r.body.code === "suspended");
    await owner.call("PUT", "/api/admin/companies/" + companyA, { status: "active" });

    // delete a cancelled hotel
    r = await owner.call("POST", "/api/admin/companies", { name: "Hotel Zed", adminEmail: "z@hotel.test" });
    const zid = r.body.id, z = client(base);
    await z.call("POST", "/api/link", { token: new URL(r.body.link).searchParams.get("t"), name: "Zoe", password: "zoe-password-12" });
    await z.call("PUT", "/api/docs/equipment/zz1", { data: { name: "Boiler" } });
    r = await owner.call("DELETE", "/api/admin/companies/" + zid, { confirm: "Hotel Zed" });
    check("an active hotel can't be deleted (pause it first)", r.status === 409 && r.body.code === "not_paused");
    await owner.call("PUT", "/api/admin/companies/" + zid, { status: "suspended" });
    r = await owner.call("DELETE", "/api/admin/companies/" + zid, { confirm: "Hotel Z" });
    check("deleting needs the hotel's exact name", r.status === 400 && r.body.code === "confirm_mismatch");
    r = await owner.call("DELETE", "/api/admin/companies/" + zid, { confirm: "  hotel zed " });
    const delOk = r.status === 200;
    r = await owner.call("GET", "/api/admin/overview");
    const gone = !r.body.companies.some(c => c.id === zid);
    const zSession = (await z.call("GET", "/api/me")).status;
    const zLogin = (await client(base).call("POST", "/api/login", { email: "z@hotel.test", password: "zoe-password-12" })).status;
    check("a deleted hotel is gone with its people and sign-ins", delOk && gone && zSession === 401 && zLogin === 401, { delOk, gone, zSession, zLogin });
    r = await owner.call("POST", "/api/admin/companies", { name: "Hotel Zed again", adminEmail: "z@hotel.test" });
    check("its admin's email can be used again", r.status === 200);
    {
      const { DatabaseSync } = require("node:sqlite");
      const ro = new DatabaseSync(path.join(h.dataDir, "plantkeep.db"), { readOnly: true });
      const left = ro.prepare("SELECT COUNT(*) AS n FROM docs WHERE company_id = ?").get(zid).n;
      ro.close();
      check("its records are erased from the database", left === 0, left);
    }

    // sign-in limits and sign-out
    let okLogins = 0;
    for(let i = 0; i < 12; i++){ const r2 = await client(base).call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" }); if(r2.status === 200) okLogins++; }
    check("successful sign-ins never count toward a lockout", okLogins === 12, okLogins);
    let netLimited = false;
    for(let i = 0; i < 31; i++){ const r2 = await client(base).call("POST", "/api/login", { email: `nobody${i}@x.test`, password: "wrong-password-1" }, { "x-forwarded-for": "203.0.113.9" }); if(r2.status === 429) netLimited = true; }
    const blockedNet = (await client(base).call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" }, { "x-forwarded-for": "203.0.113.9" })).status;
    const otherNet = (await client(base).call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" }, { "x-forwarded-for": "198.51.100.7" })).status;
    check("30 wrong passwords from one network pause sign-in there, other networks unaffected", netLimited && blockedNet === 429 && otherNet === 200, { netLimited, blockedNet, otherNet });
    let limited = false;
    for(let i = 0; i < 12; i++){ r = await client(base).call("POST", "/api/login", { email: "b@hotel.test", password: "wrong-" + i + "-password" }); if(r.status === 429) limited = true; }
    check("repeated wrong passwords get locked out for a while", limited);
    {
      // the network is the last X-Forwarded-For address (the one the host's proxy adds); the ones before it can be made up
      let spoofLimited = false;
      for(let i = 0; i < 31; i++){ const r2 = await client(base).call("POST", "/api/login", { email: `spoof${i}@x.test`, password: "wrong-password-1" }, { "x-forwarded-for": `10.9.${i}.1, 203.0.113.50` }); if(r2.status === 429) spoofLimited = true; }
      check("a made-up address at the front of X-Forwarded-For doesn't get around the network limit", spoofLimited);
      // someone guessing a password from elsewhere can't lock the real person out (the Master Console owner included)
      for(let i = 0; i < 12; i++) await client(base).call("POST", "/api/login", { email: "owner@example.com", password: "wrong-" + i + "-password" }, { "x-forwarded-for": "203.0.113.66" });
      const guesser = (await client(base).call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" }, { "x-forwarded-for": "203.0.113.66" })).status;
      const realOwner = (await client(base).call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" }, { "x-forwarded-for": "198.51.100.30" })).status;
      check("wrong passwords pause one email only on the network they came from: the owner still signs in from their own", guesser === 429 && realOwner === 200, { guesser, realOwner });
    }
    {
      // signing out closes that device's live updates, and only that device's
      const a3 = client(base);
      await a3.call("POST", "/api/login", { email: "a@hotel.test", password: "new-hotel-a-password" });
      const sOut = openStream(base, a.cookie, "a-out"), sStay = openStream(base, a3.cookie, "a3-stay");
      await sleep(200);
      await a.call("POST", "/api/logout");
      await sleep(300);
      check("signing out closes that device's live updates, not the person's other devices'", sOut.ended && !sStay.ended, { out: sOut.ended, stay: sStay.ended });
      sStay.ctl.abort();
    }
    r = await a.call("GET", "/api/me");
    check("sign out works", r.status === 401);

    await new Promise(r2 => setTimeout(r2, 5500));
    const backups = fs.existsSync(path.join(h.dataDir, "backups")) ? fs.readdirSync(path.join(h.dataDir, "backups")) : [];
    check("a daily backup copy is written", backups.some(f => /^plantkeep-\d{4}-\d{2}-\d{2}\.db$/.test(f)), backups);
  }catch(e){ console.error("CRASH", e); results.push(false); }
  finally{
    const log = h.log();
    if(/Error|error/.test(log.replace(/\[buildkeep\] (listening|Owner account|shutting)[^\n]*\n/g, "").replace(/\[buildkeep\] (Anthropic turned down the API key|Your Anthropic credit)[^\n]*\n/g, ""))) console.log("server log:\n" + log);
    await h.stop();
  }

  // a server with PUBLIC_URL set, as on the live site
  const h2 = await start({ PUBLIC_URL: "https://app.example.com/" });
  try{
    const own = client(h2.base);
    let r = await own.call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" }, { origin: "https://app.example.com" });
    check("PUBLIC_URL: sign-in from your own domain works even if the host renames the request", r.status === 200, r);
    r = await client(h2.base).call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" }, { origin: "https://evil.example" });
    check("PUBLIC_URL: sign-in posted from another site is refused", r.status === 403);
    r = await own.call("POST", "/api/admin/companies", { name: "Hotel P", adminEmail: "p@hotel.test" });
    check("PUBLIC_URL: setup links use your domain", r.status === 200 && r.body.link.startsWith("https://app.example.com/login?t="), r.body);
  }catch(e){ console.error("CRASH", e); results.push(false); }
  finally{ await h2.stop(); }
  const h3 = await start({ PUBLIC_URL: "app.example.com" });
  try{
    const own = client(h3.base);
    await own.call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" });
    const r = await own.call("POST", "/api/admin/companies", { name: "Hotel Q", adminEmail: "q@hotel.test" });
    check("a PUBLIC_URL without https:// is ignored with a warning, and links still work", r.status === 200 && r.body.link.startsWith(h3.base + "/login?t=") && /PUBLIC_URL should look like/.test(h3.log()), { link: r.body.link, log: h3.log() });
  }catch(e){ console.error("CRASH", e); results.push(false); }
  finally{ await h3.stop(); }

  // owner locked out: a new ADMIN_PASSWORD with ADMIN_PASSWORD_RESET=1 replaces the old password on restart
  const keep = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "ffkeep-"));
  try{
    const h4 = await start({ DATA_DIR: keep });
    await h4.stop();
    const h5 = await start({ DATA_DIR: keep, ADMIN_PASSWORD: "brand-new-password-9", ADMIN_PASSWORD_RESET: "1" });
    try{
      let r = await client(h5.base).call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" });
      const oldRefused = r.status === 401;
      r = await client(h5.base).call("POST", "/api/login", { email: "owner@example.com", password: "brand-new-password-9" });
      check("a locked-out owner can reset their password with ADMIN_PASSWORD_RESET", oldRefused && r.status === 200 && /Owner password reset/.test(h5.log()), { status: r.status, log: h5.log() });
    }finally{ await h5.stop(); }
    const h6 = await start({ DATA_DIR: keep, ADMIN_PASSWORD: "another-password-7" });
    try{
      const r = await client(h6.base).call("POST", "/api/login", { email: "owner@example.com", password: "brand-new-password-9" });
      check("without ADMIN_PASSWORD_RESET a changed ADMIN_PASSWORD doesn't touch your password", r.status === 200);
    }finally{ await h6.stop(); }
  }catch(e){ console.error("CRASH", e); results.push(false); }
  finally{ fs.rmSync(keep, { recursive: true, force: true }); }

  // on Render without the disk setting, the server refuses to start instead of losing data on the next deploy
  {
    const { spawn } = require("node:child_process");
    const env = { ...process.env, RENDER: "true", PORT: "0" }; delete env.DATA_DIR;
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(__dirname, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; child.stdout.on("data", d => out += d); child.stderr.on("data", d => out += d);
    const code = await new Promise(res => { const t = setTimeout(() => { child.kill("SIGKILL"); res("timeout"); }, 8000); child.on("exit", c => { clearTimeout(t); res(c); }); });
    check("on Render without DATA_DIR the server won't start", code === 1 && /DATA_DIR isn't set/.test(out), { code, out });
  }
  const h7 = await start({ RENDER: "true" });
  try{
    const own = client(h7.base);
    await own.call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" });
    const r = await own.call("GET", "/api/admin/overview");
    check("on Render, a data folder that isn't a separate disk shows a warning in your console", /doesn't look like an attached disk/.test(r.body.warning || ""), r.body.warning);
  }catch(e){ console.error("CRASH", e); results.push(false); }
  finally{ await h7.stop(); }

  // storage per customer (STORAGE_LIMIT_MB, 50 MB unless set) and the hourly AI limit, on a small server
  const h8 = await start({ STORAGE_LIMIT_MB: "0.05", AI_MAX_CALLS_PER_HOUR: "3" });
  try{
    const own = client(h8.base);
    await own.call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" });
    let r = await own.call("POST", "/api/admin/companies", { name: "Hotel S", adminEmail: "s@hotel.test" });
    const s = client(h8.base);
    await s.call("POST", "/api/link", { token: new URL(r.body.link).searchParams.get("t"), name: "Sal", password: "hotel-s-password" });
    const blob = n => ({ name: "Big", notes: "z".repeat(n) });
    const first = (await s.call("PUT", "/api/docs/equipment/big1", { data: blob(30000) })).status;
    r = await s.call("PUT", "/api/docs/equipment/big2", { data: blob(30000) });
    check("each customer's storage has a limit: a save past it is refused with quota_exceeded", first === 200 && r.status === 413 && r.body.code === "quota_exceeded"
      && r.body.message === "This account's storage is full. Remove old records or contact support.buildkeeppro@gmail.com.", { first, s: r.status, b: r.body });
    const shrink = (await s.call("PUT", "/api/docs/equipment/big1", { data: blob(10000) })).status;
    const fits = (await s.call("PUT", "/api/docs/equipment/big2", { data: blob(30000) })).status;
    await s.call("DELETE", "/api/docs/equipment/big1");
    const afterDelete = (await s.call("PUT", "/api/docs/equipment/big3", { data: blob(15000) })).status;
    check("making a record smaller or removing one frees room", shrink === 200 && fits === 200 && afterDelete === 200, { shrink, fits, afterDelete });
    h8.fake.state.delayMs = 300;
    const hb = await Promise.all(Array.from({ length: 8 }, () => s.call("POST", "/api/ai", { kind: "json", action: "chat", prompt: "No heat in 214" })));
    h8.fake.state.delayMs = 0;
    const okH = hb.filter(x => x.status === 200).length, rl = hb.filter(x => x.status === 429 && x.body.code === "rate_limited").length;
    check("the hourly AI limit holds even with many jobs at once", okH === 3 && rl === 5, hb.map(x => x.status));
  }catch(e){ console.error("CRASH", e); results.push(false); }
  finally{ await h8.stop(); }

  // one person (one email, one password) in several accounts
  const h9 = await start();
  try{
    const { base } = h9, owner = client(base);
    await owner.call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" });
    const setup = async (link, name, pw) => { const c = client(base); await c.call("POST", "/api/link", { token: new URL(link).searchParams.get("t"), name, password: pw }); return c; };
    let r = await owner.call("POST", "/api/admin/companies", { name: "Xavier Hotel", adminEmail: "x@co.test", maxSites: 2 });
    const X = r.body.id, x = await setup(r.body.link, "Xena", "xavier-password-1");
    r = await owner.call("POST", "/api/admin/companies", { name: "Yellow Inn", adminEmail: "y@co.test", trial: true });
    const Y = r.body.id, y = await setup(r.body.link, "Yuri", "yellow-password-1");
    check("a customer created as a free trial starts in it", !!(await y.call("GET", "/api/me")).body.company.trialUntil);
    {
      // online signup: Stripe sends the customer to /welcome, which opens their account from the checkout
      const anon = client(base), fs9 = h9.fake, now = Math.floor(Date.now() / 1000);
      const cs = (over = {}) => ({ id: "x", object: "checkout.session", status: "complete", mode: "subscription", created: now, metadata: { tier: "s25k" }, customer: "cus_test1",
        customer_details: { email: "Pat@NewHotel.test", business_name: "New Hotel", name: "Pat Smith", phone: "+15555550100" }, subscription: { id: "sub_1", status: "trialing" }, ...over });
      fs9.state.checkouts = { cs_test_newhotel123456: cs(), cs_test_unfinished1234: cs({ status: "open" }), cs_test_xavier12345678: cs({ customer_details: { email: "x@co.test", business_name: "Xavier Annex" } }),
        cs_test_oldcheckout12345: cs({ created: now - 40 * 86400 }) };
      let w = await anon.call("POST", "/api/welcome", { sessionId: "nope" });
      check("the welcome page needs a real checkout id", w.status === 400);
      w = await anon.call("POST", "/api/welcome", { sessionId: "cs_test_missing12345678" });
      check("a checkout Stripe doesn't know opens nothing", w.status === 404);
      w = await anon.call("POST", "/api/welcome", { sessionId: "cs_test_unfinished1234" });
      check("an unfinished checkout opens nothing", w.status === 409);
      w = await anon.call("POST", "/api/welcome", { sessionId: "cs_test_oldcheckout12345" });
      check("a checkout older than 30 days opens nothing", w.status === 410);
      w = await anon.call("POST", "/api/welcome", { sessionId: "cs_test_newhotel123456" });
      await sleep(300);
      const al = fs9.alerts.find(x => /New free trial: New Hotel/.test(x.title));
      check("you get an alert (phone and email) when someone starts a free trial", !!al && al.topic === "bk-test-alerts" && al.email === "owner@example.com" && /10,001 to 25,000/.test(al.message)
        && /pat@newhotel\.test · \+15555550100/.test(al.message) && /Trial ends/.test(al.message) && /\/admin$/.test(al.click), fs9.alerts);
      check("a finished checkout opens the account and hands back a password setup link", w.status === 200 && w.body.kind === "setup" && /\/login\?t=/.test(w.body.link) && w.body.company === "New Hotel" && w.body.email === "pat@newhotel.test" && !!w.body.trialUntil, w.body);
      let ov = (await owner.call("GET", "/api/admin/overview")).body.companies.filter(c => c.name === "New Hotel");
      check("the new customer shows in the Master Console with its plan, AI allowance and trial", ov.length === 1 && ov[0].ai_allowance === 5 && ov[0].max_sites === 1 && !!ov[0].trial_until
        && /Signed up online .*10,001 to 25,000 sq ft · \$19\/mo .*\+15555550100 .*cus_test1/.test(ov[0].notes), ov);
      const callsBefore = fs9.stripeCalls.length;
      const w2 = await anon.call("POST", "/api/welcome", { sessionId: "cs_test_newhotel123456" });
      ov = (await owner.call("GET", "/api/admin/overview")).body.companies.filter(c => c.name === "New Hotel");
      await sleep(200);
      check("opening the welcome page again sends no second alert", fs9.alerts.filter(x => /New Hotel/.test(x.title)).length === 1);
      check("opening the welcome page again makes no second account and doesn't ask Stripe again", w2.status === 200 && w2.body.kind === "setup" && ov.length === 1 && fs9.stripeCalls.length === callsBefore);
      check("... and the newer setup link replaces the older one", (await anon.call("GET", "/api/link?t=" + new URL(w.body.link).searchParams.get("t"))).status === 404);
      const pat = await setup(w2.body.link, "Pat", "pat-password-123");
      check("the new Administrator sets a password and is in their account", (await pat.call("GET", "/api/me")).body.company.name === "New Hotel");
      w = await anon.call("POST", "/api/welcome", { sessionId: "cs_test_newhotel123456" });
      check("once the password is set, the welcome page only points to sign in", w.status === 200 && w.body.kind === "signin" && /\/login$/.test(w.body.link));
      w = await anon.call("POST", "/api/welcome", { sessionId: "cs_test_xavier12345678" });
      check("someone who already has a sign-in gets the new account added to it", w.status === 200 && w.body.kind === "signin"
        && (await x.call("GET", "/api/me")).body.accounts.some(a => a.name === "Xavier Annex"));
      {   // remove it again so the account tests below see what they expect
        const xa = (await owner.call("GET", "/api/admin/overview")).body.companies.find(c => c.name === "Xavier Annex");
        await owner.call("PUT", "/api/admin/companies/" + xa.id, { status: "suspended" });
        await owner.call("DELETE", "/api/admin/companies/" + xa.id, { confirm: "Xavier Annex" });
      }
      fs9.state.stripeDown = true; fs9.state.checkouts.cs_test_downtime1234567 = cs();
      w = await anon.call("POST", "/api/welcome", { sessionId: "cs_test_downtime1234567" });
      check("if Stripe can't be reached, the page says to try again", w.status === 502);
      await anon.call("POST", "/api/welcome", { sessionId: "cs_test_downtime1234567" }); await sleep(300);
      check("... and you get one alert to add that customer by hand", fs9.alerts.filter(x => /Signup needs you/.test(x.title) && /cs_test_downtime1234567/.test(x.message)).length === 1, fs9.alerts.map(x => x.title));
      fs9.state.stripeDown = false;

      // ---------- Stripe webhook: billing changes after signup ----------
      const crypto = require("node:crypto");
      let evn = 0;
      const hook = async (type, object, opts = {}) => {
        const ev = { id: opts.id || "evt_test_" + (++evn), type, created: Math.floor(Date.now() / 1000), data: { object } };
        const raw = JSON.stringify(ev), t = opts.t || Math.floor(Date.now() / 1000);
        const sig = opts.sig || `t=${t},v1=${crypto.createHmac("sha256", opts.secret || "whsec_testsecret123").update(`${t}.${raw}`).digest("hex")}`;
        const r = await fetch(base + "/api/stripe/webhook", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": sig }, body: raw });
        return { status: r.status, body: await r.json().catch(() => null) };
      };
      const nh = async () => (await owner.call("GET", "/api/admin/overview")).body.companies.find(c => c.name === "New Hotel");
      const alertsFor = re => fs9.alerts.filter(x => re.test(x.title)).length;
      check("online signup saves the Stripe customer and subscription", (c => c.stripe_customer === "cus_test1" && c.stripe_subscription === "sub_1")(await nh()));
      check("a webhook without Stripe's signature is refused", (await fetch(base + "/api/stripe/webhook", { method: "POST", body: "{}" })).status === 400
        && (await hook("invoice.paid", { customer: "cus_test1", amount_paid: 3900 }, { secret: "whsec_wrong" })).status === 400
        && (await hook("invoice.paid", { customer: "cus_test1", amount_paid: 3900 }, { t: Math.floor(Date.now() / 1000) - 3600 })).status === 400
        && !!(await nh()).trial_until);
      w = await hook("invoice.paid", { customer: "cus_nobody", amount_paid: 900 });
      check("events for customers BuildKeep doesn't know are accepted and ignored", w.status === 200 && w.body.handled === false);
      w = await hook("invoice.paid", { customer: "cus_test1", amount_paid: 0 });
      check("the $0 invoice at the start of a trial doesn't end the trial", w.status === 200 && !!(await nh()).trial_until);
      await hook("customer.subscription.updated", { id: "sub_1", customer: "cus_test1", status: "trialing", cancel_at_period_end: true, cancel_at: Math.floor(Date.now() / 1000) + 10 * 86400 }, { id: "evt_cancel_sched" });
      await sleep(250);
      check("a cancellation scheduled in Stripe shows on the customer and alerts you", /^Cancels /.test((await nh()).billing_note) && alertsFor(/Cancellation: New Hotel/) === 1);
      w = await hook("customer.subscription.updated", { id: "sub_1", customer: "cus_test1", status: "trialing", cancel_at_period_end: true, cancel_at: Math.floor(Date.now() / 1000) + 10 * 86400 }, { id: "evt_cancel_sched" });
      await sleep(250);
      check("the same event sent twice is only handled once", w.status === 200 && w.body.duplicate === true && alertsFor(/Cancellation: New Hotel/) === 1);
      await hook("customer.subscription.updated", { id: "sub_1", customer: "cus_test1", status: "trialing", cancel_at_period_end: false, cancel_at: null });
      check("taking the cancellation back clears the note", (await nh()).billing_note === "");
      await hook("invoice.paid", { customer: "cus_test1", amount_paid: 3900, parent: { subscription_details: { subscription: "sub_1" } } }); await sleep(250);
      check("the first real payment ends the free trial and tells you", (c => !c.trial_until && c.status === "active")(await nh()) && alertsFor(/^Paid: New Hotel/) === 1
        && (await pat.call("GET", "/api/me")).body.company.trialUntil === null);
      await hook("invoice.payment_failed", { customer: "cus_test1", amount_due: 3900 }); await sleep(250);
      check("a failed payment flags the customer and alerts you", /^Payment of \$39 failed/.test((await nh()).billing_note) && (await nh()).status === "active" && alertsFor(/Payment failed: New Hotel/) === 1);
      await hook("customer.subscription.deleted", { id: "sub_1", customer: "cus_test1", status: "canceled", ended_at: Math.floor(Date.now() / 1000) }); await sleep(250);
      check("a canceled subscription pauses the account and alerts you", (c => c.status === "suspended" && c.billing_paused === 1 && /^Subscription canceled/.test(c.billing_note))(await nh()) && alertsFor(/^Canceled: New Hotel/) === 1
        && (await pat.call("GET", "/api/data")).status !== 200);
      await hook("customer.subscription.updated", { id: "sub_1", customer: "cus_test1", status: "canceled" }); await sleep(250);
      check("a second cancel event for the same subscription doesn't alert again", alertsFor(/^Canceled: New Hotel/) === 1);
      await hook("invoice.paid", { customer: "cus_test1", amount_paid: 3900 }); await sleep(250);
      check("a new payment turns an account Stripe paused back on", (c => c.status === "active" && c.billing_paused === 0 && c.billing_note === "")(await nh()) && alertsFor(/^Paid again: New Hotel/) === 1);
      {   // an account you paused yourself stays paused when a payment comes in
        const id = (await nh()).id;
        await owner.call("PUT", "/api/admin/companies/" + id, { status: "suspended" });
        await hook("invoice.paid", { customer: "cus_test1", amount_paid: 3900 });
        check("a pause you made in the Master Console isn't undone by a payment", (await nh()).status === "suspended");
        await owner.call("PUT", "/api/admin/companies/" + id, { status: "active" });
        r = await owner.call("PUT", "/api/admin/companies/" + id, { stripeCustomer: "not-a-customer" });
        check("the Master Console only takes a real-looking Stripe customer ID", r.status === 400);
        await owner.call("PUT", "/api/admin/companies/" + id, { stripeCustomer: "cus_manual12345" });
        await hook("invoice.payment_failed", { customer: "cus_manual12345", amount_due: 900 });
        check("a Stripe customer ID entered by hand links that customer's updates", /^Payment of \$9 failed/.test((await nh()).billing_note));
        await owner.call("PUT", "/api/admin/companies/" + id, { billingNote: "" });
        check("you can clear the billing note", (await nh()).billing_note === "");
      }

      // ---------- checkout.session.completed: the buyer who closes the tab before the welcome page ----------
      const byName = async name => (await owner.call("GET", "/api/admin/overview")).body.companies.filter(c => c.name === name);
      const cso = (id, over = {}) => ({ id, object: "checkout.session", status: "complete", mode: "subscription", created: Math.floor(Date.now() / 1000), metadata: { tier: "s50k" },
        customer: "cus_" + id.slice(8, 20), amount_total: 0, customer_details: { email: id.slice(8, 16) + "@buyer.test", business_name: "Biz " + id.slice(8, 16), phone: "+15555550111" }, subscription: "sub_" + id.slice(8, 20), ...over });
      // webhook first
      fs9.state.checkouts.cs_test_hookfirst12345 = { ...cso("cs_test_hookfirst12345"), subscription: { id: "sub_hookfirst123", status: "trialing" } };
      const callsHook = fs9.stripeCalls.length;
      w = await hook("checkout.session.completed", cso("cs_test_hookfirst12345"), { id: "evt_cs_hookfirst" }); await sleep(250);
      let hf = await byName("Biz hookfirs");
      check("a paid checkout whose buyer never reaches the welcome page still opens the account, from the webhook", w.status === 200 && w.body.created === true && hf.length === 1
        && hf[0].ai_allowance === 6 && hf[0].max_sites === 1 && !!hf[0].trial_until && hf[0].stripe_customer === "cus_hookfirst123" && hf[0].stripe_subscription === "sub_hookfirst123"
        && fs9.stripeCalls.length === callsHook + 1, { w: w.body, hf });
      const hfAlert = fs9.alerts.filter(x => x.title === "New free trial: Biz hookfirs");
      check("... you get one alert with their business name, plan and email", hfAlert.length === 1 && /Biz hookfirs · 25,001 to 50,000/.test(hfAlert[0].message) && /hookfirs@buyer\.test/.test(hfAlert[0].message) && /setup link/.test(hfAlert[0].message), hfAlert);
      check("... and their card in the Master Console says they haven't set a password, with their setup link a click away",
        hf[0].admin_pending === 1 && hf[0].admin_email === "hookfirs@buyer.test" && /\/login\?t=/.test((await owner.call("POST", "/api/admin/link", { userId: hf[0].admin_id })).body.link));
      w = await hook("checkout.session.completed", cso("cs_test_hookfirst12345"), { id: "evt_cs_hookfirst" }); await sleep(200);
      check("the same checkout event sent twice is handled once", w.status === 200 && w.body.duplicate === true && (await byName("Biz hookfirs")).length === 1 && fs9.alerts.filter(x => x.title === "New free trial: Biz hookfirs").length === 1);
      const callsBeforeWelcome = fs9.stripeCalls.length;
      w = await anon.call("POST", "/api/welcome", { sessionId: "cs_test_hookfirst12345" }); await sleep(200);
      check("if the buyer reaches the welcome page later, it still hands them their setup link, with no second account or alert", w.status === 200 && w.body.kind === "setup" && /\/login\?t=/.test(w.body.link)
        && w.body.company === "Biz hookfirs" && (await byName("Biz hookfirs")).length === 1 && fs9.alerts.filter(x => x.title === "New free trial: Biz hookfirs").length === 1 && fs9.stripeCalls.length === callsBeforeWelcome);
      // welcome first
      fs9.state.checkouts.cs_test_welcfirst12345 = { ...cso("cs_test_welcfirst12345"), subscription: { id: "sub_welcfirst123", status: "trialing" } };
      w = await anon.call("POST", "/api/welcome", { sessionId: "cs_test_welcfirst12345" });
      const callsAfterWelcome = fs9.stripeCalls.length;
      const w2b = await hook("checkout.session.completed", cso("cs_test_welcfirst12345"), { id: "evt_cs_welcfirst" }); await sleep(250);
      check("when the welcome page comes first, the webhook that follows makes no second account or alert and doesn't ask Stripe again", w.status === 200 && w2b.status === 200 && w2b.body.handled === true && w2b.body.created === false
        && (await byName("Biz welcfirs")).length === 1 && fs9.alerts.filter(x => x.title === "New free trial: Biz welcfirs").length === 1 && fs9.stripeCalls.length === callsAfterWelcome);
      // both at once
      fs9.state.checkouts.cs_test_together123456 = { ...cso("cs_test_together123456"), subscription: { id: "sub_together1234", status: "trialing" } };
      fs9.state.delayMs = 0;
      await Promise.all([hook("checkout.session.completed", cso("cs_test_together123456"), { id: "evt_cs_together" }), anon.call("POST", "/api/welcome", { sessionId: "cs_test_together123456" }),
        hook("checkout.session.completed", cso("cs_test_together123456"), { id: "evt_cs_together" })]);
      await sleep(250);
      check("the webhook (sent twice) and the welcome page all at once still make one account and one alert", (await byName("Biz together")).length === 1 && fs9.alerts.filter(x => x.title === "New free trial: Biz together").length === 1);
      // Stripe unreachable: answered 502 and left unrecorded, so Stripe's retry opens the account
      fs9.state.checkouts.cs_test_retrylater1234 = { ...cso("cs_test_retrylater1234"), subscription: { id: "sub_retry", status: "trialing" } };
      fs9.state.stripeDown = true;
      w = await hook("checkout.session.completed", cso("cs_test_retrylater1234"), { id: "evt_cs_retry" });
      fs9.state.stripeDown = false;
      const w3b = await hook("checkout.session.completed", cso("cs_test_retrylater1234"), { id: "evt_cs_retry" });
      check("if Stripe can't be reached the webhook answers 502 so Stripe sends it again, and the retry opens the account", w.status === 502 && w3b.status === 200 && w3b.body.created === true && (await byName("Biz retrylat")).length === 1);
      // Stripe has no copy to read: the event's own checkout is used, and a $0 subscription checkout counts as a free trial
      w = await hook("checkout.session.completed", cso("cs_test_fromevent12345", { metadata: { tier: "home" } }), { id: "evt_cs_fromevent" });
      const fe = await byName("Biz fromeven");
      check("without a readable copy in Stripe, the event's own checkout opens the account, a $0 checkout as a free trial", w.status === 200 && w.body.created === true && fe.length === 1 && !!fe[0].trial_until && fe[0].ai_allowance === 1);
      w = await hook("checkout.session.completed", cso("cs_test_unfinished9999", { status: "open" }), { id: "evt_cs_open" });
      check("an unfinished or one-time checkout opens nothing", w.status === 200 && w.body.created === false && (await byName("Biz unfinish")).length === 0
        && (await hook("checkout.session.completed", cso("cs_test_onetimepay9999", { mode: "payment" }))).body.created === false);
    }
    await x.call("PUT", "/api/docs/sites/xs1", { data: { name: "X main" } }); await x.call("PUT", "/api/docs/sites/xs2", { data: { name: "X annex" } });
    await y.call("PUT", "/api/docs/sites/ys1", { data: { name: "Y main" } });
    r = await x.call("POST", "/api/team/invite", { email: "pat@co.test", name: "Pat", role: "technician", payRate: 20, sites: ["xs2"] });
    check("a new person gets a setup link, with the role, pay and locations given", r.status === 200 && /\/login\?t=/.test(r.body.link)
      && (u => u && u.role === "technician" && u.pay_rate === 20 && JSON.stringify(u.sites) === '["xs2"]')(r.body.users.find(u => u.email === "pat@co.test")), r.body);
    const pat0 = await setup(r.body.link, "Pat", "pat-password-123");
    const newInvite = await y.call("POST", "/api/team/invite", { email: "nora@co.test", role: "readonly" });
    r = await y.call("POST", "/api/team/invite", { email: "Pat@co.test", name: "Someone else", role: "manager", payRate: 30 });
    const patY = r.body.users && r.body.users.find(u => u.email === "pat@co.test");
    check("inviting an email that has a sign-in elsewhere adds them to this account with a plain sign-in link", r.status === 200 && r.body.link === base + "/login"
      && patY && patY.role === "manager" && patY.pay_rate === 30 && patY.pending === false && patY.name === "Pat", r.body);
    check("the reply looks the same for a new email and one used elsewhere", newInvite.status === 200
      && JSON.stringify(Object.keys(newInvite.body).sort()) === JSON.stringify(Object.keys(r.body).sort()) && typeof newInvite.body.link === "string", { a: Object.keys(newInvite.body), b: Object.keys(r.body) });
    r = await y.call("POST", "/api/team/invite", { email: "pat@co.test", role: "technician" });
    check("inviting someone already on this account's team is refused", r.status === 409 && r.body.code === "already_member", r.body);

    // signs in once, sees both accounts
    const pat = client(base);
    r = await pat.call("POST", "/api/login", { email: "pat@co.test", password: "pat-password-123" });
    check("a person in two accounts signs in once and goes to the app", r.status === 200 && r.body.next === "/");
    r = await pat.call("GET", "/api/me");
    const names = (r.body.accounts || []).map(a => a.name + ":" + a.role).sort().join(",");
    check("/api/me lists both accounts, with the role in each, and the current one", names === "Xavier Hotel:technician,Yellow Inn:manager" && r.body.current === X
      && r.body.company.id === X && r.body.user.role === "technician" && JSON.stringify(r.body.user.sites) === '["xs2"]' && r.body.accounts.every(a => a.paused === false), r.body);
    r = await pat.call("GET", "/api/data");
    check("records come from the current account only", JSON.stringify(r.body.collections.sites.map(s => s.id)) === '["xs2"]', r.body.collections.sites);
    r = await pat.call("PUT", "/api/docs/sites/xs2", { data: { name: "renamed" } });
    check("the role in the current account applies (a technician here can't change locations)", r.status === 403);
    r = await pat.call("POST", "/api/switch", { companyId: "nope" });
    const r2 = await x.call("POST", "/api/switch", { companyId: Y });
    check("switching only works to an account the person belongs to", r.status === 404 && r2.status === 404);

    // switching
    const patStream = openStream(base, pat.cookie, "pat-phone");
    await sleep(200);
    r = await pat.call("POST", "/api/switch", { companyId: Y });
    await sleep(300);
    check("switching moves the sign-in to the other account and closes this device's live updates so they reconnect", r.status === 200 && patStream.ended, { s: r.status, ended: patStream.ended });
    r = await pat.call("GET", "/api/me");
    check("after switching, /api/me shows the other account with that role", r.body.current === Y && r.body.company.name === "Yellow Inn" && r.body.user.role === "manager" && r.body.user.sites === null, r.body);
    r = await pat.call("GET", "/api/data");
    check("after switching, only the other account's records come back", JSON.stringify(r.body.collections.sites.map(s => s.id)) === '["ys1"]', r.body.collections.sites);
    r = await pat.call("PUT", "/api/docs/sites/ys1", { data: { name: "Y main, renamed by Pat" } });
    const patSave = r.status;
    const xData = (await x.call("GET", "/api/data")).body.collections.sites.map(s => s.data.name).sort().join(",");
    const yData = (await y.call("GET", "/api/data")).body.collections.sites.map(s => s.data.name).join(",");
    check("a manager in this account saves here, and the other account is untouched", patSave === 200 && xData === "X annex,X main" && yData === "Y main, renamed by Pat", { patSave, xData, yData });
    r = await pat.call("GET", "/api/data", undefined, { "x-company": X });
    const stale = await pat.call("PUT", "/api/docs/sites/xs9", { data: { name: "from an old tab" } }, { "x-company": X });
    check("a tab still showing the other account is told to reload instead of reading or saving here", r.status === 409 && r.body.code === "account_changed" && stale.status === 409
      && !(await y.call("GET", "/api/data")).body.collections.sites.some(s => s.id === "xs9"), { r: r.status, stale: stale.status });
    r = await pat.call("GET", "/api/data", undefined, { "x-company": Y });
    check("the matching account goes through", r.status === 200);
    const patY2 = client(base);
    await patY2.call("POST", "/api/login", { email: "pat@co.test", password: "pat-password-123" });
    check("the next sign-in opens the account used most recently", (await patY2.call("GET", "/api/me")).body.current === Y);

    // pay and roles are per account
    const xTeam = (await x.call("GET", "/api/team")).body.users.find(u => u.email === "pat@co.test");
    const yTeam = (await y.call("GET", "/api/team")).body.users.find(u => u.email === "pat@co.test");
    check("each account has its own role and pay for the same person", xTeam.role === "technician" && xTeam.pay_rate === 20 && yTeam.role === "manager" && yTeam.pay_rate === 30, { xTeam, yTeam });
    await y.call("POST", "/api/team/pay", { userId: yTeam.id, rate: 31 });
    await y.call("POST", "/api/team/role", { userId: yTeam.id, role: "technician" });
    const xAfter = (await x.call("GET", "/api/team")).body.users.find(u => u.email === "pat@co.test");
    check("changing pay or role in one account leaves the other alone", xAfter.pay_rate === 20 && xAfter.role === "technician" && (await pat.call("GET", "/api/me")).body.user.role === "technician", xAfter);
    await y.call("POST", "/api/team/role", { userId: yTeam.id, role: "manager" });
    r = await x.call("POST", "/api/team/remove", { userId: (await y.call("GET", "/api/team")).body.users.find(u => u.email === "y@co.test").id });
    check("an account's Administrator can't touch someone who isn't on its team", r.status === 404);
    r = await x.call("POST", "/api/team/link", { userId: xTeam.id });
    const reset = await client(base).call("GET", "/api/link?t=" + encodeURIComponent(new URL(r.body.link).searchParams.get("t")));
    check("a password reset link still works for someone in two accounts (one password for both)", r.status === 200 && reset.status === 200 && reset.body.kind === "reset", { r: r.body, reset: reset.body });

    // removed from one account: still in the other
    const patStream2 = openStream(base, pat.cookie, "pat-phone2");
    await sleep(200);
    r = await y.call("POST", "/api/team/remove", { userId: yTeam.id });
    await sleep(300);
    check("removing a person from one account closes their live updates there", r.status === 200 && !r.body.users.some(u => u.email === "pat@co.test") && patStream2.ended, { s: r.status, ended: patStream2.ended });
    r = await pat.call("GET", "/api/me");
    const meAfter = r.body;
    r = await pat.call("GET", "/api/data");
    check("a device that was in the removed account moves to their other account, with none of the removed account's records", meAfter.current === X && meAfter.accounts.length === 1
      && meAfter.user.role === "technician" && r.status === 200 && JSON.stringify(r.body.collections.sites.map(s => s.id)) === '["xs2"]', { meAfter, sites: r.body.collections && r.body.collections.sites });
    r = await pat.call("POST", "/api/switch", { companyId: Y });
    check("and can't switch back to it", r.status === 404);
    r = await client(base).call("POST", "/api/login", { email: "pat@co.test", password: "pat-password-123" });
    check("they still sign in with the same password", r.status === 200 && r.body.next === "/");

    // removed from the last account: the person is gone
    r = await x.call("POST", "/api/team/remove", { userId: xTeam.id });
    const gone = (await pat.call("GET", "/api/me")).status, login = (await client(base).call("POST", "/api/login", { email: "pat@co.test", password: "pat-password-123" })).status;
    check("removing a person from their last account deletes them and signs them out", r.status === 200 && gone === 401 && login === 401 && (await pat0.call("GET", "/api/data")).status === 401, { s: r.status, gone, login });
    r = await y.call("POST", "/api/team/invite", { email: "pat@co.test", role: "technician" });
    check("their email starts fresh: inviting it again gives a setup link", r.status === 200 && /\/login\?t=/.test(r.body.link));

    // Master Console: a new customer whose Administrator already has a sign-in
    r = await owner.call("POST", "/api/admin/companies", { name: "Zinc Lodge", adminEmail: "X@co.test", adminName: "Not used" });
    const Z = r.body.id;
    check("a new customer with an existing Administrator email gets a sign-in link instead of a setup link", r.status === 200 && r.body.link === base + "/login" && r.body.existing === true, r.body);
    r = await owner.call("GET", "/api/admin/companies/" + Z + "/users");
    check("the Master Console's People list for the new customer shows them as its Administrator", r.body.users.length === 1 && r.body.users[0].email === "x@co.test" && r.body.users[0].role === "admin" && r.body.users[0].pending === false, r.body);
    r = await owner.call("GET", "/api/admin/overview");
    check("the Master Console counts people per customer from their accounts", r.body.companies.find(c => c.id === Z).users === 1 && r.body.companies.find(c => c.id === X).users === 1, r.body.companies.map(c => [c.name, c.users]));
    r = await x.call("GET", "/api/me");
    check("the Administrator now has both accounts, still in the one they were using", r.body.accounts.length === 2 && r.body.accounts.every(a => a.role === "admin") && r.body.current === X, r.body.accounts);
    await x.call("POST", "/api/switch", { companyId: Z });
    r = await x.call("POST", "/api/team/invite", { email: "zoe@co.test", role: "technician" });
    await setup(r.body.link, "Zoe", "zoe-password-123");
    await x.call("PUT", "/api/docs/sites/zs1", { data: { name: "Z main" } });
    // a paused account is listed but can't be switched to
    await owner.call("PUT", "/api/admin/companies/" + Z, { status: "suspended" });
    await x.call("POST", "/api/switch", { companyId: X });
    r = await x.call("GET", "/api/me");
    const sw = await x.call("POST", "/api/switch", { companyId: Z });
    check("a paused account is marked in the list and can't be switched to", r.body.accounts.find(a => a.id === Z).paused === true && sw.status === 403 && sw.body.code === "suspended", { acc: r.body.accounts, sw: sw.body });
    // deleting a customer: its memberships go, people in no other account go, the rest keep their sign-in
    const xz = client(base);
    await xz.call("POST", "/api/login", { email: "x@co.test", password: "xavier-password-1" });
    await owner.call("PUT", "/api/admin/companies/" + Z, { status: "active" });
    await xz.call("POST", "/api/switch", { companyId: Z });
    await owner.call("PUT", "/api/admin/companies/" + Z, { status: "suspended" });
    r = await owner.call("DELETE", "/api/admin/companies/" + Z, { confirm: "Zinc Lodge" });
    const xMe = (await xz.call("GET", "/api/me")).body, xData2 = (await xz.call("GET", "/api/data")).body;
    const xLogin = (await client(base).call("POST", "/api/login", { email: "x@co.test", password: "xavier-password-1" })).status;
    const zoeLogin = (await client(base).call("POST", "/api/login", { email: "zoe@co.test", password: "zoe-password-123" })).status;
    check("deleting a customer keeps people who are in another account, moved to that account", r.status === 200 && xMe.current === X && xMe.accounts.length === 1 && xLogin === 200
      && xData2.collections.sites.every(s => s.id !== "zs1"), { s: r.status, xMe, xLogin });
    {
      const { DatabaseSync } = require("node:sqlite");
      const d = new DatabaseSync(path.join(h9.dataDir, "plantkeep.db"), { readOnly: true });
      const zoe = d.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'zoe@co.test'").get().n, zm = d.prepare("SELECT COUNT(*) AS n FROM memberships WHERE company_id = ?").get(Z).n;
      const patRows = d.prepare("SELECT COUNT(*) AS n FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = 'pat@co.test'").get().n;
      d.close();
      check("and deletes people who were only in that customer, with its memberships", zoeLogin === 401 && zoe === 0 && zm === 0 && patRows === 1, { zoeLogin, zoe, zm, patRows });
    }
    r = await owner.call("GET", "/api/me");
    check("the Master Console sign-in is unchanged (no accounts of its own)", r.body.user.owner === true && r.body.company === null && r.body.accounts.length === 0, r.body);
  }catch(e){ console.error("CRASH", e); results.push(false); }
  finally{ await h9.stop(); }

  // a database from before memberships: a server started on it keeps everyone's account, role, locations and pay
  {
    const { DatabaseSync } = require("node:sqlite");
    const A = require("../server/auth");
    const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "ffold-"));
    try{
      const old = new DatabaseSync(path.join(dir, "plantkeep.db"));
      old.exec(`CREATE TABLE companies(id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', ai_mode TEXT NOT NULL DEFAULT 'on', ai_allowed INTEGER NOT NULL DEFAULT 1,
          ai_allowance REAL NOT NULL DEFAULT 10, labor_rate REAL NOT NULL DEFAULT 19, notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, max_sites INTEGER NOT NULL DEFAULT 1);
        CREATE TABLE users(id TEXT PRIMARY KEY, company_id TEXT REFERENCES companies(id) ON DELETE CASCADE, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '', pw_hash TEXT,
          role TEXT NOT NULL DEFAULT 'member', is_super INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_login TEXT, pay_rate REAL, sites TEXT NOT NULL DEFAULT '');
        CREATE TABLE sessions(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
        CREATE TABLE docs(company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, coll TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(company_id, coll, id));
        INSERT INTO companies(id, name, created_at, max_sites) VALUES ('c1', 'Old Inn', '2026-01-01', 2);
        INSERT INTO docs VALUES ('c1', 'sites', 's1', '{"name":"North"}', 'x'), ('c1', 'sites', 's2', '{"name":"South"}', 'x'),
          ('c1', 'equipment', 'e1', '{"name":"Boiler","siteId":"s2","plan":{"tasks":[{"id":"t1","title":"Blow down","intervalDays":7,"lastDone":"2026-01-05"}]}}', 'x');`);
      const pw = await A.hashPassword("old-tech-password-1");
      old.prepare("INSERT INTO users(id, company_id, email, name, pw_hash, role, created_at, pay_rate, sites) VALUES ('u1', 'c1', 'oa@old.test', 'Ola', ?, 'admin', '2026-01-01T00:00:00.000Z', NULL, '')").run(pw);
      old.prepare("INSERT INTO users(id, company_id, email, name, pw_hash, role, created_at, pay_rate, sites) VALUES ('u2', 'c1', 'ot@old.test', 'Otto', ?, 'technician', '2026-01-02T00:00:00.000Z', 22.5, '[\"s2\"]')").run(pw);
      old.prepare("INSERT INTO sessions VALUES (?, 'u1', '2026-01-01', '2099-01-01')").run(A.hashToken("old-device-token"));
      old.close();
      const ho = await start({ DATA_DIR: dir });
      try{
        const tech = client(ho.base);
        let r = await tech.call("POST", "/api/login", { email: "ot@old.test", password: "old-tech-password-1" });
        const me = (await tech.call("GET", "/api/me")).body, d = (await tech.call("GET", "/api/data")).body;
        check("after the upgrade, people keep their account, role and locations", r.status === 200 && me.company.id === "c1" && me.user.role === "technician" && JSON.stringify(me.user.sites) === '["s2"]'
          && me.accounts.length === 1 && JSON.stringify(d.collections.sites.map(s => s.id)) === '["s2"]', { me, sites: d.collections && d.collections.sites });
        const adm = client(ho.base); adm.cookie = "pk_session=old-device-token";
        r = await adm.call("GET", "/api/team");
        check("a device signed in before the upgrade stays signed in to the same account, and pay carries over", r.status === 200 && r.body.users.length === 2
          && r.body.users.find(u => u.email === "ot@old.test").pay_rate === 22.5 && r.body.users[0].email === "oa@old.test", r.body);
        const eq = d.collections.equipment;
        check("vehicles: after the upgrade an account's equipment is exactly as it was, with no vehicles added", eq.length === 1 && eq[0].id === "e1"
          && JSON.stringify(eq[0].data) === '{"name":"Boiler","siteId":"s2","plan":{"tasks":[{"id":"t1","title":"Blow down","intervalDays":7,"lastDone":"2026-01-05"}]}}', eq);
        const own = client(ho.base); await own.call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" });
        const oc = (await own.call("GET", "/api/admin/overview")).body.companies.find(c => c.id === "c1");
        check("vehicles: the Master Console counts an upgraded account's equipment the same, and no vehicles", oc && oc.equipment === 1 && oc.vehicles === 0, oc);
      }finally{ await ho.stop(); }
    }catch(e){ console.error("CRASH", e); results.push(false); }
    finally{ fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // passwords: checked off the main thread, and ones saved by earlier versions still work
  try{
    const A = require("../server/auth"), crypto = require("node:crypto");
    const salt = crypto.randomBytes(16), key = crypto.scryptSync("old-style-password-1", salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    const old = `scrypt$16384$8$1$${salt.toString("base64")}$${key.toString("base64")}`;
    const pending = A.verifyPassword("old-style-password-1", old), fresh = await A.hashPassword("new-style-password-1");
    check("passwords are checked without blocking, and ones saved before still work", pending instanceof Promise && await pending && !(await A.verifyPassword("wrong-password-1", old))
      && /^scrypt\$16384\$8\$1\$/.test(fresh) && await A.verifyPassword("new-style-password-1", fresh) && !(await A.verifyPassword("x", "garbage")));
  }catch(e){ console.error("CRASH", e); results.push(false); }

  // database upgrades: all or nothing, and the lookups that need indexes have them
  {
    const { openDb } = require("../server/db");
    const { DatabaseSync } = require("node:sqlite");
    const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "ffmig-"));
    try{
      // a database from before pay, location limits and location counts; the trigger makes the backfill fail part-way
      const old = new DatabaseSync(path.join(dir, "plantkeep.db"));
      old.exec(`CREATE TABLE companies(id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', ai_mode TEXT NOT NULL DEFAULT 'on', ai_allowed INTEGER NOT NULL DEFAULT 1,
          ai_allowance REAL NOT NULL DEFAULT 10, labor_rate REAL NOT NULL DEFAULT 19, notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
        CREATE TABLE users(id TEXT PRIMARY KEY, company_id TEXT REFERENCES companies(id) ON DELETE CASCADE, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '', pw_hash TEXT,
          role TEXT NOT NULL DEFAULT 'member', is_super INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_login TEXT);
        CREATE TABLE docs(company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, coll TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(company_id, coll, id));
        CREATE TABLE sessions(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
        INSERT INTO companies(id, name, created_at) VALUES ('c3', 'Three Inns', '2026-01-01'), ('c1', 'One Inn', '2026-01-01');
        INSERT INTO docs VALUES ('c3', 'sites', 'a', '{}', 'x'), ('c3', 'sites', 'b', '{}', 'x'), ('c3', 'sites', 'c', '{}', 'x'), ('c1', 'sites', 'a', '{}', 'x');
        INSERT INTO users(id, company_id, email, role, created_at, last_login) VALUES ('ua', 'c3', 'a@x.test', 'admin', '2026-01-01', '2026-02-01'), ('ub', 'c3', 'b@x.test', 'member', '2026-01-02', NULL),
          ('uc', 'c1', 'c@x.test', 'readonly', '2026-01-03', NULL), ('uo', NULL, 'owner@x.test', 'admin', '2026-01-01', NULL);
        INSERT INTO sessions VALUES ('t1', 'ub', '2026-01-01', '2099-01-01'), ('t2', 'uo', '2026-01-01', '2099-01-01');
        CREATE TRIGGER fail_backfill BEFORE UPDATE ON companies BEGIN SELECT RAISE(ABORT, 'simulated crash'); END;`);
      old.close();
      let threw = false;
      try{ openDb(dir).close(); }catch(e){ threw = /simulated crash/.test(String(e && e.message)); }
      const mid = new DatabaseSync(path.join(dir, "plantkeep.db"));
      const cols = [...mid.prepare("PRAGMA table_info(companies)").all(), ...mid.prepare("PRAGMA table_info(users)").all(), ...mid.prepare("PRAGMA table_info(sessions)").all()].map(x => x.name);
      const hasM = !!mid.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'memberships'").get();
      mid.exec("DROP TRIGGER fail_backfill"); mid.close();
      check("a database upgrade that fails part-way leaves nothing half done", threw && !cols.includes("max_sites") && !cols.includes("pay_rate") && !cols.includes("sites") && !hasM
        && cols.filter(c => c === "company_id").length === 1, { threw, cols, hasM });   // users.company_id only: sessions has none yet
      const d = openDb(dir);
      const max = Object.fromEntries(d.prepare("SELECT id, max_sites FROM companies").all().map(x => [x.id, x.max_sites]));
      const idx = d.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map(x => x.name);
      const ms = d.prepare("SELECT user_id, company_id, role, sites, pay_rate, last_login FROM memberships ORDER BY user_id").all().map(x => ({ ...x }));
      const ss = Object.fromEntries(d.prepare("SELECT token_hash, company_id FROM sessions").all().map(x => [x.token_hash, x.company_id]));
      d.exec("DELETE FROM memberships WHERE user_id = 'ub'");   // removed from the account later
      d.close();
      check("run again, the upgrade keeps every location a customer already has", max.c3 === 3 && max.c1 === 1, max);
      check("lookups by customer, by person's links and by AI job use indexes", ["users_company", "links_user", "ai_usage_action_model", "memberships_company", "sessions_company"].every(n => idx.includes(n)), idx);
      check("the upgrade copies each person's account and role into memberships (not the owner's), and signed-in devices keep their account",
        JSON.stringify(ms) === JSON.stringify([{ user_id: "ua", company_id: "c3", role: "admin", sites: "", pay_rate: null, last_login: "2026-02-01" }, { user_id: "ub", company_id: "c3", role: "member", sites: "", pay_rate: null, last_login: null },
          { user_id: "uc", company_id: "c1", role: "readonly", sites: "", pay_rate: null, last_login: null }]) && ss.t1 === "c3" && ss.t2 === null, { ms, ss });
      const d2 = openDb(dir);
      const again = d2.prepare("SELECT COUNT(*) AS n FROM memberships").get().n, ucol = d2.prepare("SELECT company_id FROM users WHERE id = 'ub'").get().company_id;
      d2.close();
      check("opening it again copies nothing twice and doesn't put back someone removed since (the old column stays)", again === 2 && ucol === "c3", { again, ucol });
    }catch(e){ console.error("CRASH", e); results.push(false); }
    finally{ fs.rmSync(dir, { recursive: true, force: true }); }
  }
  // ---------- off-site backup to Cloudflare R2, and the webhook switched off ----------
  {
    const day = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    const hr = await start(aport => ({ R2_ENDPOINT: `http://127.0.0.1:${aport}/r2`, R2_BUCKET: "bk-backups", R2_ACCESS_KEY_ID: "r2key", R2_SECRET_ACCESS_KEY: "r2secret", STRIPE_WEBHOOK_SECRET: "" }));
    try{
      const f = hr.fake;
      f.state.r2Fail = true;                                    // the first try (5 seconds after start) fails
      f.r2[`backups/plantkeep-${day(40)}.db`] = Buffer.from("old"); f.r2[`backups/plantkeep-${day(10)}.db`] = Buffer.from("recent");
      await sleep(6500);
      check("a failed off-site upload is logged and sends you one alert", f.alerts.filter(x => x.title === "Backup upload failed").length === 1 && /Off-site backup failed/.test(hr.log()), f.alerts.map(x => x.title));
      f.state.r2Fail = false;
      const o = client(hr.base);
      await o.call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" });
      const r = await o.call("POST", "/api/admin/backup/offsite", {});
      const key = `backups/plantkeep-${day(0)}.db`;
      check("the day's backup is uploaded to R2 as a real SQLite file, with signed requests", r.status === 200 && r.body.key === key && f.r2[key] && f.r2[key].subarray(0, 15).toString() === "SQLite format 3"
        && f.r2Calls.filter(c => c.method === "PUT").every(c => /SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date/.test(c.auth) && /\/auto\/s3\/aws4_request/.test(c.auth)), r.body);
      check("copies older than 30 days are deleted from R2, newer ones kept", !f.r2[`backups/plantkeep-${day(40)}.db`] && !!f.r2[`backups/plantkeep-${day(10)}.db`] && r.body.deleted.length === 1);
      check("the upload is marked done, so it isn't sent again every 6 hours", fs.existsSync(path.join(hr.dataDir, "backups", `plantkeep-${day(0)}.db.offsite`)));
      const w = await fetch(hr.base + "/api/stripe/webhook", { method: "POST", headers: { "stripe-signature": "t=1,v1=x" }, body: "{}" });
      check("with no webhook secret set, the Stripe webhook answers 503 and does nothing", w.status === 503);
    }finally{ await hr.stop(); }
    const hn = await start({});   // no R2 settings: nothing is uploaded and the button says so
    try{
      await sleep(5800);
      const o = client(hn.base);
      await o.call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" });
      check("without the R2 settings nothing is uploaded", hn.fake.r2Calls.length === 0 && (await o.call("POST", "/api/admin/backup/offsite", {})).status === 409);
    }finally{ await hn.stop(); }
  }
  console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
  process.exit(results.every(Boolean) ? 0 : 1);
})();
