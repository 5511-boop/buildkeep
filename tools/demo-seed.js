"use strict";
// Makes demo/sample-office.json: the sample office building every live demo starts from (see "Live demo" in the README).
// It sets the building up through the real app in manual mode, the same way a customer would, adds some history, and saves
// the records with the day they were made. The server moves every date forward by the same number of days when it opens a
// demo, so the sample always looks like a building that has been running for months, with a few things due today.
// Run: node tools/demo-seed.js   (needs Playwright)
const path = require("node:path");
const fs = require("node:fs");
const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
const { start } = require("../test/harness");

const OUT = path.join(__dirname, "..", "demo", "sample-office.json");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const DAY = 86400000;
const iso = d => { const x = new Date(d); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`; };
// the day the sample is made, at 9 in the morning: the browser's clock is held there so every date counts from it
const NOW = (() => { const d = new Date(); d.setHours(9, 0, 0, 0); return d; })();

const EQUIPMENT = [
  { name: "Rooftop unit", make: "Trane", model: "YSC090", year: "2014", qty: "4", loc: "Roof" },
  { name: "Boiler", make: "Lochinvar", model: "KBN285", year: "2011", loc: "Mechanical room" },
  { name: "Water heater", make: "A.O. Smith", model: "BTH-199", year: "2013", loc: "Mechanical room" },
  { name: "Generator", make: "Generac", model: "SG100", year: "2016", loc: "North lot" },
  { name: "Elevator", make: "Otis", model: "Gen2", year: "2009", qty: "2", loc: "Lobby" },
  { name: "Fire sprinkler riser and valves", make: "Viking", model: "", year: "2009", loc: "Riser room" },
  { name: "Sump pump", make: "Zoeller", model: "M267", year: "2018", loc: "Elevator pit" },
  { name: "Exhaust fan", make: "Greenheck", model: "G-103", year: "2014", qty: "3", loc: "Roof" },
  { name: "Ice machine", make: "Hoshizaki", model: "KM-515MAJ", year: "2021", loc: "Break room" },
  { name: "Parking lot light", make: "Lithonia", model: "DSX1", year: "2019", qty: "12", loc: "Parking lot" },
  { name: "Automatic door", make: "Stanley", model: "Dura-Glide", year: "2017", loc: "Main entrance" }
];

(async () => {
  const h = await start();
  const b = await chromium.launch();
  const until = async (fn, ms = 8000) => { const t0 = Date.now(); while(Date.now() - t0 < ms){ try{ if(await fn()) return true; }catch(e){} await sleep(120); } return false; };
  try{
    // the owner adds the sample customer, in manual mode so every plan is BuildKeep's built-in one
    const oc = await b.newContext(); const o = await oc.newPage();
    await o.goto(h.base + "/login"); await o.fill("#email", "owner@example.com"); await o.fill("#password", "owner-password-123"); await o.click("#loginBtn");
    await o.waitForURL(h.base + "/admin");
    await o.fill('#addForm [name=name]', "Riverside Office Center"); await o.fill('#addForm [name=adminEmail]', "dana@riverside.example"); await o.fill('#addForm [name=adminName]', "Dana");
    await o.selectOption('#addForm [name=trial]', "no"); await o.selectOption('#addForm [name=aiMode]', "off");
    await o.click('#addForm button[type=submit]');
    await until(async () => /\/login\?t=/.test(await o.inputValue("#newLink input")));
    const link = await o.inputValue("#newLink input");

    const ctx = await b.newContext({ viewport: { width: 1280, height: 860 } });
    await ctx.clock.setFixedTime(NOW);
    const a = await ctx.newPage();
    await a.goto(link); await a.fill("#pw1", "dana-password-1"); await a.fill("#pw2", "dana-password-1"); await a.click("#setupBtn");
    await a.waitForURL(h.base + "/");
    await until(() => a.isVisible("#tab-sites"));
    // the location, through the setup steps
    await a.fill("#sName", "Riverside Office Center");
    await a.selectOption("#sType", "office");
    for(let i = 0; i < 4; i++){
      if(await a.isVisible("#sCity") && !(await a.inputValue("#sCity"))) await a.fill("#sCity", "Springfield");
      if(await a.isVisible("#sState")) await a.selectOption("#sState", "MO");
      for(const attr of ["fireSprinklers", "generator", "elevators", "boilerPlant"]){
        const box = a.locator(`#sAttrs input[data-attr="${attr}"]`); if(await box.count() && await box.isVisible() && !(await box.isChecked())) await box.check();
      }
      if(await a.isVisible("#siteSave")) break;
      await a.click("#wizNext"); await sleep(150);
    }
    await a.click("#siteSave");
    await until(() => a.isVisible("#tab-equipment"));
    await sleep(800);
    // equipment the critical systems didn't already add
    const have = await a.textContent("#eqGrid");
    for(const e of EQUIPMENT){
      if(have.includes(e.name)) continue;
      if(!(await a.isVisible("#addForm"))){ await a.click("#addOpen"); await until(() => a.isVisible("#addForm")); }
      await a.fill("#fName", e.name); await a.fill("#fMake", e.make); await a.fill("#fModel", e.model);
      if(e.year && await a.isVisible("#fYear")) await a.fill("#fYear", e.year);
      if(e.qty && await a.isVisible("#fQty")) await a.fill("#fQty", e.qty);
      if(e.loc && await a.isVisible("#fLoc")) await a.fill("#fLoc", e.loc);
      await a.click("#addBtn"); await sleep(700);
    }
    await sleep(1500);

    // in-house logs and Missouri's property-wide inspections, each loaded with one tap as a customer would
    await a.reload(); await until(() => a.isVisible(".tab"));
    await a.evaluate(() => document.querySelector('.tab[data-tab="logs"]').click());
    await until(() => a.isVisible('[data-lg="std"], [data-lg="mo"]'));
    await a.locator('[data-lg="mo"], [data-lg="std"]').first().click();
    await sleep(800);
    await a.evaluate(() => document.querySelector('.tab[data-tab="contractor"]').click());
    if(await until(() => a.isVisible('[data-gen="mo"], [data-gen="std"]'), 4000)){ await a.locator('[data-gen="mo"], [data-gen="std"]').first().click(); await sleep(800); }

    // history: spread the last-done dates so the list looks like a building that has been running a while
    await a.evaluate(async ({ DAY }) => {
      const call = (m, u, body) => fetch(u, { method: m, credentials: "same-origin", headers: { "content-type": "application/json", "x-plantkeep": "1" }, body: body && JSON.stringify(body) }).then(r => r.json());
      const iso = d => { const x = new Date(d); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`; };
      const data = (await call("GET", "/api/data")).collections;
      let n = 0;
      for(const { id, data: eq } of data.equipment){
        if(!eq.plan) continue;
        const year = Number(eq.year || eq.installYear) || null;
        for(const t of eq.plan.tasks || []){
          n++;
          // two tasks a few days late, a few already done this morning, the rest spread across their interval
          const iv = Number(t.intervalDays) || 30;
          const frac = n === 2 || n === 13 ? 1.1 : n % 10 === 0 ? 0 : 0.15 + ((n * 37) % 100) / 135;
          t.lastDone = iso(Date.now() - Math.round(iv * frac) * DAY);
          t.history = [{ date: t.lastDone, by: n % 3 ? "TM" : "JR" }];
        }
        if(year && !eq.installYear) eq.installYear = year;
        await call("PUT", "/api/docs/equipment/" + id, { data: eq });
      }
      const notes = { "Fire extinguisher": ["All 24 checked, tags initialed", "Cart blocking the unit by stair B, moved it", "All 24 checked", "Moved unit in lobby back to its hanger"],
        "Smoke": ["Every suite and the corridors tested", "Replaced battery in suite 214", "All tested"], "Emergency and exit": ["All 31 fixtures lit on battery", "Exit sign by stair A replaced", "All 31 fixtures OK"] };
      for(const { id, data: lg } of data.logs){
        for(const l of lg.items || []){
          const key = Object.keys(notes).find(k => l.title.startsWith(k));
          const iv = Number(l.intervalDays) || 30, count = iv >= 365 ? 1 : 5;
          l.entries = Array.from({ length: count }, (_, i) => ({ date: iso(Date.now() - (6 + i * iv) * DAY), result: key === "Fire extinguisher" && i === 1 ? "Issue found" : "OK",
            by: i % 2 ? "JR" : "TM", note: key ? notes[key][i % notes[key].length] : "" }));
        }
        await call("PUT", "/api/docs/logs/" + id, { data: lg });
      }
      // the inspections: most done on schedule by a named contractor, one coming due soon and one never dated
      let k = 0;
      for(const { id, data: ct } of data.contractor){
        for(const c of ct.items || []){
          k++;
          if(k === 3) continue;
          const iv = Number(c.intervalDays) || 365, frac = k === 2 ? 0.93 : 0.2 + ((k * 29) % 100) / 160;
          c.lastDone = iso(Date.now() - Math.round(iv * frac) * DAY);
          c.history = [{ date: c.lastDone, by: "TM", note: "Report on file" }];
        }
        await call("PUT", "/api/docs/contractor/" + id, { data: ct });
      }
    }, { DAY });

    // the records as the server stores them, without who saved them (the demo visitor is the only person in a demo)
    const data = (await a.evaluate(() => fetch("/api/data", { credentials: "same-origin" }).then(r => r.json()))).collections;
    const collections = {};
    for(const [coll, rows] of Object.entries(data)){
      if(!rows.length || coll === "team") continue;
      collections[coll] = rows.map(({ id, data: d }) => { delete d._meta; delete d._edits; return { id, data: d }; });
    }
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify({ about: "Sample building for the live demo. Made by tools/demo-seed.js; dates are moved forward from madeOn when a demo opens.", madeOn: iso(NOW), collections }, null, 1) + "\n");
    console.log(`Saved ${OUT}: ${Object.entries(collections).map(([k, v]) => v.length + " " + k).join(", ")}`);
  }catch(e){ console.error(e); process.exitCode = 1; }
  finally{ await b.close(); await h.stop(); }
})();
