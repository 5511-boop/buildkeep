"use strict";
// Live demo tests: run with `npm test`. Starts a real server and a fake Anthropic API.
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { start, client } = require("./harness");
const D = require("../server/demo");

const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log((ok ? "PASS " : "FAIL ") + name + (ok ? "" : "  -> " + JSON.stringify(detail))); };
const DAY = 86400000;
const dayNum = s => Date.parse(s.slice(0, 10) + "T00:00:00Z") / DAY;

(async () => {
  // dates move forward together and keep their spacing; other text is left alone
  {
    const out = D.shiftDates({ a: "2026-01-30", b: ["2026-02-27T15:00:00.000Z"], c: "2014", d: "Suite 2026-04", n: 5 }, 3);
    check("demo dates move forward by the same days, other values unchanged", out.a === "2026-02-02" && out.b[0] === "2026-03-02T15:00:00.000Z" && out.c === "2014" && out.d === "Suite 2026-04" && out.n === 5, out);
    const docs = D.sampleDocs(new Date("2027-03-01T15:00:00Z"));
    const done = docs.filter(d => d.coll === "equipment").flatMap(d => (d.data.plan && d.data.plan.tasks) || []).map(t => t.lastDone).filter(Boolean).sort();
    check("the sample's last-done dates end on the day the demo opens", done.length > 20 && done[done.length - 1] === "2027-03-01" && dayNum(done[0]) > dayNum("2027-03-01") - 800, done.slice(-3));
  }

  const h = await start();
  const { base, fake } = h;
  const ip = n => ({ "x-forwarded-for": "203.0.113." + n });
  try{
    let r = await fetch(base + "/demo");
    check("the demo page is served with the marketing policy", r.status === 200 && /Opening the demo/.test(await r.text()) && /googletagmanager/.test(r.headers.get("content-security-policy")));
    r = await fetch(base + "/api/demo", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    check("a demo can only be opened from BuildKeep's own pages", r.status === 403);

    const v = client(base);
    r = await v.call("POST", "/api/demo", {}, ip(1));
    check("opening a demo signs the visitor in for one day", r.status === 200 && r.body.next === "/" && /Max-Age=86400/.test(r.headers.get("set-cookie")) && !!v.cookie, r.body);
    const me = (await v.call("GET", "/api/me")).body;
    check("the visitor is the Administrator of a demo account", me.company && me.company.demo === true && me.user.role === "admin" && /^demo-/.test(me.current) && me.ai.state !== "on", me);
    const data = (await v.call("GET", "/api/data")).body.collections;
    const today = D.todayCentral();
    const lastDone = data.equipment.flatMap(e => (e.data.plan && e.data.plan.tasks) || []).map(t => t.lastDone).filter(Boolean).sort();
    check("the demo holds the sample office building, dated up to today", data.sites.length === 1 && data.sites[0].data.name === "Riverside Office Center" && data.equipment.length === 11
      && data.logs.length === 1 && data.contractor.length === 1 && lastDone[lastDone.length - 1] === today, { today, last: lastDone.slice(-2), eq: data.equipment.length });
    const page = await fetch(base + "/", { headers: { cookie: v.cookie } });
    check("the visitor lands in the app", /id="trialBanner"/.test(await page.text()));

    const eq = data.equipment[0];
    r = await v.call("PUT", "/api/docs/equipment/" + encodeURIComponent(eq.id), { data: { ...eq.data, notes: "Tried the demo" } });
    check("the visitor can change records", r.status === 200, r.body);
    r = await v.call("POST", "/api/ai", { kind: "json", action: "plan", prompt: "x" });
    check("AI is off in a demo", r.status === 403 && r.body.code === "demo" && fake.calls.length === 0, r.body);
    // adding a person works in a demo, but the email is only a box: nothing is sent and no real sign-in is touched
    const real = client(base); await real.call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" });
    r = await v.call("POST", "/api/team/invite", { name: "Tess Tech", email: "owner@example.com", role: "technician", payRate: 21 });
    const tess = r.body.users && r.body.users.find(u => u.name === "Tess Tech");
    check("a demo adds a pretend teammate, whatever is in the email box", r.status === 200 && r.body.demo === true && r.body.link === null && tess && tess.role === "technician" && tess.pay_rate === 21 && tess.email === "", r.body);
    r = await v.call("POST", "/api/team/invite", { name: "No Email", role: "manager" });
    check("... even with the email box left empty or not an address", r.status === 200 && r.body.users.some(u => u.name === "No Email" && u.role === "manager")
      && (await v.call("POST", "/api/team/invite", { name: "Junk", email: "asdf" })).status === 200);
    check("... and a real person with that email isn't added to the demo", (await real.call("GET", "/api/me")).body.accounts.length === 0
      && !(await v.call("GET", "/api/team")).body.users.some(u => u.email === "owner@example.com"));
    r = await v.call("POST", "/api/team/role", { userId: tess.id, role: "manager" });
    check("the visitor can change a pretend teammate's role", r.status === 200 && r.body.users.find(u => u.id === tess.id).role === "manager");
    check("the visitor's teammates show up for assigning work", (await v.call("GET", "/api/me")).body.people.some(p => p.name === "Tess Tech"));
    r = await v.call("POST", "/api/team/link", { userId: tess.id });
    check("no setup links in a demo", r.status === 403 && r.body.code === "demo");
    r = await v.call("POST", "/api/team/remove", { userId: tess.id });
    check("the visitor can remove a pretend teammate", r.status === 200 && !r.body.users.some(u => u.id === tess.id));
    for(let i = 0; i < 12 && r.status === 200; i++) r = await v.call("POST", "/api/team/invite", { name: "Extra " + i });
    check("a demo team is capped at 10 people", r.status === 409 && r.body.code === "team_full", r.body);
    r = await fetch(base + "/api/forms/office.pdf", { headers: { cookie: v.cookie } });
    check("downloads are closed in a demo", r.status === 403);
    r = await v.call("PUT", "/api/docs/equipment/big", { data: { name: "x".repeat(900000) } });
    for(let i = 0; i < 5 && r.status === 200; i++) r = await v.call("PUT", "/api/docs/equipment/big" + i, { data: { name: "x".repeat(900000) } });
    check("a demo is capped at 5 MB", r.status === 413 && /demo is full/.test(r.body.message), r.body);
    r = await v.call("POST", "/api/demo", {}, ip(1));
    check("opening the demo again goes back to the same one", r.status === 200 && (await v.call("GET", "/api/me")).body.current === me.current);

    const o = client(base);
    await o.call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" });
    let ov = (await o.call("GET", "/api/admin/overview")).body;
    check("your console counts demos but doesn't list them as customers", !ov.companies.some(c => /^demo-/.test(c.id)) && ov.demos.live === 1 && ov.demos.week.n === 1 && ov.demos.week.used === 1, ov.demos);
    check("you get a phone alert when someone opens the demo", fake.alerts.some(a => a.title === "Someone opened the demo"), fake.alerts.map(a => a.title));
    r = await o.call("POST", "/api/demo", {});
    check("someone signed in to a real account is told to sign out first", r.status === 409 && r.body.code === "signed_in");

    r = await v.call("POST", "/api/logout");
    const after = await fetch(base + "/api/me", { headers: { cookie: "pk_session=x" } });
    ov = (await o.call("GET", "/api/admin/overview")).body;
    check("leaving the demo deletes it at once, and the count stays", r.status === 200 && ov.demos.live === 0 && ov.demos.week.n === 1 && after.status === 401, ov.demos);

    // a demo older than a day is deleted when the next one opens
    const w = client(base);
    await w.call("POST", "/api/demo", {}, ip(2));
    const db = new DatabaseSync(path.join(h.dataDir, "plantkeep.db"));
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("UPDATE companies SET created_at = ? WHERE id LIKE 'demo-%'").run(new Date(Date.now() - 25 * 3600000).toISOString());
    await client(base).call("POST", "/api/demo", {}, ip(3));
    const left = db.prepare("SELECT COUNT(*) AS n FROM companies WHERE id LIKE 'demo-%'").get().n, people = db.prepare("SELECT COUNT(*) AS n FROM users WHERE email LIKE '%@demo.invalid'").get().n;
    db.close();
    check("demos older than a day are removed with their visitor", left === 1 && people === 1 && (await w.call("GET", "/api/me")).status === 401, { left, people });

    let last;
    for(let i = 0; i < 7; i++) last = await client(base).call("POST", "/api/demo", {}, ip(9));
    check("one network can open 6 demos an hour", last.status === 429, last.body);
  }catch(e){ check("no errors", false, String(e && e.stack || e)); }
  finally{ await h.stop(); }
  console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
  process.exit(results.every(Boolean) ? 0 : 1);
})();
