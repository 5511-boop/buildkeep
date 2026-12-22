"use strict";
// Download and no-sign-up tests: run with `npm test`. Starts a real server.
const { start, client } = require("./harness");
const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log((ok ? "PASS " : "FAIL ") + name + (ok ? "" : "  -> " + JSON.stringify(detail))); };

(async () => {
  const h = await start();
  const { base } = h;
  const ip = n => ({ "x-forwarded-for": "203.0.113." + n });
  try{
    const use = await fetch(base + "/use");
    check("the download page is served", use.status === 200 && /Download buildkeep\.html/.test(await use.text()));
    const file = await fetch(base + "/download/buildkeep.html");
    const body = await file.text();
    check("the one-file app downloads, without the website's sign-in code", file.status === 200 && /attachment; filename="buildkeep\.html"/.test(file.headers.get("content-disposition")) && body.length > 100000 && !/window\.PLANTKEEP_WEB = \{/.test(body));
    const home = await (await fetch(base + "/home")).text();
    check("the home page offers it", /href="\/use"/.test(home) && /href="\/download\/buildkeep\.html"/.test(home) && !/For managers|claude\.ai\/artifact/.test(home));
    const gone = await fetch(base + "/signup", { redirect: "manual" });
    check("there is no sign-up page; old links go to the download", gone.status === 302 && gone.headers.get("location") === "/use");
    const api = await client(base).call("POST", "/api/signup", { name: "A", company: "B", email: "a@b.test" }, ip(1));
    check("nobody can open an account from outside", api.status === 401, api.body);
    const tools = await (await fetch(base + "/tools")).text();
    const slugs = [...tools.matchAll(/href="\/tools\/([a-z-]+)"/g)].map(m => m[1]);
    check("the Toolbox lists eight apps", new Set(slugs).size === 8, slugs);
    let ok = true;
    for(const s of new Set(slugs)){
      const a = await fetch(base + "/tools/" + s), html = await a.text(), csp = a.headers.get("content-security-policy") || "";
      const d = await fetch(base + "/tools/download/" + s + ".html");
      if(a.status !== 200 || !/connect-src http:\/\/127/.test(csp) || /<script[^>]+src="https?:/.test(html) || d.status !== 200 || !/attachment/.test(d.headers.get("content-disposition"))) ok = false;
      for(const m of html.matchAll(/(?:src|href)="(\/vendor\/[^"]+)"/g)) if((await fetch(base + m[1])).status !== 200) ok = false;
    }
    check("each opens with only hosted scripts and its own strict policy, and downloads", ok);
    check("nothing outside the vendor folder is served through it", (await fetch(base + "/vendor/..%2Fapp.html")).status === 404 && (await fetch(base + "/tools/..%2Fapp")).status === 404);
    let filled = [];
    for(const [s, sample] of [["asset-lifecycle", "Haas VF-3"], ["business-health", "NovaTech"], ["facility-command", "Riverside Hotel"], ["stockwise", "LED A19 bulbs"]]){
      const demo = await (await fetch(base + "/tools/" + s)).text(), dl = await (await fetch(base + "/tools/download/" + s + ".html")).text();
      if(!demo.includes(sample) || dl.includes(sample)) filled.push(s);
    }
    check("demos have sample data and downloads start empty", !filled.length, filled);
    // counts for the owner's console (this file's own fetches above say "node", so they count as bots)
    const chrome = { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36" };
    const get = (p, n, head = {}, method = "GET") => fetch(base + p, { method, headers: { ...chrome, ...ip(n), ...head } }).then(r => r.arrayBuffer());
    const bk = "/download/buildkeep.html", jl = "/tools/download/jobledger.html";
    await get(bk, 10); await get(bk, 10);                                   // one person, twice: 1
    await get(bk, 11); await get(jl, 10);                                   // someone else; the first person, another file
    await get(bk, 12, {}, "HEAD"); await get(bk, 13, { "sec-purpose": "prefetch" });   // not downloads
    await get(bk, 14, { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" });
    await get(bk, 15, { "user-agent": "Mozilla/5.0 (Linux; Android 14; CUBOT KINGKONG 9) Chrome/143.0 Mobile Safari/537.36" });   // a phone, not a bot
    await get("/tools/download/nothing-here.html", 16);
    const o = client(base);
    check("the counts are only for the owner", (await o.call("GET", "/api/admin/overview")).status === 401);
    await o.call("POST", "/api/login", { email: "owner@example.com", password: "owner-password-123" });
    const dl = (await o.call("GET", "/api/admin/overview")).body.downloads, row = f => dl.files.find(x => x.file === f) || {};
    check("downloads are counted once per person and file, with bots apart", row("buildkeep").today === 3 && row("buildkeep").total === 3 && row("buildkeep").bots === 2 && row("jobledger").week === 1 && !row("nothing-here").file && dl.today === 4 && dl.month === 4, dl);
    // search engines, link previews and wrong addresses
    const robots = await (await fetch(base + "/robots.txt")).text(), map = await fetch(base + "/sitemap.xml"), xml = await map.text();
    const paths = [...xml.matchAll(/<loc>https:\/\/buildkeeppro\.com([^<]+)<\/loc>/g)].map(m => m[1]);
    const blocked = [...robots.matchAll(/^Disallow: (.+?)\r?$/gm)].map(m => m[1]);
    let bad = [];
    for(const p of paths){ const r = await fetch(base + p), t = await r.text(); if(r.status !== 200 || blocked.some(b => p.startsWith(b)) || !t.includes(`<link rel="canonical" href="https://buildkeeppro.com${p}">`)) bad.push(p); }
    check("search engines get a sitemap of pages that open and aren't blocked", map.headers.get("content-type").startsWith("application/xml") && paths.length === 14 && !bad.length && !blocked.some(b => "/site.css".startsWith(b) || "/img/".startsWith(b)), { bad, blocked });
    const share = await fetch(base + "/img/share.png");
    check("shared links have a preview picture", /og:image" content="https:\/\/buildkeeppro\.com\/img\/share\.png"/.test(home) && share.status === 200 && share.headers.get("content-type") === "image/png");
    const lost = await fetch(base + "/nope", { headers: { accept: "text/html,*/*" } }), lostTool = await fetch(base + "/tools/nope", { headers: { accept: "text/html" } }), script = await fetch(base + "/nope");
    check("a wrong address shows a page to people and JSON to scripts", lost.status === 404 && /That page isn't here/.test(await lost.text()) && lostTool.status === 404 && /text\/html/.test(lostTool.headers.get("content-type")) && script.status === 404 && (await script.json()).code === "not_found");
  }catch(e){ console.error("CRASH", e); results.push(false); }
  finally{ await h.stop(); }
  const ok = results.filter(Boolean).length;
  console.log(`\n${ok}/${results.length} passed`);
  process.exit(ok === results.length ? 0 : 1);
})();
