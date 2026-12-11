"use strict";
// The live demo: anyone can open a private, throwaway copy of a sample office building from the home page, without
// signing up. Each demo is its own customer account (its id starts with "demo-") with one person in it who has no
// password, so nobody can sign in to it again; it's deleted a day later (or as soon as the visitor leaves it).
// The sample comes from demo/sample-office.json (made by tools/demo-seed.js).
const fs = require("node:fs");
const path = require("node:path");

const PREFIX = "demo-";
const HOURS = 24;                  // how long a demo lasts
const MAX_LIVE = 300;              // at most this many demos open at once (each is about 60 KB)
const STORAGE_LIMIT = 5 * 1024 * 1024;   // a demo can grow to 5 MB of records
const MAX_DOCS = 1000;
const SEED_FILE = path.join(__dirname, "..", "demo", "sample-office.json");

const isDemo = companyId => typeof companyId === "string" && companyId.startsWith(PREFIX);

let seed = null;
function loadSeed(){
  if(!seed) seed = JSON.parse(fs.readFileSync(SEED_FILE, "utf8"));
  return seed;
}

// today's date where most visitors are (US Central), as YYYY-MM-DD, so an evening visit doesn't land on tomorrow
const todayCentral = (now = new Date()) => now.toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
const DAY = 86400000;
const dayNum = s => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10))) / DAY;

// Moves every date in the records forward by the days since the sample was made: plain days (2026-10-13) and
// timestamps (2026-10-13T14:00:00.000Z) alike, so last-done dates, log entries and due dates keep their spacing.
function shiftDates(value, days){
  if(!days) return value;
  if(typeof value === "string"){
    if(/^\d{4}-\d{2}-\d{2}$/.test(value)){ const t = new Date(Date.parse(value + "T00:00:00Z") + days * DAY); return isNaN(t) ? value : t.toISOString().slice(0, 10); }
    if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)){ const t = Date.parse(value); return isNaN(t) ? value : new Date(t + days * DAY).toISOString(); }
    return value;
  }
  if(Array.isArray(value)) return value.map(v => shiftDates(v, days));
  if(value && typeof value === "object"){ const o = {}; for(const k of Object.keys(value)) o[k] = shiftDates(value[k], days); return o; }
  return value;
}

// the sample's records, dated as if it were made today: [{coll, id, data}]
function sampleDocs(now = new Date()){
  const s = loadSeed(), days = Math.round(dayNum(todayCentral(now)) - dayNum(s.madeOn));
  const out = [];
  for(const [coll, rows] of Object.entries(s.collections)) for(const r of rows) out.push({ coll, id: r.id, data: shiftDates(r.data, days) });
  return out;
}

module.exports = { PREFIX, HOURS, MAX_LIVE, STORAGE_LIMIT, MAX_DOCS, isDemo, sampleDocs, shiftDates, todayCentral };
