"use strict";
// Browser test of the whole web app against a real local server and a fake AI service.
// Needs Playwright (dev only): NODE_PATH=<folder with playwright> node test/e2e.js
// Optional: PICS=a.png,b.png (photos to scan), BACKUP=backup.json (a BuildKeep backup to restore), SHOTS=<folder for screenshots>
const { chromium } = require("playwright");
const fs = require("node:fs");
const path = require("node:path");
const { start } = require("./harness");

const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log((ok ? "PASS " : "FAIL ") + name + (ok ? "" : "  -> " + JSON.stringify(detail))); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PICS = (process.env.PICS || "").split(",").filter(Boolean);
const BACKUP = process.env.BACKUP || "";
const SHOTS = process.env.SHOTS || path.join(require("node:os").tmpdir(), "plantkeep-shots");   // screenshots for a look afterwards
fs.mkdirSync(SHOTS, { recursive: true });

(async () => {
  const h = await start();
  const { base, fake } = h;
  const b = await chromium.launch();
  const errs = [];
  const newCtx = async (vp = { width: 1100, height: 1300 }, extra = {}) => {
    const ctx = await b.newContext({ viewport: vp, ...extra });
    await ctx.route(/fonts\.(googleapis|gstatic)\.com/, r => r.abort());
    return ctx;
  };
  const watch = (p, tag) => {
    p.on("pageerror", e => errs.push(tag + ": " + e.message));
    p.on("console", m => { if(m.type() === "error" && !/Failed to load resource|ERR_FAILED|net::|status of 40[134]|status of 409/.test(m.text())) errs.push(tag + " console: " + m.text()); });
  };
  const until = async (fn, ms = 6000) => { const t0 = Date.now(); while(Date.now() - t0 < ms){ try{ if(await fn()) return true; }catch(e){} await sleep(120); } return false; };
  // the Equipment tab shows its list first; the add form opens from the "Add equipment" button
  const openAdd = async pg => { if(!(await pg.isVisible("#addCard"))){ await pg.click("#addOpen"); await until(() => pg.isVisible("#addCard")); } };
  const data = pg => pg.evaluate(async () => (await (await fetch("/api/data", {credentials: "same-origin"})).json()).collections);
  const putDoc = (pg, coll, id, doc) => pg.evaluate(async ([coll, id, doc]) => (await fetch(`/api/docs/${coll}/${encodeURIComponent(id)}`, {method: "PUT", credentials: "same-origin", headers: {"content-type": "application/json", "x-plantkeep": "1"}, body: JSON.stringify({data: doc})})).status, [coll, id, doc]);
  try{
    // ---------- Master Console ----------
    const oc = await newCtx(); const o = await oc.newPage(); watch(o, "owner");
    await o.goto(base + "/");
    check("signed-out visitors see the home page", /Your building's maintenance, on record/.test(await o.textContent("h1")));
    await o.screenshot({ path: path.join(SHOTS, "landing_desktop.png"), fullPage: true });
    { const pc = await newCtx({ width: 375, height: 800 }); const pp = await pc.newPage(); watch(pp, "landing-phone"); await pp.goto(base + "/");
      check("the home page fits a phone without sideways scrolling", await pp.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      await pp.screenshot({ path: path.join(SHOTS, "landing_phone.png"), fullPage: true });
      await pp.emulateMedia({ colorScheme: "dark" }); await pp.screenshot({ path: path.join(SHOTS, "landing_phone_dark.png"), fullPage: true }); await pc.close(); }
    // pricing: the seven sizes, their monthly prices and a plain Stripe checkout link each
    {
      const c = await newCtx(); const p = await c.newPage(); watch(p, "pricing"); await p.goto(base + "/");
      const r = await p.evaluate(() => ({ prices: [...document.querySelectorAll("span.price")].map(x => x.textContent), links: [...document.querySelectorAll("a.buy")].map(a => a.href) }));
      await c.close();
      check("pricing: $5, $12, $19, $35, $49, $75 and $99 a month, each with its own plain Stripe checkout link", JSON.stringify(r.prices) === JSON.stringify(["$5", "$12", "$19", "$35", "$49", "$75", "$99"])
        && r.links.length === 7 && new Set(r.links).size === 7 && r.links.every(l => /^https:\/\/buy\.stripe\.com\/\w+$/.test(l)), r);
    }
    await o.click("header .signin");
    check("Sign in on the home page opens the sign-in form", await until(async () => o.url().endsWith("/login") && await o.isVisible("#loginForm")));
    await o.fill("#email", "owner@example.com"); await o.fill("#password", "wrong-password-x"); await o.click("#loginBtn");
    check("wrong password shows a clear message", await until(async () => /don't match/.test(await o.textContent("#loginErr"))));
    await o.fill("#password", "owner-password-123"); await o.click("#loginBtn");
    await o.waitForURL(base + "/admin");
    check("owner lands on the console", await until(async () => /On/.test(await o.textContent("#tAi"))) && (await o.textContent("#tHotels")) === "0");
    await o.fill('#addForm [name=name]', "Test Inn"); await o.fill('#addForm [name=adminEmail]', "gm@testinn.test"); await o.fill('#addForm [name=adminName]', "Gina");
    check("new customers start on the free trial unless you pick Paid now", (await o.inputValue('#addForm [name=trial]')) === "yes");
    await o.selectOption('#addForm [name=trial]', "no");
    await o.click('#addForm button[type=submit]');
    check("owner adds a hotel and gets a setup link", await until(async () => /\/login\?t=/.test(await o.inputValue("#newLink input"))));
    const setupLink = await o.inputValue("#newLink input");
    check("the hotel shows in the list", await until(async () => /Test Inn/.test(await o.textContent("#hotels"))));
    await o.screenshot({ path: path.join(SHOTS, "owner_console.png"), fullPage: true });

    // ---------- hotel admin sets up and uses the app ----------
    const ac = await newCtx(); const a = await ac.newPage(); watch(a, "gm");
    await a.goto(setupLink);
    check("setup link shows the hotel", await until(async () => /Test Inn/.test(await a.textContent("#setupSub"))) && (await a.inputValue("#name")) === "Gina");
    await a.fill("#pw1", "gina-password-1"); await a.fill("#pw2", "gina-password-2"); await a.click("#setupBtn");
    check("mismatched passwords are caught", /don't match/.test(await a.textContent("#setupErr")));
    await a.fill("#pw2", "gina-password-1"); await a.click("#setupBtn");
    await a.waitForURL(base + "/");
    check("the app opens on Locations for a new hotel", await until(() => a.isVisible("#tab-sites")));
    check("account panel shows who's signed in", await until(async () => /Signed in as Gina/.test(await a.textContent("#modePanel"))));
    const panel = await a.textContent("#modePanel");
    check("AI panel shows API on and the cost of each job next to the engineer's time", /API on/.test(panel) && /Read a data plate photo \(each\)/.test(panel) && /\$0\.48/.test(panel) && /AI/.test(panel));
    check("no file-only notices in the web app", await a.isHidden("#fileNote") && (await a.textContent("#tdBackup")).trim() === "");
    // Account is its own page, opened from the header
    await a.click("#wAcct");
    check("the Account button opens its own page with sign-in, AI and backup", await until(() => a.isVisible("#tab-account")) && await a.isVisible("#modePanel") && await a.isVisible("#backupBtn")
      && await a.isHidden("#tab-sites") && /Signed in as Gina/.test(await a.textContent("#tab-account")));
    check("the Account AI form has no pay field (pay is on the Team tab)", (await a.locator("#wAiForm input[name=rate]").count()) === 0 && await a.isVisible("#wAiForm"));
    check("the AI cost table is folded under Show what each AI job costs", await a.isHidden(".ai-jobs table") && /Show what each AI job costs/.test(await a.textContent(".ai-jobs summary")));
    check("Locations holds only locations", (await a.locator("#tab-sites #modePanel, #tab-sites #backupBtn, #tab-sites #restoreBox").count()) === 0);
    await a.click("#acctBack");
    check("Back leaves the Account page", await until(() => a.isVisible("#tab-sites")) && await a.isHidden("#tab-account"));
    check("the first location is a step-by-step setup", await a.isVisible("#wizSteps") && await a.isHidden("#sCity") && await a.isHidden("#siteSave"));
    await a.click("#wizNext");
    check("each step checks its required fields", await a.isHidden("#sCity"));
    await a.fill("#sName", "Main building"); await a.click("#wizNext");
    await a.fill("#sCity", "Wichita"); await a.click("#wizNext");
    check("a step can't be skipped without its state", await a.isHidden("#wizSum"));
    await a.selectOption("#sState", "KS"); await a.click("#wizNext");
    check("the last step reviews the choices", /Main building/.test(await a.textContent("#wizSum")) && /Wichita, Kansas/.test(await a.textContent("#wizSum")));
    await a.click("#wizBack"); check("Back goes to the previous step", await a.isVisible("#sCity")); await a.click("#wizNext");
    await a.screenshot({ path: path.join(SHOTS, "setup_wizard.png") });
    await a.click("#siteSave");
    check("location saves and jumps to Equipment", await until(() => a.isVisible("#tab-equipment")));
    check("no starter list or systems box pops up after saving", !(await a.locator("[aria-label='Critical building systems'], [aria-label='Starter pack']").count()));
    await a.fill("#fName", "Ice machine"); await a.fill("#fMake", "Hoshizaki"); await a.fill("#fModel", "KM-515MAJ"); await a.click("#addBtn");
    check("API on: the PM plan builds by itself", await until(async () => /Clean the condenser coil/.test(await a.textContent("#eqGrid")), 10000), await a.textContent("#eqGrid"));
    check("the plan, contractor check and lifespan all ran on the server's AI", await until(() => fake.calls.some(c => /outside contractor work/.test(c.text)) && fake.calls.some(c => /reviewing a preventive/.test(c.text))));
    // equipment: a short list first, the whole card on a tap, the add form behind a button
    {
      await a.click("#addClose");
      const row = a.locator("#eqGrid .eq-item", {hasText: "Ice machine"}).first();
      check("Equipment shows a short list first, with Add equipment as a button", await until(() => a.isHidden("#addCard")) && await a.isVisible("#addOpen") && await row.locator(".eq-row").isVisible());
      const rowText = await row.locator(".eq-row").textContent();
      check("each row shows the name, system, PM task count and a status badge", /Ice machine/i.test(rowText) && /\d+ PM tasks?/.test(rowText) && /High match|Partial match|Generic plan/.test(rowText), rowText);
      check("the full card stays closed until the row is tapped", await row.locator("article.eq").isHidden());
      await row.locator(".eq-row").click();
      check("tapping a row opens its card with the plan and actions", await row.locator("article.eq").isVisible() && /Clean the condenser coil/.test(await row.locator("article.eq").textContent()) && await row.locator('[data-act="editeq"]').isVisible());
      await row.locator(".eq-row").click();
      await a.click("#addOpen");
      check("Add equipment opens the form with the plate photo button and Paste a whole list", await until(() => a.isVisible("#addForm")) && await a.isVisible("#scanBox label[for=plate]") && await a.isVisible("#modeBtn"));
      await a.screenshot({ path: path.join(SHOTS, "desk_equipment.png"), fullPage: true });
    }
    // plate photos
    if(PICS.length >= 2){
      await a.setInputFiles("#plate", PICS.slice(0, 2));
      check("API on: photos are read by the server's AI", await until(async () => /S\/N AI2/.test(await a.textContent("#batchList")), 10000), await a.textContent("#batchList"));
      await a.locator("#batchList .brow").nth(0).locator('[data-bf="area"]').fill("Laundry");
      await a.locator("#batchList .brow").nth(1).locator('[data-bf="area"]').fill("Laundry");
      await a.click("#batchAdd");
      check("two washers become one item", await until(async () => /Washer/.test(await a.textContent("#eqGrid"))));
    }
    // full-size phone photos: sent at the detail Claude can read, a photo a group couldn't read gets a second look alone,
    // and a partly read plate is kept and flagged instead of thrown away
    {
      const big = await a.evaluate(async () => {
        const out = [];
        for(let n = 1; n <= 3; n++){
          const c = document.createElement("canvas"); c.width = 4032; c.height = 3024; const g = c.getContext("2d");
          g.fillStyle = "#6b6f72"; g.fillRect(0, 0, c.width, c.height); g.fillStyle = "#d9dcde"; g.fillRect(1500, 1100, 1000, 700);
          g.fillStyle = "#111"; g.font = "28px sans-serif";
          ["MODEL NO. KM-515MAJ", "SERIAL NO. L00" + n + "123", "115V 60HZ 1PH", "R-404A 13.4 OZ"].forEach((l, i) => g.fillText(l, 1540, 1170 + i * 48));
          out.push(await new Promise(res => c.toBlob(b => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(",")[1]); fr.readAsDataURL(b); }, "image/jpeg", 0.92)));
        }
        return out;
      });
      const files = big.map((b64, i) => ({ name: `plate${i + 1}.jpg`, mimeType: "image/jpeg", buffer: Buffer.from(b64, "base64") }));
      const before = fake.calls.length;
      fake.state.unreadable = 2;
      await a.click('.tab[data-tab="equipment"]');
      await a.setInputFiles("#plateLib", files);
      const rowsDone = await until(async () => { const t = await a.textContent("#batchList"); return /S\/N AI1/.test(t) && /S\/N AI3/.test(t) && /S\/N HZ1/.test(t); }, 20000);
      const sent = fake.calls.slice(before).filter(c => c.images);
      const dims = sent.flatMap(c => c.dims);
      const sizesOk = dims.length >= 4 && dims.every(d => d && Math.max(d.w, d.h) >= 2000 && Math.max(d.w, d.h) <= 2576 && Math.ceil(d.w / 28) * Math.ceil(d.h / 28) <= 4784);
      check("full-size photos go at the detail Claude can read (2000-2576px, within 4,784 image tokens)", sizesOk, dims);
      check("a photo the group couldn't read gets a second look on its own and is filled in", rowsDone && sent.length === 2 && sent[0].images === 3 && sent[1].images === 1, { rowsDone, sent: sent.map(c => c.images), list: await a.textContent("#batchList") });
      fake.state.unreadable = 0;
      await a.click("#batchCancel");
      fake.state.partial = true;
      await a.setInputFiles("#plate", files.slice(0, 1));
      const partial = await until(async () => /Partly read/.test(await a.textContent("#scanMsg")), 10000);
      check("a partly read plate is kept and flagged for a check, not thrown away", partial && (await a.inputValue("#fModel")) === "KM-515MAJ", { msg: await a.textContent("#scanMsg"), model: await a.inputValue("#fModel") });
      fake.state.partial = false;
      await a.fill("#fName", ""); await a.fill("#fMake", ""); await a.fill("#fModel", ""); await a.fill("#fNotes", "");
    }
    // contractor work: only state law, fire/building code, or work that clearly saves money (with why);
    // warranty and installation items drop out, and a check made under the older rules runs again once
    {
      const mig = await until(async () => a.evaluate(async () => { const d = (await (await fetch("/api/data", {credentials: "same-origin"})).json()).collections; return d.sites.length && d.equipment.length && d.sites.every(x => x.data.schema === 2 && x.data.typeId === "hotel") && d.equipment.every(x => x.data.systemId && x.data.criticality); }), 8000);
      check("existing data is moved to the any-building model on load (type Hotel, systems, criticality)", mig);
      fake.state.ctMix = true;
      const sid = await a.evaluate(async () => { const r = await fetch("/api/data", {credentials: "same-origin"}); return (await r.json()).collections.sites[0].id; });
      await a.evaluate(async sid => {
        const doc = {name: "Pool dehumidifier", make: "Desert Aire", model: "LV", qty: 1, location: "Pool", siteId: sid, status: "ready", createdAt: new Date().toISOString(),
          plan: {identified: "Pool dehumidifier", confidence: "medium", specs: [], caution: "", tasks: [], skipped: []}, builtAt: "2026-09-01",
          contractor: {items: [{id: "c0-old", title: "Factory-authorized startup/commissioning", category: "warranty", intervalDays: 365, vendor: "Desert Aire technician", basis: "Old.", condition: "", source: null, lastDone: null, history: [], dismissed: false}],
            vendors: [], notWorth: [], verified: false, state: "KS", builtAt: "2026-09-01"}};
        await fetch("/api/docs/equipment/olddh1", {method: "PUT", credentials: "same-origin", headers: {"content-type": "application/json", "x-plantkeep": "1"}, body: JSON.stringify({data: doc})});
      }, sid);
      const before = fake.calls.length;
      await a.reload(); await until(() => a.isVisible(".tab"));
      await a.click('.tab[data-tab="contractor"]');
      const reran = await until(() => fake.calls.slice(before).some(c => /outside contractor work to pay for/.test(c.text)), 15000);
      const shown = await until(async () => /Refrigerant leak check/.test(await a.textContent("#ctList")), 15000);
      const list = await a.textContent("#ctList");
      check("a contractor check made under the older rules runs again by itself", reran && shown, list.slice(0, 300));
      check("warranty and installation items aren't listed under Contractor", !/Factory-authorized|Electrical installation/.test(list), list.slice(0, 600));
      check("state-required and money-saving items are", /State boiler inspection/.test(list) && /Refrigerant leak check/.test(list));
      await a.locator('.ct-row:has-text("Refrigerant leak check") [data-act="details"]').click();
      const detail = await a.locator('.ct-row:has-text("Refrigerant leak check") .ct-detail').textContent();
      check("a money-saving item says why it saves money", /Why it saves money:/.test(detail) && /\$6,000 compressor/.test(detail) && /Not required/.test(detail), detail);
      await a.locator('.ct-row:has-text("Refrigerant leak check")').screenshot({ path: path.join(SHOTS, "contractor_saves_money.png") });
      fake.state.ctMix = false;
      await a.click('.tab[data-tab="equipment"]');
    }
    // chat
    await a.click('.tab[data-tab="chat"]');
    await a.fill("#msg", "No heat in 214"); await a.click("#send");
    check("chat answers stream in from the server", await until(async () => /Check the breaker first/.test(await a.locator("#log .msg.bot").last().textContent())));

    // ---------- several rooms and areas at once ----------
    await a.evaluate(() => document.querySelector('.tab[data-tab="rooms"]').click());
    await a.evaluate(() => { document.querySelector("#placeAdd").open = true; });
    await a.fill("#placeForm textarea[name=name]", "Laundry, Fitness, 101-105\n201-203, Guest laundry, laundry");
    await a.click("#placeForm button[type=submit]");
    const places = await until(() => a.evaluate(async () => { const d = (await (await fetch("/api/data", {credentials: "same-origin"})).json()).collections; const s = d.sites[0].data; const n = (s.places || []).map(p => p.name); return n.length === 11 && n.includes("103") && n.includes("202") && n.includes("Guest laundry") ? n : false; }), 6000);
    check("rooms and areas can be added several at once, with number ranges", !!places, places);
    check("the add message counts them and skips repeats", /Added 11\. 1 was already on the list/.test(await a.textContent("#placeMsg")));
    await a.screenshot({ path: path.join(SHOTS, "rooms_bulk.png"), fullPage: true });

    // ---------- a second device sees changes live ----------
    const a2c = await newCtx({ width: 390, height: 844 }, { isMobile: true, hasTouch: true }); const a2 = await a2c.newPage(); watch(a2, "gm-phone");
    await a2.goto(base + "/login"); await a2.fill("#email", "gm@testinn.test"); await a2.fill("#password", "gina-password-1"); await a2.click("#loginBtn");
    await a2.waitForURL(base + "/");
    await until(() => a2.isVisible(".tab"));
    await a2.click('.tab[data-tab="equipment"]');
    check("the phone sees the same equipment", await until(async () => /Ice machine/i.test(await a2.textContent("#eqGrid"))));
    await a.click('.tab[data-tab="equipment"]'); await openAdd(a);
    await a.fill("#fName", "Pool pump"); await a.fill("#fMake", "Pentair"); await a.click("#addBtn");
    check("an item added on the computer appears on the phone without reloading", await until(async () => /Pool pump/i.test(await a2.textContent("#eqGrid")), 8000));
    await a2.screenshot({ path: path.join(SHOTS, "phone_equipment.png") });

    // ---------- team ----------
    await a.click('.tab[data-tab="team"]');
    await a.fill('#tInvite [name=name]', "Tim"); await a.fill('#tInvite [name=email]', "tech@testinn.test"); await a.fill('#tInvite [name=pay]', "22.5"); await a.click('#tInvite button[type=submit]');
    check("admin adds a person on the Team page and gets a setup link", await until(async () => /\/login\?t=/.test(await a.inputValue("#teamBox .notice input"))));
    check("the pay the Administrator typed is saved for that person", await a.evaluate(() => { const i = document.querySelector("[data-tpay]"); return !!document.querySelector("[data-person]") && [...document.querySelectorAll("[data-tpay]")].some(x => x.value === "22.5"); }));
    const invite = await a.inputValue("#teamBox .notice input");
    const tc = await newCtx(); const t = await tc.newPage(); watch(t, "tech");
    await t.goto(invite); await until(() => t.isVisible("#setupForm"));
    await t.fill("#name", "Tim"); await t.fill("#pw1", "tim-password-1"); await t.fill("#pw2", "tim-password-1"); await t.click("#setupBtn");
    await t.waitForURL(base + "/");
    await until(async () => /Technician/.test(await t.textContent("#modePanel")));
    check("a technician sees the AI setting but can't change it, and has no Team tab", await t.locator('#wAiForm input[name=mode]').first().isDisabled() && /Only the Administrator/.test(await t.textContent("#modePanel")) && await t.evaluate(() => document.querySelector("#tabTeam").hidden));
    await tc.close();

    // ---------- cost check: when AI costs more than the time, BuildKeep does it by hand ----------
    await a.click('.tab[data-tab="team"]');
    await a.fill('#tDefault input[name=rate]', "0.01"); await a.click('#tDefault button[type=submit]');
    check("the job table flips to 'You' when AI costs more (pay set on the Team tab)", await until(async () => /You \(AI costs more\)/.test(await a.textContent("#modePanel"))));
    await a.click('.tab[data-tab="equipment"]'); await openAdd(a);
    await a.fill("#fName", "Water heater"); await a.click("#addBtn");
    check("then a new item gets BuildKeep's built-in plan instead of AI", await until(async () => /Drain and flush sediment/.test(await a.textContent("#eqGrid")), 8000));
    await a.click('.tab[data-tab="team"]');
    await a.fill('#tDefault input[name=rate]', "19"); await a.click('#tDefault button[type=submit]');
    await sleep(300);

    // ---------- API off: manual mode ----------
    await a.click("#wAcct"); await until(() => a.isVisible("#wAiForm"));
    await a.check('#wAiForm input[value=off]');
    await Promise.all([a.waitForEvent("load"), a.click('#wAiForm button[type=submit]')]);
    await until(() => a.isVisible(".tab"));
    const before = fake.calls.length;
    await a.click('.tab[data-tab="equipment"]');
    check("API off: the photo buttons stay for typing plates in", await until(async () => /API is off/.test(await a.textContent("#scanMsg"))));
    await openAdd(a);
    check("API off: the photo button is inside the add form", await a.isVisible("#scanBox label[for=plate]"));
    await a.fill("#fName", "PTAC"); await a.fill("#fMake", "Amana"); await a.fill("#fQty", "40"); await a.fill("#fYear", "2016"); await a.click("#addBtn");
    check("API off: PTAC gets the built-in plan", await until(async () => /Clean washable filters/.test(await a.textContent("#eqGrid")), 8000));
    if(PICS.length){
      await a.setInputFiles("#plateLib", PICS.slice(0, 1));
      check("API off: a photo opens a row to type the plate in", await until(async () => /Type what this plate says/.test(await a.textContent("#batchList"))));
      await a.locator("#batchList .brow").first().locator('[data-bf="name"]').fill("Dryer");
      await a.click("#batchAdd");
      check("API off: the typed plate is added with the built-in dryer plan", await until(async () => /Clean the lint compartment/.test(await a.textContent("#eqGrid")), 8000));
    }
    await a.click("#modeBtn"); await a.fill("#pasteText", "Ice machine, Scotsman C0530, ice room, qty 2\nWater softener"); await a.click("#parseBtn");
    check("API off: a pasted list is read without AI", await until(async () => /Found 2 items/.test(await a.textContent("#parseMsg"))) && /Scotsman C0530/.test(await a.textContent("#parsed")));
    await a.click("#modeBtn");
    await a.click('.tab[data-tab="contractor"]');
    check("API off: the standard property checklist is offered for Kansas", await until(async () => /Load the standard checklist/.test(await a.textContent("#tab-contractor"))) && !/with AI/.test(await a.textContent("#tab-contractor")));
    await a.click('[data-gen="std"]');
    check("standard checklist loads", await until(async () => /Fire extinguisher annual service/.test(await a.textContent("#tab-contractor"))));
    await a.click('.tab[data-tab="chat"]');
    check("API off: the chat says why it's off", /API is off for this account/.test(await a.textContent("#log")));
    check("API off: no AI calls at all", fake.calls.length === before, fake.calls.length - before);
    await a.click('.tab[data-tab="capital"]');
    check("API off: lifespans come from BuildKeep's built-in ranges", /BuildKeep's built-in typical range/.test(await a.textContent("#tab-capital")));

    // ---------- restore on a one-location plan: the backup's location has a different id ----------
    {
      const backup = await a.evaluate(async () => {
        const d = (await (await fetch("/api/data", {credentials: "same-origin"})).json()).collections;
        const old = d.sites[0].id, nu = "restored" + Date.now().toString(36);
        const col = {}; for(const k of Object.keys(d)) col[k] = JSON.parse(JSON.stringify(d[k]).split(old).join(nu));
        return {app: "BuildKeep", version: 1, exportedAt: new Date().toISOString(), settings: {initials: ""}, collections: col, oldId: old, newId: nu};
      });
      check("the backup made for the restore test has one location with a new id", backup.collections.sites.length === 1 && backup.collections.sites[0].id === backup.newId);
      await a.click("#wAcct");
      await a.setInputFiles("#restoreIn", { name: "buildkeep-backup.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(backup)) });
      await until(() => a.isVisible("#restoreYes")); await a.click("#restoreYes");
      check("a backup restores on a one-location plan (the old location is cleared first)", await until(async () => /Restored/.test(await a.textContent("#restoreBox")), 20000), await a.textContent("#restoreBox"));
      const after = await data(a);
      check("only the backup's location is left, with its equipment, contractor and log records", after.sites.length === 1 && after.sites[0].id === backup.newId && after.equipment.every(e => e.data.siteId === backup.newId)
        && after.contractor.every(x => x.id !== backup.oldId) && after.logs.every(x => x.id !== backup.oldId), {sites: after.sites.map(x => x.id), ct: after.contractor.map(x => x.id)});
      check("the app switches to the restored location", await until(async () => (await a.evaluate(() => document.querySelector("#siteSel").value)) === backup.newId));
      // a backup with more locations than the plan includes stops before anything is changed
      const was = await data(a);
      // (it also leaves out one equipment item, which a restore would otherwise clear first)
      const two = {...backup, collections: {...backup.collections, equipment: backup.collections.equipment.slice(1), sites: [...backup.collections.sites, {id: "second" + Date.now().toString(36), data: {...backup.collections.sites[0].data, name: "Second building"}}]}};
      await a.setInputFiles("#restoreIn", { name: "buildkeep-backup-2.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(two)) });
      await until(() => a.isVisible("#restoreYes")); await a.click("#restoreYes");
      check("a backup with more locations than the plan says so and how to add them", await until(async () => /This backup has 2 locations but your plan includes 1\. Email support\.buildkeeppro@gmail\.com to add locations, then restore again\./.test(await a.textContent("#restoreBox"))), await a.textContent("#restoreBox"));
      const now = await data(a), ids = d => Object.keys(d).sort().map(k => k + ":" + d[k].map(x => x.id).sort().join(",")).join("|");
      check("... before changing anything", ids(now) === ids(was), {was: ids(was), now: ids(now)});
    }

    // ---------- restore a backup into the web app ----------
    if(BACKUP){
      await a.click("#wAcct");
      await a.setInputFiles("#restoreIn", BACKUP); await sleep(200);
      await a.click("#restoreYes");
      check("a backup made before the rename (FixFlow) restores into the web app", await until(async () => /Restored/.test(await a.textContent("#restoreBox")), 20000), await a.textContent("#restoreBox"));
      await a.reload(); await until(() => a.isVisible(".tab"));
      check("restored records are on the server after reload", await until(async () => Number(await a.textContent("#cntEq")) >= 10));
    }

    // ---------- any building: starter pack with no AI ----------
    {
      await a.evaluate(() => document.querySelector('.tab[data-tab="sites"]').click());
      check("with one location on the plan, the add form says how to get another", await until(async () => await a.isHidden("#siteForm") && /plan includes one location/.test(await a.textContent("#siteLimit"))));
      await a.locator(".site[data-site]").first().locator("[data-sact=edit]").click();
      check("Edit on a location opens its details even when the plan is full", await until(async () => await a.isVisible("#siteForm") && (await a.inputValue("#sName")) === "Main building" && /Edit Main building/.test(await a.textContent("#siteFormTitle"))));
      await a.fill("#sNotes", "Front desk has the boiler room key"); await a.click("#siteSave");
      check("the edit saves and the form closes again", await until(async () => await a.isHidden("#siteForm") && await a.evaluate(async () => { const d = (await (await fetch("/api/data", {credentials: "same-origin"})).json()).collections; return d.sites.some(x => x.data.notes === "Front desk has the boiler room key"); })));
      await o.reload(); await until(async () => /Test Inn/.test(await o.textContent("#hotels")));
      await o.locator(".hotel", {hasText: "Test Inn"}).locator("[data-maxsites]").fill("2");
      await o.locator(".hotel", {hasText: "Test Inn"}).locator('[data-act="maxsites"]').click();
      check("the Master Console adds a location to the plan", await until(async () => /1 of 2 locations/.test(await o.textContent("#hotels"))));
      // free trial: everything works but downloads, until it's ended in the console
      await o.locator(".hotel", {hasText: "Test Inn"}).locator('[data-act="trial"]').click();
      check("the Master Console starts a 14-day free trial", await until(async () => /Trial · 14 days left/i.test(await o.textContent("#hotels"))));
      await a.reload(); await until(() => a.isVisible(".tab"));
      check("a trial customer sees how many trial days are left", await until(async () => await a.isVisible("#trialBanner") && /Free trial: 14 days left/.test(await a.textContent("#trialBanner"))), await a.textContent("#trialBanner"));
      await a.evaluate(() => document.querySelector("#fullReport").click());
      check("during the trial the Excel report doesn't download", await until(async () => /Downloads open when your plan starts/.test(await a.textContent("#fullReport"))));
      await a.evaluate(() => document.querySelector("#backupBtn").click());
      check("during the trial backups don't download, and no copy-and-paste version is shown", await until(async () => /Downloads open when your plan starts/.test(await a.textContent("#backupMsg"))) && !(await a.evaluate(() => /buildkeep-backup/.test(document.body.innerText))));
      await a.evaluate(() => document.querySelector("#formsBtn").click());
      check("during the trial the printable log forms don't download", await until(async () => /Downloads open when your plan starts/.test(await a.textContent("#formsBtn"))));
      check("the Logs tab offers log forms picked for the building type", /Printable log forms/.test(await a.textContent("#formsPanel")) && /forms, like/.test(await a.textContent("#formsMeta")), await a.textContent("#formsMeta"));
      await o.locator(".hotel", {hasText: "Test Inn"}).locator('[data-act="trial"]').click();
      check("ending the trial in the Master Console", await until(async () => !/Trial ·/i.test(await o.textContent("#hotels"))));
      {
        // online signup: after checkout Stripe sends the customer to /welcome, which opens the account
        fake.state.checkouts = { cs_test_e2ewelcome12345: { status: "complete", mode: "subscription", created: Math.floor(Date.now() / 1000), metadata: { tier: "home" },
          customer_details: { email: "home@owner.test", business_name: "Maple Street House" }, subscription: { status: "trialing" } } };
        const wc = await newCtx({ width: 390, height: 844 }); const w = await wc.newPage(); watch(w, "welcome");
        await w.goto(base + "/welcome?session_id=cs_test_e2ewelcome12345");
        check("the welcome page opens a new customer's account after checkout", await until(async () => /Your account is ready/.test(await w.textContent("h1")) && /Maple Street House/.test(await w.textContent("#box")) && /free trial runs through/.test(await w.textContent("#box"))));
        await w.click("text=Set your password");
        check("... and its button goes to setting a password", await until(async () => /\/login\?t=/.test(w.url()) && /Maple Street House/.test(await w.textContent("body"))));
        const w2 = await wc.newPage(); await w2.goto(base + "/welcome");
        check("the welcome page without a checkout just says thank you", await until(async () => /Thank you/.test(await w2.textContent("h1"))));
        const conversions = pg => pg.evaluate(() => (window.dataLayer || []).map(a => Array.from(a)).filter(a => a[0] === "event" && a[1] === "conversion"));
        check("the real conversion label is set", /var CONVERSION_LABEL = "5y1XCNKp2JgdEIay6_VE";/.test(await (await fetch(base + "/welcome")).text()));
        check("a page with no checkout doesn't fire the conversion", (await conversions(w2)).length === 0);
        // with a label: fires once BuildKeep confirms the checkout, with the session id; never for a page without a real checkout
        await wc.route(/\/welcome(\?|$)/, async r => { const res = await r.fetch(); r.fulfill({ response: res, body: (await res.text()).replace(/var CONVERSION_LABEL = "[^"]*";/, 'var CONVERSION_LABEL = "TESTLABEL";') }); });
        const w3 = await wc.newPage(); await w3.goto(base + "/welcome?session_id=cs_test_e2ewelcome12345");
        await until(async () => /You're all set|Your account is ready/.test(await w3.textContent("h1")));
        const fired = await conversions(w3);
        check("after a confirmed signup the conversion fires with the label and the checkout id", fired.length === 1 && fired[0][2].send_to === "AW-18500737286/TESTLABEL" && fired[0][2].transaction_id === "cs_test_e2ewelcome12345", fired);
        const w4 = await wc.newPage(); await w4.goto(base + "/welcome"); await until(async () => /Thank you/.test(await w4.textContent("h1")));
        const w5 = await wc.newPage(); await w5.goto(base + "/welcome?session_id=cs_test_nosuchcheckout99"); await until(async () => /Thank you/.test(await w5.textContent("h1")));
        check("a welcome page with no checkout, or a made-up one, never fires the conversion", (await conversions(w4)).length === 0 && (await conversions(w5)).length === 0);
        await wc.close();
        await o.reload(); await until(async () => /Maple Street House/.test(await o.textContent("#hotels")));
        const maple = o.locator(".hotel", {hasText: "Maple Street House"});
        check("the Master Console shows an online signup that hasn't set a password yet", /Not set up yet: home@owner\.test hasn't set a password/.test(await maple.textContent()));
        await maple.locator("[data-adminlink]").click();
        check("... and Get their setup link shows the link to send", await until(async () => /\/login\?t=/.test(await maple.locator(".linkbox input").inputValue())));
        // remove it again so the console checks below find Test Inn first
        await o.evaluate(async () => {
          const call = (m, u, body) => fetch(u, {method: m, credentials: "same-origin", headers: {"content-type": "application/json", "x-plantkeep": "1"}, body: body && JSON.stringify(body)}).then(r => r.json());
          const c = (await call("GET", "/api/admin/overview")).companies.find(x => x.name === "Maple Street House");
          await call("PUT", "/api/admin/companies/" + c.id, {status: "suspended"}); await call("DELETE", "/api/admin/companies/" + c.id, {confirm: "Maple Street House"});
        });
      }
      await a.reload(); await until(() => a.isVisible(".tab"));
      await a.evaluate(() => document.querySelector('.tab[data-tab="sites"]').click());
      await until(() => a.isVisible("#siteForm"));
      await a.fill("#sName", "Gas Stop"); await a.fill("#sCity", "Wichita"); await a.selectOption("#sState", "KS"); await a.selectOption("#sType", "gas-station");
      check("the location form asks only for critical systems", await until(async () => /Emergency generator/.test(await a.textContent("#sAttrs")) && !/pool|kitchen|laundry|fuel/i.test(await a.textContent("#sAttrs"))));
      const calls0 = fake.calls.length;
      await a.check('#sAttrs input[data-attr="generator"]'); await a.click("#siteSave");
      check("checked systems are added with a built-in plan", await until(async () => /Generator/.test(await a.textContent("#eqGrid"))));
      await sleep(1500);
      check("adding critical systems made no AI calls", fake.calls.length === calls0, fake.calls.slice(calls0).map(c => c.text.slice(0, 60)));
      {
        const t = await a.locator("#eqGrid .eq-item", {hasText: "Generator"}).first().textContent();
        check("critical-system items say Built-in plan", /Built-in plan/.test(t) && !/Partial match|No model number/.test(t), t.slice(0, 300));
      }
      const data = await a.evaluate(async () => (await (await fetch("/api/data", {credentials: "same-origin"})).json()).collections);
      const site = data.sites.find(x => x.data.name === "Gas Stop");
      check("the location saved its type and attributes", site && site.data.typeId === "gas-station" && site.data.attributes.generator === true && site.data.attributes.firePump === false && site.data.jurisdiction.state === "KS");
      check("the Rooms tab is named for the building (Bays at a gas station)", await until(async () => /^Bays/.test((await a.textContent('.tab[data-tab="rooms"]')).trim())), await a.textContent('.tab[data-tab="rooms"]'));
      const setAi = m => a.evaluate(async m => (await fetch("/api/company", {method: "PUT", credentials: "same-origin", headers: {"content-type": "application/json", "x-plantkeep": "1"}, body: JSON.stringify({aiMode: m, laborRate: 19})})).status, m);
      await setAi("on"); await a.reload(); await until(async () => (await a.locator("#siteSel option").count()) > 1);
      await a.evaluate(() => { const s = document.querySelector("#siteSel"); s.value = [...s.options].find(o => /Gas Stop/.test(o.textContent)).value; s.dispatchEvent(new Event("change")); document.querySelector('.tab[data-tab="equipment"]').click(); });
      await openAdd(a);
      await a.fill("#fName", "Walk-in beer cave"); await a.selectOption("#fSys", "refrigeration"); await a.selectOption("#fCrit", "critical"); await a.fill("#fBldg", "Store"); await a.fill("#fFloor", "1"); await a.fill("#fLife", "15"); await a.click("#addBtn");
      const eq2 = await until(() => a.evaluate(async () => { const d = (await (await fetch("/api/data", {credentials: "same-origin"})).json()).collections; const e = d.equipment.find(x => x.data.name.toLowerCase() === "walk-in beer cave"); return e && e.data.systemId === "refrigeration" && e.data.criticality === "critical" && e.data.place.building === "Store" && e.data.place.floor === "1" && e.data.expectedLifeYears === 15; }), 8000);
      check("system, criticality, building, floor and expected life are saved from the add form", eq2);
      const isPlan = c => /maintenance planner for a gas station writing a preventive maintenance/.test(c.text);
      await until(() => fake.calls.some(isPlan), 20000); const planCall = fake.calls.find(isPlan);
      check("AI prompts name the building type and carry its limits (gas station, not hotel)", planCall && /gas station/.test(planCall.full) && /SITE LIMITS/.test(planCall.full) && !/hotel/i.test(planCall.full), planCall ? planCall.text.slice(0, 200) : {last: fake.calls.slice(-3).map(c => c.text.slice(0, 80)), doc: await a.evaluate(async () => { const d = (await (await fetch("/api/data", {credentials: "same-origin"})).json()).collections; const x = d.equipment.find(y => y.data.name.toLowerCase() === "walk-in beer cave"); return x && {st: x.data.status, src: x.data.plan && x.data.plan.source, err: x.data.error}; })});
      await setAi("off");
      await a.evaluate(() => document.querySelector('.tab[data-tab="sites"]').click());
      check("there is no Save as my template option", (await a.locator("button[data-sact=tpl]").count()) === 0 && !/My templates/.test(await a.textContent("#sType")));
    }
    // ---------- vehicles ----------
    {
      const pickSite = name => a.evaluate(n => { const s = document.querySelector("#siteSel"); s.value = [...s.options].find(o => o.textContent.includes(n)).value; s.dispatchEvent(new Event("change")); }, name);
      const tab = t => a.evaluate(t => document.querySelector(`.tab[data-tab="${t}"]`).click(), t);
      const vehs = async () => (await data(a)).equipment.filter(e => e.data.kind === "vehicle");
      const localIso = n => a.evaluate(n => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }, n);
      const aiJobs = []; const onReq = r => { if(/\/api\/ai$/.test(r.url()) && r.method() === "POST"){ try{ aiJobs.push(JSON.parse(r.postData()).action); }catch(e){} } };
      a.on("request", onReq);
      const setAiV = m => a.evaluate(async m => (await fetch("/api/company", {method: "PUT", credentials: "same-origin", headers: {"content-type": "application/json", "x-plantkeep": "1"}, body: JSON.stringify({aiMode: m, laborRate: 19})})).status, m);
      await setAiV("on"); await a.reload(); await until(async () => (await a.locator("#siteSel option").count()) > 1);
      await pickSite("Gas Stop"); await tab("vehicles");
      const eqCount = await a.textContent("#cntEq");
      check("vehicles: a commercial location's tab says Company vehicles", await until(async () => (await a.textContent("#vehTab")) === "Company vehicles" && /Company vehicles/.test(await a.textContent("#vehTitle"))));
      check("vehicles: with none yet, the add form is open", await until(() => a.isVisible("#vAddForm")));
      const reg = await localIso(20);
      const f = n => `#vAddForm [name=${n}]`;
      await a.fill(f("name"), "Shop van"); await a.fill(f("year"), "2019"); await a.fill(f("make"), "Ford"); await a.fill(f("model"), "Transit 250"); await a.fill(f("color"), "White");
      await a.fill(f("plate"), "ks 123"); await a.fill(f("vin"), "1FTYR2CM0KKA12345"); await a.fill(f("meter"), "42000"); await a.fill(f("assigned"), "Gina"); await a.fill(f("reg"), reg); await a.fill(f("notes"), "Ladder rack");
      const calls0 = fake.calls.length;
      await a.click("#vAddBtn");
      check("vehicles: adding one builds an AI PM plan from the year, make and model", await until(async () => /Change engine oil and filter/.test(await a.textContent("#vehGrid")), 15000), await a.textContent("#vehGrid"));
      const vCalls = fake.calls.slice(calls0);
      check("vehicles: the AI was asked for an in-house vehicle plan (one call, no equipment-style review)", vCalls.some(c => /PM\) plan for one vehicle/.test(c.text) && /2019/.test(c.full) && /Transit 250/.test(c.full) && /OUT OF SCOPE/.test(c.full)) && !vCalls.some(c => /reviewing a preventive/.test(c.text)), vCalls.map(c => c.text.slice(0, 80)));
      check("vehicles: the lookup counts as a plan job on the AI allowance, like equipment", aiJobs.includes("plan"), aiJobs);
      let v = (await vehs())[0];
      const oil = v && v.data.plan.tasks.find(t => /oil/.test(t.title));
      check("vehicles: the record keeps every field", v && v.data.name === "Shop van" && v.data.installYear === 2019 && v.data.make === "Ford" && v.data.model === "Transit 250" && v.data.color === "White"
        && v.data.plate === "KS 123" && v.data.vin === "1FTYR2CM0KKA12345" && v.data.meter === 42000 && v.data.meterUnit === "miles" && v.data.assignedTo === "Gina" && v.data.regExpires === reg && v.data.notes === "Ladder rack" && v.data.systemId === "vehicles", v && v.data);
      check("vehicles: tasks go by mileage or time, and shop work is not a task", oil && oil.intervalMeter === 5000 && oil.intervalDays === 182 && !v.data.plan.tasks.some(t => /flush|transmission/i.test(t.title)), v && v.data.plan.tasks);
      const shop = (v && v.data.contractor && v.data.contractor.items) || [];
      check("vehicles: shop work is listed as recommended contractor work, with its mileage", shop.some(c => c.title === "Brake fluid flush" && c.category === "recommended") && shop.some(c => c.title === "Transmission fluid change" && c.intervalMeter === 150000), shop);
      const card = await a.textContent("#vehGrid");
      check("vehicles: the card shows the plan by mileage or time and the recommended contractor work", /every 5,000 mi or 6 mo/.test(card) && /Recommended contractor work/.test(card) && /Brake fluid flush/.test(card), card.slice(0, 800));
      check("vehicles: they're on their own tab, not the Equipment list", (await a.textContent("#cntVeh")) === "1" && (await a.textContent("#cntEq")) === eqCount && !/Shop van/.test(await a.textContent("#eqGrid")));
      check("vehicles: the registration reminder shows on the card", /Registration expires in 20d/.test(card), card.slice(0, 400));
      await tab("today");
      check("vehicles: and on Today", await until(async () => /Vehicle paperwork:.*Shop van: registration expires in 20d/.test(await a.textContent("#tdVehDocs"))), await a.textContent("#tdVehDocs"));
      await a.click("#tdVehDocs [data-gotab]");
      check("vehicles: the Today notice opens the vehicles tab", await until(() => a.isVisible("#tab-vehicles")));
      await tab("schedule");
      check("vehicles: their PM tasks are on the Schedule with the mileage", await until(async () => /Shop van · every 5,000 mi or 6 mo/.test(await a.textContent("#taskList"))));
      await tab("vehicles");
      // a new mileage reading makes the oil change due by mileage before its date
      await a.fill(`[data-vmeter="${v.id}"] input[name=meter]`, "47500"); await a.click(`[data-vmeter="${v.id}"] button[type=submit]`);
      check("vehicles: past the mileage, a task is due by mileage", await until(async () => /Due by mileage · 500 mi over/.test(await a.textContent("#vehGrid"))), await a.textContent("#vehGrid"));
      await a.click(`#vehGrid [data-vact="done"][data-task="${oil.id}"]`);
      await until(() => a.isVisible(`[data-vdone="${v.id}|${oil.id}"]`));
      await a.fill(`[data-vdone="${v.id}|${oil.id}"] input[name=meter]`, "47600"); await a.click(`[data-vdone="${v.id}|${oil.id}"] button[type=submit]`);
      const doneOk = await until(async () => { const x = (await vehs())[0].data, t = x.plan.tasks.find(y => y.id === oil.id); return t.lastMeter === 47600 && !!t.lastDone && x.meter === 47600 && /at 47,600 mi/.test(x.history[0].note); });
      check("vehicles: Done with a mileage reading resets the next-due mileage", doneOk && !/Due by mileage/.test(await a.textContent("#vehGrid")) && /last .* at 47,600 mi/.test(await a.textContent("#vehGrid")), (await vehs())[0].data.plan.tasks.find(y => y.id === oil.id));
      await a.screenshot({ path: path.join(SHOTS, "vehicles.png"), fullPage: true });
      await a.setViewportSize({ width: 390, height: 900 });
      await a.click(`#vehGrid [data-vact="done"][data-task="${oil.id}"]`); await until(() => a.isVisible(`[data-vdone="${v.id}|${oil.id}"]`));
      check("vehicles: 390px: the vehicle card and its Done form fit a phone", await a.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      await a.screenshot({ path: path.join(SHOTS, "vehicles_phone.png"), fullPage: true });
      await a.click(`[data-vdone="${v.id}|${oil.id}"] [data-vact="donecancel"]`);
      await a.setViewportSize({ width: 1100, height: 1300 });
      // the label follows the location you're working in
      { const d = await data(a), gs = d.sites.find(x => x.data.name === "Gas Stop");
        await putDoc(a, "sites", gs.id, {...gs.data, typeId: "home"});
        check("vehicles: at a home the tab says Personal vehicles", await until(async () => (await a.textContent("#vehTab")) === "Personal vehicles", 8000));
        await pickSite("Main building");
        check("vehicles: switching to a commercial location in the same account says Company vehicles", await until(async () => (await a.textContent("#vehTab")) === "Company vehicles") && (await a.textContent("#cntVeh")) === "0");
        await pickSite("Gas Stop");
        check("vehicles: and back to the home says Personal vehicles again", await until(async () => (await a.textContent("#vehTab")) === "Personal vehicles"));
        await putDoc(a, "sites", gs.id, gs.data);
        await until(async () => (await a.textContent("#vehTab")) === "Company vehicles", 8000); }
      // report: blocked Excel library, so the copy-and-paste version shows every sheet as text
      await a.route(/exceljs/, r => r.abort());
      await a.evaluate(() => document.querySelector("#fullReport").click());
      await until(() => a.isVisible("#csvFallback textarea"), 10000);
      const rep = await a.inputValue("#csvFallback textarea").catch(() => "");
      check("vehicles: the report has a Vehicles sheet with plate, VIN, mileage and paperwork dates", /\nVehicles\nVehicle\tYear \/ make \/ model/.test(rep) && /Shop van\t2019 Ford Transit 250\tWhite\tKS 123\t1FTYR2CM0KKA12345\t47,600 mi\tGina\t/.test(rep) && rep.includes(reg), rep.slice(rep.indexOf("Vehicles"), rep.indexOf("Vehicles") + 400));
      check("vehicles: the report's PM schedule gives vehicle tasks by mileage", /\nOther Schedules\nEquipment\tMake \/ model\tQty\tTask\tHow often\tDate completed\tInitials/.test(rep) && /Shop van\tFord Transit 250\t1\tChange engine oil and filter\tevery 5,000 mi or 6 mo\t\t/.test(rep), rep.slice(rep.indexOf("Other Schedules"), rep.indexOf("Other Schedules") + 300));
      await a.click("#csvFallback [data-x]"); await a.unroute(/exceljs/);
      // backup: vehicles go with the equipment; the restore question counts them
      const [dl] = await Promise.all([a.waitForEvent("download"), a.evaluate(() => document.querySelector("#backupBtn").click())]);
      const bpath = await dl.path(), bk = JSON.parse(fs.readFileSync(bpath, "utf8"));
      const bv = bk.collections.equipment.find(e => e.data.kind === "vehicle");
      check("vehicles: the backup has the vehicle with its plan, mileage and dates", bv && bv.data.vin === "1FTYR2CM0KKA12345" && bv.data.meter === 47600 && bv.data.plan.tasks.length === 3 && bv.data.regExpires === reg);
      await a.setInputFiles("#restoreIn", bpath);
      check("vehicles: restoring a backup counts its vehicles", await until(async () => /, 1 vehicle and/.test(await a.textContent("#restoreBox"))), await a.textContent("#restoreBox"));
      await a.click("#restoreNo");
      // API off: a golf cart gets the built-in plan by hours, with no AI call
      await setAiV("off"); await a.reload(); await until(async () => (await a.locator("#siteSel option").count()) > 1);
      await pickSite("Gas Stop"); await tab("vehicles");
      await until(() => a.isVisible("#vAddOpen")); await a.click("#vAddOpen");
      const calls1 = fake.calls.length;
      await a.fill(f("name"), "Golf cart 1"); await a.selectOption(f("unit"), "hours"); await a.fill(f("meter"), "120"); await a.click("#vAddBtn");
      check("vehicles: with AI off, a golf cart gets BuildKeep's built-in plan by hours", await until(async () => /Check batteries and terminals/.test(await a.textContent("#vehGrid")) && /every 50 hr or monthly/.test(await a.textContent("#vehGrid")), 8000), await a.textContent("#vehGrid"));
      await sleep(800);
      check("vehicles: ... and no AI call", fake.calls.length === calls1);
      // a manager can remove them
      for(const x of await vehs()){
        await a.evaluate(id => { const b = document.querySelector(`button[data-vehtoggle="${id}"]`); if(b && b.getAttribute("aria-expanded") !== "true") b.click(); }, x.id);
        await a.click(`article[data-id="${x.id}"] [data-vact="del"]`); await a.click(`article[data-id="${x.id}"] [data-vact="delyes"]`);
      }
      check("vehicles: Remove takes them off", await until(async () => (await vehs()).length === 0 && (await a.textContent("#cntVeh")) === "0"));
      a.off("request", onReq);
      await tab("sites");
    }
    // ---------- roles, assignment, portfolio ----------
    {
      check("with two locations the Portfolio tab appears and lists both", await until(async () => { await a.evaluate(() => document.querySelector("#tabPortfolio") && !document.querySelector("#tabPortfolio").hidden && document.querySelector("#tabPortfolio").click()); return /Gas Stop/.test(await a.textContent("#pfTable")) && /Main building/.test(await a.textContent("#pfTable")) && /All locations/.test(await a.textContent("#pfTable")); }, 8000), await a.textContent("#pfTable"));
      await a.evaluate(() => document.querySelector('.tab[data-tab="capital"]').click());
      check("the capital plan shows 1-3 and 3-10 year budgets", /Next 1 to 3 years/.test(await a.textContent("#tab-capital")) && /3 to 10 years/.test(await a.textContent("#tab-capital")));
      const refused = [];   // saves the server turned down for a technician or read-only user: a control they shouldn't have had
      const mk = async (role, name, pw) => {
        const j = await a.evaluate(async ([role, name]) => (await (await fetch("/api/team/invite", {method: "POST", credentials: "same-origin", headers: {"content-type": "application/json", "x-plantkeep": "1"}, body: JSON.stringify({email: name + "@test.example", role, name})})).json()), [role, name]);
        const c = await newCtx(); const pg = await c.newPage(); watch(pg, name);
        pg.on("response", r => { if(r.status() === 403 && /\/api\/docs\//.test(r.url())) refused.push(name + " " + r.request().method() + " " + r.url().replace(base, "")); });
        await pg.goto(j.link); await pg.fill("#pw1", pw); await pg.fill("#pw2", pw); await pg.click("#setupBtn"); await pg.waitForURL(base + "/");
        return {pg, c};
      };
      check("a location with no history shows — for On time, not 100%", await a.evaluate(() => { const tr = [...document.querySelectorAll("#pfTable tr")].find(r => /Gas Stop/.test(r.textContent)); return !!tr && tr.children[3].textContent.trim() === "—"; }));
      // every day is a workday at Main building, so Today always has a list whatever day the test runs
      { const d = await data(a), s = d.sites.find(x => x.data.name === "Main building"); await putDoc(a, "sites", s.id, {...s.data, workDays: [0, 1, 2, 3, 4, 5, 6]}); }
      const ro = await mk("readonly", "viewer", "viewer-password-1");
      check("a read-only user sees the view-only banner", await until(async () => /View-only/.test(await ro.pg.textContent("#roleBanner"))));
      await ro.pg.evaluate(() => document.querySelector('.tab[data-tab="equipment"]').click());
      check("a read-only user has no add form", await until(async () => !(await ro.pg.isVisible("#addForm"))));
      await ro.pg.evaluate(() => document.querySelector('.tab[data-tab="vehicles"]').click());
      check("a read-only user sees the vehicles tab but can't add one", await until(() => ro.pg.isVisible("#vehGrid")) && await ro.pg.isHidden("#vAddForm") && await ro.pg.isHidden("#vAddOpen") && /No vehicles at/.test(await ro.pg.textContent("#vehGrid")));
      await ro.pg.evaluate(() => document.querySelector('.tab[data-tab="sites"]').click());
      check("a read-only user can't add or edit locations", !(await ro.pg.isVisible("#siteForm")) && !(await ro.pg.isVisible("[data-sact=edit]")));
      check("a read-only user still sees the Portfolio", await ro.pg.evaluate(() => !document.querySelector("#tabPortfolio").hidden));
      // view-only: Steps, Details and History open; nothing that changes records shows
      await ro.pg.evaluate(() => document.querySelector('.tab[data-tab="schedule"]').click());
      check("a read-only user sees Steps but no Done", await until(() => ro.pg.locator('#taskList [data-act="steps"]').first().isVisible()) && (await ro.pg.locator('#taskList [data-act="done"]:visible').count()) === 0);
      await ro.pg.locator('#taskList [data-act="steps"]').first().click();
      check("a read-only user can open a task's steps", await until(() => ro.pg.locator("#taskList .task-detail").first().isVisible()));
      await ro.pg.evaluate(() => document.querySelector('.tab[data-tab="contractor"]').click());
      check("a read-only user can open a contractor item's Details", await until(() => ro.pg.locator('#ctList [data-act="details"]').first().isVisible()));
      await ro.pg.locator('#ctList [data-act="details"]').first().click();
      check("... and read it", await until(() => ro.pg.locator("#ctList .ct-detail").first().isVisible()));
      await ro.pg.evaluate(() => document.querySelector('.tab[data-tab="today"]').click());
      check("a read-only user gets the pace as one line, with no Catch up or pace settings", await until(() => ro.pg.isVisible("#paceRO")) && await ro.pg.isHidden("#paceBox") && await ro.pg.isHidden("#catchBtn"));
      await ro.pg.click("#wAcct");
      check("a read-only user can still sign out and change their password", await until(() => ro.pg.isVisible("#wOut")) && await ro.pg.isVisible("#wPwBtn"));
      await ro.c.close();
      const tc = await mk("technician", "tess", "tess-password-1");
      await tc.pg.evaluate(() => document.querySelector('.tab[data-tab="sites"]').click());
      check("a technician can't add or edit locations but can add equipment", !(await tc.pg.isVisible("#siteForm")) && await until(async () => { await tc.pg.evaluate(() => document.querySelector('.tab[data-tab="equipment"]').click()); return tc.pg.isVisible("#addOpen"); }) && (await openAdd(tc.pg), await tc.pg.isVisible("#addForm")));
      await tc.pg.evaluate(() => document.querySelector('.tab[data-tab="vehicles"]').click());
      check("a technician can add a vehicle", await until(() => tc.pg.isVisible("#vAddForm")));
      // technician: only the controls the server accepts from them, and everything they're allowed
      await tc.pg.evaluate(() => document.querySelector('.tab[data-tab="today"]').click());
      check("a technician sees the pace as one line, not settings they can't save", await until(async () => await tc.pg.isVisible("#paceRO") && /Pace set by your manager: .+ a day, finish by the end of/.test(await tc.pg.textContent("#paceRO"))) && await tc.pg.isHidden("#paceBox") && await tc.pg.isHidden("#catchBtn"), await tc.pg.textContent("#paceRO"));
      check("the role banner sits below the header and tabs", await tc.pg.evaluate(() => { const b = document.querySelector("#roleBanner"); return !b.hidden && b.getBoundingClientRect().top >= document.querySelector("header.top").getBoundingClientRect().bottom - 1; }));
      await tc.pg.screenshot({ path: path.join(SHOTS, "tech_today.png"), fullPage: true });
      {
        await until(() => tc.pg.locator('#todayList [data-td="done"]').first().isVisible());
        const done0 = Number(await tc.pg.textContent("#tdDone"));
        await tc.pg.locator('#todayList [data-td="done"]').first().click();
        check("a technician logs work with Done on Today", await until(async () => Number(await tc.pg.textContent("#tdDone")) === done0 + 1));
      }
      await tc.pg.evaluate(() => document.querySelector('.tab[data-tab="rooms"]').click());
      check("a technician doesn't get Add a room or area", await until(() => tc.pg.isVisible("#roomFind")) && await tc.pg.isHidden("#placeAdd"));
      {
        const sid = await tc.pg.evaluate(() => document.querySelector("#siteSel").value), s = (await data(a)).sites.find(x => x.id === sid);
        await putDoc(a, "sites", sid, {...s.data, places: [...(s.data.places || []), {id: "plLobby", name: "Lobby"}]});
        await until(() => tc.pg.locator("#roomBox [data-place]", {hasText: "Lobby"}).count());
        await tc.pg.locator("#roomBox [data-place]", {hasText: "Lobby"}).first().click();
        check("a technician can open an area but gets no Rename or Remove for it", await until(() => tc.pg.isVisible('#roomBox [data-rt="clear"]')) && /Lobby/.test(await tc.pg.textContent("#roomBox h3"))
          && (await tc.pg.locator('#roomBox [data-rt="rename"]:visible, #roomBox [data-rt="remove"]:visible').count()) === 0);
        await tc.pg.click('#roomBox [data-rt="clear"]');
      }
      await tc.pg.evaluate(() => document.querySelector('.tab[data-tab="equipment"]').click());
      { const trow = tc.pg.locator("#eqGrid .eq-item").first(); await trow.locator(".eq-row").click();
        check("a technician can edit equipment details but has no Remove", await trow.locator('[data-act="editeq"]').isVisible() && await trow.locator('[data-act="del"]').isHidden()); }
      await tc.pg.evaluate(() => document.querySelector('.tab[data-tab="sites"]').click());
      check("a technician doesn't see the plan-limit notice or the add-a-location text", await tc.pg.isHidden("#siteLimit") && await tc.pg.isHidden("#siteIntro"));
      // per-location access, set from the admin's Team list
      await a.reload(); await until(() => a.isVisible(".tab"));
      check("the admin sees each teammate's location access", await until(async () => { await a.evaluate(() => document.querySelector('.tab[data-tab="team"]').click()); return (await a.locator("[data-tsites]:visible").count()) >= 2 && /All locations/.test(await a.textContent("#teamBox")); }, 10000));
      await a.locator("[data-person]", {hasText: "tess"}).locator("[data-tsites]").click();
      await until(() => a.isVisible("[data-tsitesform]"));
      await a.evaluate(() => [...document.querySelectorAll("[data-tsitesform] label")].forEach(l => { if(!/Gas Stop/.test(l.textContent)) l.querySelector("input").checked = false; }));
      await a.locator("[data-tsitesform]").screenshot({ path: path.join(SHOTS, "location_access.png") });
      await a.click("[data-tsitesform] button[type=submit]");
      check("the admin limits a technician to one location", await until(async () => /1 of 2 locations/.test(await a.textContent("#teamBox"))));
      await a.screenshot({ path: path.join(SHOTS, "team_page.png"), fullPage: true });
      await tc.pg.reload(); await until(() => tc.pg.isVisible(".tab"));
      check("the limited technician only sees that location", await until(async () => { const o = await tc.pg.evaluate(() => [...document.querySelectorAll("#siteSel option")].map(x => x.textContent)); return o.length === 1 && o[0] === "Gas Stop"; })
        && await until(async () => /that the Administrator picked for you/.test(await tc.pg.textContent("#roleBanner"))));
      // assignment shows once there is more than one person
      await a.reload(); await until(async () => (await a.locator("#siteSel option").count()) > 0);
      await a.evaluate(() => { const s = document.querySelector("#siteSel"); s.value = [...s.options].find(o => /Main building/.test(o.textContent)).value; s.dispatchEvent(new Event("change")); });
      await a.evaluate(() => document.querySelector('.tab[data-tab="schedule"]').click());
      await until(async () => (await a.locator("#taskList .task").count()) > 0, 10000);
      await a.evaluate(() => document.querySelector("#taskList .task [data-act=steps]").click());
      check("assignment shows up once there are two or more people", await until(async () => (await a.locator("select[data-assign]").count()) > 0, 6000));
      const who = await a.evaluate(() => { const sel = document.querySelector("select[data-assign]"); const o = [...sel.options].find(x => x.value); sel.value = o.value; sel.dispatchEvent(new Event("change", {bubbles: true})); return {key: sel.dataset.assign, id: o.value}; });
      const saved = await until(() => a.evaluate(async ([who]) => { const d = (await (await fetch("/api/data", {credentials: "same-origin"})).json()).collections; const [eqId, tid] = who.key.split("/"); const e = d.equipment.find(x => x.id === eqId); return !!(e && e.data.plan.tasks.find(t => t.id === tid && t.assignee === who.id)); }, [who]), 6000);
      check("the assignment is saved on the task", saved);
      check("the only-my-tasks switch shows with two or more people", await a.evaluate(() => [...document.querySelectorAll("label.mine")].some(l => l.style.display === "flex")));
      // divide the work by kind of equipment
      await a.evaluate(() => document.querySelector('.tab[data-tab="team"]').click());
      await until(() => a.isVisible("#tRule"));
      await a.selectOption('#tRule [name=userId]', {label: "tess"});
      await a.click('#tRule button[type=submit]');
      check("the Administrator divides the work by kind of equipment", await until(async () => /→\s*tess/.test(await a.textContent("#teamBox")), 6000));
      const ruleSaved = await until(() => a.evaluate(async () => { const d = (await (await fetch("/api/data", {credentials: "same-origin"})).json()).collections; const r = d.team && d.team.find(x => x.id === "rules"); return !!(r && r.data.rules.length === 1); }), 6000);
      check("the rule is saved", ruleSaved);
      // the closer rule wins: an equipment name before a kind of equipment, one location before every location
      {
        const ice = (await data(a)).equipment.find(x => x.data.name.toLowerCase() === "ice machine");
        const addRule = async (kind, value, who, at) => {
          await a.evaluate(() => document.querySelector('.tab[data-tab="team"]').click()); await until(() => a.isVisible("#tRule"));
          await a.selectOption("#tRule [name=kind]", kind); await a.selectOption("#tRule [name=value]", value);
          await a.selectOption("#tRule [name=userId]", {label: who}); await a.selectOption("#tRule [name=siteId]", at ? {label: at} : "");
          await a.click("#tRule button[type=submit]"); await sleep(400);
        };
        const auto = async () => {
          await a.evaluate(() => document.querySelector('.tab[data-tab="schedule"]').click());
          const row = a.locator("#taskList .task", {hasText: "Ice machine"}).first();
          if(!(await row.locator("select[data-assign]").count())) await row.locator('[data-act="steps"]').click();
          return row.locator("select[data-assign] option").first().textContent();
        };
        await addRule("system", ice.data.systemId, "tess");
        await addRule("name", "ice machine", "Gina");
        check("an equipment-name rule beats a kind-of-equipment rule", await until(async () => /Automatic: Gina/.test(await auto())), await auto().catch(e => String(e)));
        await addRule("system", ice.data.systemId, "tess", "Main building");
        check("a one-location rule beats an every-location rule", await until(async () => /Automatic: tess/.test(await auto())), await auto().catch(e => String(e)));
      }
      // typing on the Team tab survives someone else saving
      {
        await a.evaluate(() => document.querySelector('.tab[data-tab="team"]').click()); await until(() => a.isVisible("#tInvite"));
        await a.fill("#tInvite [name=name]", "Half typed"); await a.click("#tInvite [name=email]"); await a.keyboard.type("pat@");
        { const d = await data(a), s = d.sites.find(x => x.data.name === "Main building"); await putDoc(a, "sites", s.id, {...s.data, notes: "Changed on another phone"}); }
        await until(async () => /Changed on another phone/.test(await a.textContent("#siteGrid")));
        check("typing on the Team tab isn't wiped when someone else saves", (await a.inputValue("#tInvite [name=name]")) === "Half typed" && (await a.inputValue("#tInvite [name=email]")) === "pat@");
        await a.fill("#tInvite [name=name]", ""); await a.fill("#tInvite [name=email]", "");
        // a person's half-changed location list stays too, even with nothing focused
        await a.locator("[data-person]", {hasText: "tess"}).locator("[data-tsites]").click(); await until(() => a.isVisible("[data-tsitesform]"));
        await a.evaluate(() => { document.querySelectorAll("[data-tsitesform] input[name=s]").forEach(i => { i.checked = true; }); document.activeElement.blur(); });
        { const d = await data(a), s = d.sites.find(x => x.data.name === "Main building"); await putDoc(a, "sites", s.id, {...s.data, notes: "Changed on a third phone"}); }
        await until(async () => /Changed on a third phone/.test(await a.textContent("#siteGrid")));
        check("ticking a teammate's locations isn't undone when someone else saves", await a.evaluate(() => { const b = [...document.querySelectorAll("[data-tsitesform] input[name=s]")]; return b.length === 2 && b.every(x => x.checked); }));
        await a.click("[data-tsitesform] [data-tsites]");
      }
      const isoLocal = d => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
      const daysAgo = n => { const t = new Date(); t.setHours(12, 0, 0, 0); t.setDate(t.getDate() - n); return isoLocal(t); };
      // only my tasks: my own work fills Today, and the counts are mine
      {
        const d = await data(a), me = await a.evaluate(async () => (await (await fetch("/api/me", {credentials: "same-origin"})).json()));
        const gina = me.user.id, tess = me.people.find(p => p.name === "tess").id, main = d.sites.find(x => x.data.name === "Main building").id;
        const eqs = d.equipment.filter(x => x.data.siteId === main && x.data.plan && (x.data.plan.tasks || []).length);
        const ice = eqs.find(x => x.data.name.toLowerCase() === "ice machine"), mine = ice.data.plan.tasks.find(t => !(t.months || []).length);
        for(const e of eqs){
          const doc = JSON.parse(JSON.stringify(e.data));
          for(const t of doc.plan.tasks){ delete t.prevDone; if(e.id === ice.id && t.id === mine.id){ t.assignee = gina; t.lastDone = daysAgo(t.intervalDays); } else { t.assignee = tess; t.lastDone = daysAgo(t.intervalDays + 60); } }
          await putDoc(a, "equipment", e.id, doc);
        }
        await a.evaluate(() => document.querySelector('.tab[data-tab="today"]').click());
        await until(async () => /Overdue/i.test(await a.textContent("#todayList")));
        await a.check("#tab-today label.mine input");
        check("only my tasks: Today lists my own task even when teammates' work is due first", await until(async () => (await a.textContent("#todayList")).includes(mine.title)), await a.textContent("#todayList"));
        check("... and none of a teammate's", await a.evaluate(() => [...document.querySelectorAll("#todayList .job")].every(j => /Ice machine/i.test(j.textContent) || /^l\|/.test(j.dataset.key || ""))));
        check("the Today count and the Schedule numbers count only my tasks", Number(await a.textContent("#cntToday")) >= 1 && (await a.textContent("#subAll")) === "1" && (await a.textContent("#cntTasks")) === "1", {today: await a.textContent("#cntToday"), all: await a.textContent("#subAll")});
        await a.screenshot({ path: path.join(SHOTS, "desk_today_mine.png"), fullPage: true });
        { const doc = (await data(a)).equipment.find(x => x.id === ice.id).data; doc.plan.tasks.find(t => t.id === mine.id).assignee = tess; await putDoc(a, "equipment", ice.id, doc); }
        check("with nothing of mine, Today says so plainly", await until(async () => /Nothing assigned to you/.test(await a.textContent("#todayList"))));
        await a.evaluate(() => document.querySelector('.tab[data-tab="schedule"]').click());
        check("... and so does the Schedule", await until(async () => /given to you or left unassigned/.test(await a.textContent("#taskList"))) && (await a.textContent("#subAll")) === "0");
        await a.uncheck("#tab-schedule label.mine input");
      }
      // Undo on Today after Done on the Schedule puts back the real last-done date
      {
        const wh = (await data(a)).equipment.find(x => x.data.name.toLowerCase() === "water heater" && x.data.plan && (x.data.plan.tasks || []).length);
        const doc = JSON.parse(JSON.stringify(wh.data)), t = doc.plan.tasks.find(x => !(x.months || []).length) || doc.plan.tasks[0], D = daysAgo(40), T = daysAgo(0);
        t.lastDone = D; delete t.prevDone; delete t.assignee;
        await putDoc(a, "equipment", wh.id, doc);
        await a.evaluate(() => document.querySelector('.tab[data-tab="schedule"]').click());
        const row = a.locator(`#taskList .task[data-eq="${wh.id}"][data-t="${t.id}"]`);
        await until(async () => (await row.count()) && /last/.test(await row.textContent()));
        check("the Schedule's button says Done, like Today", (await row.locator('[data-act="done"]').textContent()).trim() === "Done");
        await row.locator('[data-act="done"]').click();
        await row.locator("form[data-done] button[type=submit]").click();
        const taskNow = async () => (await data(a)).equipment.find(e => e.id === wh.id).data.plan.tasks.find(y => y.id === t.id);
        check("Done on the Schedule keeps the date it was done before", await until(async () => { const x = await taskNow(); return x.lastDone === T && x.prevDone === D; }), await taskNow());
        await a.evaluate(() => document.querySelector('.tab[data-tab="today"]').click());
        await a.locator(`#doneList .job[data-key="t|${wh.id}|${t.id}"] [data-td="undo"]`).click();
        check("Undo on Today puts back the real last-done date", await until(async () => (await taskNow()).lastDone === D), await taskNow());
        // the same with the Last done date under Steps
        const D2 = daysAgo(25), doc2 = JSON.parse(JSON.stringify((await data(a)).equipment.find(e => e.id === wh.id).data)), t2 = doc2.plan.tasks.find(y => y.id === t.id);
        t2.lastDone = D2; delete t2.prevDone; await putDoc(a, "equipment", wh.id, doc2);
        await a.evaluate(() => document.querySelector('.tab[data-tab="schedule"]').click());
        await until(async () => (await row.count()) > 0);
        if(!(await row.locator("input[data-lastdone]").count())) await row.locator('[data-act="steps"]').click();
        await until(async () => (await row.locator("input[data-lastdone]").inputValue()) === D2);
        await row.locator("input[data-lastdone]").fill(T);
        check("setting Last done under Steps keeps the date it was done before", await until(async () => { const x = await taskNow(); return x.lastDone === T && x.prevDone === D2; }), await taskNow());
        await a.evaluate(() => document.querySelector('.tab[data-tab="today"]').click());
        await a.locator(`#doneList .job[data-key="t|${wh.id}|${t.id}"] [data-td="undo"]`).click();
        check("... and Undo on Today puts it back", await until(async () => (await taskNow()).lastDone === D2), await taskNow());
      }
      check("nothing a technician or read-only user tapped was refused by the server", refused.length === 0, refused);
      await tc.c.close();
    }

    // ---------- removing a location takes its logs and contractor records with it ----------
    {
      const d = await data(a), gs = d.sites.find(x => x.data.name === "Gas Stop");
      for(const e of d.equipment.filter(x => x.data.siteId === gs.id)) await a.evaluate(async id => (await fetch(`/api/docs/equipment/${encodeURIComponent(id)}`, {method: "DELETE", credentials: "same-origin", headers: {"x-plantkeep": "1"}})).status, e.id);
      await putDoc(a, "logs", gs.id, {general: true, builtAt: new Date().toISOString().slice(0, 10), items: [{id: "lgfuel", title: "Fuel tank check", intervalDays: 7, minutes: 10, entries: []}]});
      await putDoc(a, "contractor", gs.id, {items: [], vendors: [{id: "v1", name: "Tank Co"}], notWorth: []});
      await a.evaluate(() => document.querySelector('.tab[data-tab="sites"]').click());
      const card = a.locator(".site", {hasText: "Gas Stop"});
      await until(async () => (await card.locator(".site-stats b").first().textContent()) === "0" && (await data(a)).logs.some(x => x.id === gs.id));
      await card.locator('[data-sact="del"]').click(); await card.locator('[data-sact="delyes"]').click();
      const gone = await until(async () => { const x = await data(a); return !x.sites.some(s => s.id === gs.id) && !x.logs.some(l => l.id === gs.id) && !x.contractor.some(c => c.id === gs.id); });
      check("removing a location also removes its logs and contractor records", gone, await data(a).then(x => ({sites: x.sites.map(s => s.id), logs: x.logs.map(l => l.id), ct: x.contractor.map(c => c.id), gs: gs.id})));
    }

    // ---------- paused account ----------
    await o.reload(); await until(async () => /Test Inn/.test(await o.textContent("#hotels")));
    await o.click('.hotel [data-act="edit"]'); await o.fill('.hotel [data-ename]', "Test Inn & Suites"); await o.fill('.hotel [data-enotes]', "Trial customer");
    await o.click('.hotel [data-act="editsave"]');
    check("the owner can rename a customer and add notes", await until(async () => /Test Inn & Suites/.test(await o.textContent("#hotels")) && /Trial customer/.test(await o.textContent("#hotels"))));
    await o.click('.hotel [data-act="status"]');
    await until(async () => /Paused/.test(await o.textContent("#hotels")));
    await a.reload(); await sleep(800);
    check("a paused hotel sees a clear message", /paused/i.test(await a.textContent("#dbErr")) && await a.isVisible("#dbErr"));
    await o.click('.hotel [data-act="status"]');

    // ---------- phone widths ----------
    for(const w of [360, 390]){
      const pc = await newCtx({ width: w, height: 800 }, { isMobile: true, hasTouch: true }); const p = await pc.newPage(); watch(p, "phone" + w);
      await p.goto(base + "/login");
      const ow = () => p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      check(`${w}px: sign-in page fits`, (await ow()) <= 0);
      await p.fill("#email", "gm@testinn.test"); await p.fill("#password", "gina-password-1"); await p.click("#loginBtn");
      await p.waitForURL(base + "/"); await until(() => p.isVisible(".tab"));
      await p.click("#wAcct"); await sleep(300);
      check(`${w}px: account panel fits`, (await ow()) <= 0, await ow());
      await p.screenshot({ path: path.join(SHOTS, `phone${w}_account.png`), fullPage: false });
      await pc.close();
      const oc2 = await newCtx({ width: w, height: 800 }, { isMobile: true, hasTouch: true }); const q = await oc2.newPage(); watch(q, "ownerphone" + w);
      await q.goto(base + "/login"); await q.fill("#email", "owner@example.com"); await q.fill("#password", "owner-password-123"); await q.click("#loginBtn");
      await q.waitForURL(base + "/admin"); await until(async () => /Test Inn/.test(await q.textContent("#hotels")));
      check(`${w}px: Master Console fits`, (await q.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0);
      if(w === 390) await q.screenshot({ path: path.join(SHOTS, "phone_console.png"), fullPage: true });
      await oc2.close();
    }

    // ---------- one person in two accounts: the switcher ----------
    {
      const made = await o.evaluate(async () => (await fetch("/api/admin/companies", {method: "POST", credentials: "same-origin", headers: {"content-type": "application/json", "x-plantkeep": "1"},
        body: JSON.stringify({name: "Second Street Motel", adminEmail: "gm@testinn.test"})})).json());
      check("the Master Console adds an existing person to a second customer with a sign-in link", made.existing === true && /\/login$/.test(made.link), made);
      const pc = await newCtx({ width: 390, height: 844 }, { isMobile: true, hasTouch: true }); const p = await pc.newPage(); watch(p, "switch-phone");
      await p.goto(base + "/login"); await p.fill("#email", "gm@testinn.test"); await p.fill("#password", "gina-password-1"); await p.click("#loginBtn");
      await p.waitForURL(base + "/"); await until(() => p.isVisible(".tab"));
      const me = () => p.evaluate(async () => (await (await fetch("/api/me", {credentials: "same-origin"})).json()));
      const first = (await me()).current;
      check("390px: a person in two accounts sees the account switcher next to Account", await until(() => p.isVisible("#acctSel")) && await p.isVisible("#wAcct")
        && (await p.inputValue("#acctSel")) === first && (await p.locator("#acctSel option").count()) === 2);
      const box = await p.evaluate(() => { const r = s => document.querySelector(s).getBoundingClientRect(); const a = r("#acctSel"), b = r("#wAcct"), s = r("#siteSel");
        return { a: [a.left, a.right, a.top, a.bottom], b: [b.left, b.right, b.top, b.bottom], s: [s.left, s.right, s.top], over: document.documentElement.scrollWidth - innerWidth }; });
      check("390px: the location picker, the switcher and Account share one row inside the screen", box.over <= 0 && box.s[0] >= 0 && box.b[1] <= 390 && Math.abs(box.a[2] - box.b[2]) < 12
        && Math.abs(box.s[2] - box.a[2]) < 12 && box.s[1] <= box.a[0] && box.a[1] <= box.b[0], box);
      await p.screenshot({ path: path.join(SHOTS, "phone390_switcher.png"), fullPage: false });
      await Promise.all([p.waitForEvent("load"), p.selectOption("#acctSel", made.id)]);
      await until(() => p.isVisible(".tab"));
      check("picking the other account in the header switches to it", await until(async () => (await me()).current === made.id && (await p.inputValue("#acctSel")) === made.id)
        && await until(() => p.isVisible("#tab-sites")) && await until(async () => (await p.textContent("#cntSites")) === "0"));
      await p.click("#wAcct");
      check("390px: Account lists your accounts with the current one marked and a Switch button for the other", await until(() => p.isVisible("#wAccounts"))
        && /Second Street Motel/.test(await p.textContent("#wAccounts")) && /Current/.test(await p.textContent("#wAccounts")) && (await p.locator("#wAccounts [data-switch]").count()) === 1
        && (await p.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0);
      await p.screenshot({ path: path.join(SHOTS, "phone390_accounts.png"), fullPage: false });
      await Promise.all([p.waitForEvent("load"), p.click("#wAccounts [data-switch]")]);
      await until(() => p.isVisible(".tab"));
      check("Switch on the Account page goes back to the first account and its records", await until(async () => (await me()).current === first && (await p.inputValue("#acctSel")) === first)
        && await until(async () => Number(await p.textContent("#cntSites")) > 0));
      // the desktop, still signed in to the first account, has no switcher clutter for someone in one account
      const tc2 = await newCtx(); const t2 = await tc2.newPage(); watch(t2, "single");
      await t2.goto(base + "/login"); await t2.fill("#email", "tech@testinn.test"); await t2.fill("#password", "tim-password-1"); await t2.click("#loginBtn");
      await t2.waitForURL(base + "/"); await until(() => t2.isVisible(".tab"));
      check("someone in one account sees no switcher", await t2.isHidden("#acctSel"));
      await tc2.close(); await pc.close();
    }

    // ---------- live demo: Add a person works, the email box is only for show ----------
    {
      const dc = await newCtx(); const d = await dc.newPage(); watch(d, "demo");
      await d.goto(base + "/demo"); await d.waitForURL(base + "/", { timeout: 15000 }); await until(() => d.isVisible(".tab"), 10000);
      await until(() => d.evaluate(() => !document.querySelector("#tabTeam").hidden));
      await d.evaluate(() => document.querySelector('.tab[data-tab="team"]').click());
      await until(() => d.isVisible("#tInvite"));
      check("demo: the email box is optional and says it isn't needed", /not needed in the demo/.test(await d.textContent("#tInvite")) && !(await d.getAttribute('#tInvite [name=email]', "required")));
      await d.fill("#tInvite [name=name]", "Tess Tech"); await d.fill("#tInvite [name=email]", "not an email"); await d.click("#tInvite button[type=submit]");
      check("demo: Add a person adds them, with no setup link", await until(async () => /Added Tess Tech/.test(await d.textContent("#teamBox")) && /Tess Tech/.test(await d.textContent("#tPeople"))) && (await d.locator("#teamBox [data-tlink]").count()) === 0 && !(await d.isVisible("#tCopy")), await d.textContent("#teamBox"));
      await d.fill("#tInvite [name=name]", "Max Manager"); await d.selectOption("#tInvite [name=role]", "manager"); await d.click("#tInvite button[type=submit]");
      check("demo: ... with the email box left empty too", await until(async () => /Max Manager/.test(await d.textContent("#tPeople"))));
      check("demo: the new people can be given work", await until(async () => /Tess Tech/.test(await d.textContent("#tRule select[name=userId]").catch(() => ""))));
      await d.screenshot({ path: path.join(SHOTS, "demo_team.png"), fullPage: true });
      await dc.close();
    }

    // ---------- install as an app ----------
    const man = await (await fetch(base + "/manifest.webmanifest")).json();
    check("install manifest is served", man.name === "BuildKeep" && man.icons.length === 3 && man.display === "standalone");
    check("the service worker registers", await until(() => a.evaluate(async () => !!(await navigator.serviceWorker.getRegistration()))));
    await a.screenshot({ path: path.join(SHOTS, "desk_app.png"), fullPage: false });
  }catch(e){ console.error("CRASH", e); results.push(false); }
  finally{
    console.log("\nerrors:", JSON.stringify(errs, null, 1));
    await b.close(); await h.stop();
  }
  console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
  process.exit(results.every(Boolean) && !errs.length ? 0 : 1);
})();
