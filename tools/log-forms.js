"use strict";
// Prints the log forms (tools/log-forms.html) into one PDF per building type, in forms/, plus forms/manifest.json
// that the app reads to describe each pack. Run after changing the forms: node tools/log-forms.js  (needs Playwright)
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require(process.env.PLAYWRIGHT || "playwright");

const SRC = path.join(__dirname, "log-forms.html"), OUT = path.join(__dirname, "..", "forms");
// the page uses Google Fonts; with no internet here, local copies are served in their place (FONT_DIR)
const FONT_DIR = process.env.FONT_DIR || "/tmp/claude-0/pk-fonts/gf/ofl";
const FACES = [["Barlow Condensed", "barlowcondensed/BarlowCondensed-SemiBold.ttf", 600], ["Barlow Condensed", "barlowcondensed/BarlowCondensed-Bold.ttf", 700],
  ["Barlow Condensed", "barlowcondensed/BarlowCondensed-ExtraBold.ttf", 800], ["IBM Plex Mono", "ibmplexmono/IBMPlexMono-Medium.ttf", 500],
  ["IBM Plex Mono", "ibmplexmono/IBMPlexMono-SemiBold.ttf", 600], ["IBM Plex Sans", "ibmplexsans/IBMPlexSans[wdth,wght].ttf", "400 600"]];

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const html = `<!doctype html><html><head><meta charset="utf-8"></head><body>${fs.readFileSync(SRC, "utf8")}</body></html>`;
  const b = await chromium.launch();
  const ctx = await b.newContext();
  if(fs.existsSync(FONT_DIR)){
    await ctx.route(/fonts\.googleapis\.com/, r => r.fulfill({ contentType: "text/css",
      body: FACES.map(([f, file, w], i) => `@font-face{font-family:"${f}";font-weight:${w};src:url(https://fonts.gstatic.com/local/${i}.ttf)}`).join("") }));
    await ctx.route(/fonts\.gstatic\.com\/local\/(\d+)\.ttf/, r => r.fulfill({ contentType: "font/ttf",
      body: fs.readFileSync(path.join(FONT_DIR, FACES[Number(r.request().url().match(/local\/(\d+)/)[1])][1])) }));
  }else console.warn("Fonts not found in " + FONT_DIR + "; the PDFs will use fallback fonts.");
  await ctx.route("http://forms.local/", r => r.fulfill({ contentType: "text/html", body: html }));
  const p = await ctx.newPage();
  await p.goto("http://forms.local/");
  const types = await p.evaluate(() => TYPES.map(([id, name]) => ({ id, name, forms: FORMS.filter(f => f.types.includes(id)).map(f => f.title) })));
  const manifest = { version: 1, types: {} };
  for(const t of types){
    await p.evaluate(id => { document.querySelector(`[data-t="${id}"]`).click(); }, t.id);
    await p.evaluate(() => document.fonts.ready);
    await p.pdf({ path: path.join(OUT, t.id + ".pdf"), format: "Letter", landscape: true, printBackground: true, margin: { top: "0.35in", bottom: "0.35in", left: "0.35in", right: "0.35in" } });
    manifest.types[t.id] = { name: t.name, count: t.forms.length, forms: t.forms };
    console.log(t.id, t.forms.length, "forms");
  }
  fs.writeFileSync(path.join(OUT, "manifest.json"), JSON.stringify(manifest, null, 1) + "\n");
  await b.close();
})();
