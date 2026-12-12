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
  }catch(e){ console.error("CRASH", e); results.push(false); }
  finally{ await h.stop(); }
  const ok = results.filter(Boolean).length;
  console.log(`\n${ok}/${results.length} passed`);
  process.exit(ok === results.length ? 0 : 1);
})();
