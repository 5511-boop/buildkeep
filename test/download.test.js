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
    check("the home page offers it", /href="\/use"/.test(home) && !/For managers|claude\.ai\/artifact/.test(home));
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
    for(const [s, sample] of [["asset-lifecycle", "Haas VF-3"], ["business-health", "NovaTech"], ["facility-command", "Riverside Hotel"], ["stockwise", "Guest room soap"]]){
      const demo = await (await fetch(base + "/tools/" + s)).text(), dl = await (await fetch(base + "/tools/download/" + s + ".html")).text();
      if(!demo.includes(sample) || dl.includes(sample)) filled.push(s);
    }
    check("demos have sample data and downloads start empty", !filled.length, filled);
  }catch(e){ console.error("CRASH", e); results.push(false); }
  finally{ await h.stop(); }
  const ok = results.filter(Boolean).length;
  console.log(`\n${ok}/${results.length} passed`);
  process.exit(ok === results.length ? 0 : 1);
})();
