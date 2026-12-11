"use strict";
// Pulls one hotel's records out of a BuildKeep database file (a "Download the whole database" file, or one of the
// daily copies in DATA_DIR/backups) as a BuildKeep backup file. The hotel loads it in the app with Restore from backup.
// This puts back one hotel without rolling every other hotel back.
//   node tools/export-hotel.js <database file> "<hotel name or id>" [output file]
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const [file, which, outArg] = process.argv.slice(2);
if(!file || !which){
  console.error('Usage: node tools/export-hotel.js <database file> "<hotel name or id>" [output file]');
  process.exit(2);
}
const db = new DatabaseSync(file, { readOnly: true });
const all = db.prepare("SELECT id, name, created_at FROM companies ORDER BY name").all();
const key = which.trim().toLowerCase();
let hits = all.filter(c => c.id === which.trim() || c.name.trim().toLowerCase() === key);
if(!hits.length) hits = all.filter(c => c.name.toLowerCase().includes(key));
if(hits.length !== 1){
  console.error(hits.length ? "More than one hotel matches. Use its id:" : "No hotel matches. Hotels in this file:");
  for(const c of hits.length ? hits : all) console.error(`  ${c.id}  ${c.name}`);
  process.exit(1);
}
const c = hits[0];
const COLLS = ["sites", "equipment", "assets", "contractor", "logs", "templates"];
const collections = Object.fromEntries(COLLS.map(k => [k, []]));
for(const r of db.prepare("SELECT coll, id, data FROM docs WHERE company_id = ? ORDER BY coll, id").all(c.id))
  if(collections[r.coll]) collections[r.coll].push({ id: r.id, data: JSON.parse(r.data) });
db.close();
const slug = c.name.replace(/[^a-z0-9]+/gi, "-").toLowerCase().replace(/^-|-$/g, "") || "hotel";
const out = outArg || `buildkeep-${slug}-from-${path.basename(file).replace(/\.db$/i, "")}.json`;
fs.writeFileSync(out, JSON.stringify({ app: "BuildKeep", version: 1, exportedAt: new Date().toISOString(), settings: {}, collections }));
console.log(`${c.name}: ${COLLS.map(k => `${collections[k].length} ${k}`).join(", ")} -> ${out}`);
