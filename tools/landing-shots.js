"use strict";
// Takes the home page's example screenshots from the real app, filled with a sample office building.
// Run: node tools/landing-shots.js [outDir]   (needs Playwright; writes PNGs that tools/landing-shots.py turns into WebP)
const path = require("node:path");
const fs = require("node:fs");
const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
const { start } = require("../test/harness");

const OUT = process.argv[2] || path.join(__dirname, "..", "tmp-shots");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const DAY = 86400000;
const iso = d => { const x = new Date(d); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`; };
// the screenshots show a Tuesday morning, so Today has a full list whatever day they're taken
const NOW = (() => { const d = new Date(); d.setHours(9, 0, 0, 0); while(d.getDay() !== 2) d.setDate(d.getDate() + 1); return d; })();
// the app's fonts come from Google Fonts; with no internet here, serve local copies so the pages look as they do live
const FONT_DIR = process.env.FONT_DIR || "/tmp/claude-0/pk-fonts/gf/ofl";
const FACES = [["Barlow Condensed", "barlowcondensed/BarlowCondensed-SemiBold.ttf", 600], ["Barlow Condensed", "barlowcondensed/BarlowCondensed-Bold.ttf", 700],
  ["Barlow Condensed", "barlowcondensed/BarlowCondensed-ExtraBold.ttf", 800], ["IBM Plex Mono", "ibmplexmono/IBMPlexMono-Medium.ttf", 500],
  ["IBM Plex Mono", "ibmplexmono/IBMPlexMono-SemiBold.ttf", 600], ["IBM Plex Sans", "ibmplexsans/IBMPlexSans[wdth,wght].ttf", "400 600"]];
async function prep(ctx){
  await ctx.clock.setFixedTime(NOW);
  if(!fs.existsSync(FONT_DIR)) return;
  await ctx.route(/fonts\.googleapis\.com/, r => r.fulfill({ contentType: "text/css",
    body: FACES.map(([f, file, w], i) => `@font-face{font-family:"${f}";font-weight:${w};src:url(https://fonts.gstatic.com/local/${i}.ttf)}`).join("") }));
  await ctx.route(/fonts\.gstatic\.com\/local\/(\d+)\.ttf/, r => { const i = Number(r.request().url().match(/local\/(\d+)/)[1]);
    r.fulfill({ contentType: "font/ttf", body: fs.readFileSync(path.join(FONT_DIR, FACES[i][1])) }); });
}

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
  fs.mkdirSync(OUT, { recursive: true });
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

    const ctx = await b.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 }); await prep(ctx);
    const a = await ctx.newPage();
    await a.goto(link); await a.fill("#pw1", "dana-password-1"); await a.fill("#pw2", "dana-password-1"); await a.click("#setupBtn");
    await a.waitForURL(h.base + "/");
    await until(() => a.isVisible("#tab-sites"));
    // the location, through the setup steps
    await a.fill("#sName", "Riverside Office Center");
    await a.selectOption("#sType", "office");
    for(const attr of ["fireSprinklers", "generator", "elevators", "boilerPlant"]){
      const box = a.locator(`#sAttrs input[data-attr="${attr}"]`); if(await box.count() && await box.isVisible()) await box.check();
    }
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
      if(have.includes(e.name)) continue;   // already added as a critical system
      if(!(await a.isVisible("#addForm"))){ await a.click("#addOpen"); await until(() => a.isVisible("#addForm")); }
      await a.fill("#fName", e.name); await a.fill("#fMake", e.make); await a.fill("#fModel", e.model);
      if(e.year && await a.isVisible("#fYear")) await a.fill("#fYear", e.year);
      if(e.qty && await a.isVisible("#fQty")) await a.fill("#fQty", e.qty);
      if(e.loc && await a.isVisible("#fLoc")) await a.fill("#fLoc", e.loc);
      await a.click("#addBtn"); await sleep(700);
    }
    await sleep(1500);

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
          // most tasks done on time, a couple a few days late, the rest spread across their interval
          const iv = Number(t.intervalDays) || 30;
          // one task a few days late, three already done this morning, the rest spread across their interval
          const frac = n === 2 ? 1.1 : n % 10 === 0 ? 0 : 0.15 + ((n * 37) % 100) / 135;
          t.lastDone = iso(Date.now() - Math.round(iv * frac) * DAY);
          t.history = [{ date: t.lastDone, by: n % 3 ? "TM" : "JR" }];
        }
        if(year && !eq.installYear) eq.installYear = year;
        await call("PUT", "/api/docs/equipment/" + id, { data: eq });
      }
    }, { DAY });
    // in-house logs: the standard set, with a few months of entries
    await a.reload(); await until(() => a.isVisible(".tab"));
    await a.evaluate(() => document.querySelector('.tab[data-tab="logs"]').click());
    await until(() => a.isVisible('[data-lg="std"], [data-lg="mo"]'));
    await a.locator('[data-lg="std"], [data-lg="mo"]').first().click();
    await sleep(800);
    await a.evaluate(async ({ DAY }) => {
      const call = (m, u, body) => fetch(u, { method: m, credentials: "same-origin", headers: { "content-type": "application/json", "x-plantkeep": "1" }, body: body && JSON.stringify(body) }).then(r => r.json());
      const iso = d => { const x = new Date(d); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`; };
      const data = (await call("GET", "/api/data")).collections;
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
    }, { DAY });

    // ---------- the screenshots ----------
    const hideChrome = async pg => pg.addStyleTag({ content: "#dbErr,#fileNote,#roleBanner,#trialBanner,#wNewDot{display:none!important} *{transition:none!important;animation:none!important}" });
    await a.reload(); await until(() => a.isVisible(".tab")); await hideChrome(a);
    await a.setViewportSize({ width: 960, height: 700 });
    await a.evaluate(() => document.querySelector('.tab[data-tab="today"]').click()); await sleep(600);
    await a.screenshot({ path: path.join(OUT, "today-desktop.png") });

    // the phone: Today, as the engineer sees it in the morning
    const pc = await b.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true }); await prep(pc);
    await pc.addCookies(await ctx.cookies());
    const p = await pc.newPage();
    await p.goto(h.base + "/"); await until(() => p.isVisible(".tab")); await hideChrome(p);
    await p.evaluate(() => document.querySelector('.tab[data-tab="today"]').click()); await sleep(600);
    await p.screenshot({ path: path.join(OUT, "today-phone.png") });

    // the logs, with the fire extinguisher history open
    await a.setViewportSize({ width: 760, height: 1200 });
    await a.evaluate(() => document.querySelector('.tab[data-tab="logs"]').click()); await sleep(500);
    const ext = a.locator('.ct-row', { hasText: "Fire extinguisher" }).first();
    await ext.locator('[data-la="hist"]').click(); await sleep(400);
    await ext.screenshot({ path: path.join(OUT, "logs.png") });
    // one equipment card with its PM plan open
    await a.evaluate(() => document.querySelector('.tab[data-tab="equipment"]').click()); await sleep(500);
    const rtu = a.locator("#eqGrid .eq-item", { hasText: "Rooftop unit" }).first();
    await rtu.locator(".eq-row").click(); await sleep(400);
    await rtu.screenshot({ path: path.join(OUT, "equipment.png") });
    console.log("Screenshots in " + OUT);
  }catch(e){ console.error(e); process.exitCode = 1; }
  finally{ await b.close(); await h.stop(); }
})();
