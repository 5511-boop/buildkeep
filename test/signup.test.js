"use strict";
// Free signup tests: run with `npm test`. Starts a real server.
const { start, client } = require("./harness");
const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log((ok ? "PASS " : "FAIL ") + name + (ok ? "" : "  -> " + JSON.stringify(detail))); };

(async () => {
  const h = await start();
  const { base } = h;
  const ip = n => ({ "x-forwarded-for": "203.0.113." + n });
  try{
    const page = await fetch(base + "/signup");
    check("the sign-up page is served", page.status === 200 && /Create your free account/.test(await page.text()));
    const use = await fetch(base + "/use");
    check("the download page is served", use.status === 200 && /Download buildkeep\.html/.test(await use.text()));
    const file = await fetch(base + "/download/buildkeep.html");
    const body = await file.text();
    check("the one-file app downloads, without the website's sign-in code", file.status === 200 && /attachment; filename="buildkeep\.html"/.test(file.headers.get("content-disposition")) && body.length > 100000 && !/window\.PLANTKEEP_WEB = \{/.test(body));
    const home = await (await fetch(base + "/home")).text();
    check("the home page offers it", /href="\/use"/.test(home) && !/For managers|claude\.ai\/artifact/.test(home));
    const v = client(base);
    const who = { name: "Fran Free", company: "Free Inn", email: "fran@free.test" };
    let r = await v.call("POST", "/api/signup", who, ip(1));
    check("signing up gives a link to set a password", r.status === 200 && /\/login\?t=/.test(r.body.link), r.body);
    const token = new URL(r.body.link).searchParams.get("t");
    r = await v.call("POST", "/api/link", { token, name: "Fran Free", password: "a-long-password-42" });
    check("the password can be set", r.status === 200, r.body);
    const me = (await v.call("GET", "/api/me")).body;
    check("the account is free: no trial, 10 locations, no AI", me.user.role === "admin" && !me.company.trialUntil && me.company.maxSites === 10 && me.ai.state !== "on", me);
    r = await v.call("GET", "/api/forms/hotel.pdf");
    check("downloads work", r.status === 200);
    r = await client(base).call("POST", "/api/signup", who, ip(2));
    check("an email that has an account gets no link", r.status === 409 && !r.body.link, r.body);
    r = await client(base).call("POST", "/api/signup", { ...who, email: "owner@example.com" }, ip(2));
    check("... including the owner's", r.status === 409 && !r.body.link, r.body);
    r = await client(base).call("POST", "/api/signup", { name: "", company: "", email: "x" }, ip(3));
    check("missing details are refused", r.status === 400, r.body);
    let last;
    for(let i = 0; i < 6; i++) last = await client(base).call("POST", "/api/signup", { ...who, email: `many${i}@free.test` }, ip(4));
    check("one network can open only 5 accounts an hour", last.status === 429, last.body);
  }catch(e){ console.error("CRASH", e); results.push(false); }
  finally{ await h.stop(); }
  const ok = results.filter(Boolean).length;
  console.log(`\n${ok}/${results.length} passed`);
  process.exit(ok === results.length ? 0 : 1);
})();
