"use strict";
// Moves a BuildKeep backup file (or one hotel pulled out with export-hotel) to the version 2 data model.
// It never changes your original file. It writes a new file and checks that nothing was lost.
//   node tools/migrate-v2.js <backup.json>            dry run: prints what would change, writes nothing
//   node tools/migrate-v2.js <backup.json> --write    writes <backup>-v2.json after the counts match
const fs = require("node:fs");
const path = require("node:path");
const { PK_migrate, PK_counts } = require("../lib/migrate-v2.js");
const tax = { systems: require("../taxonomy/systems.json").systems };
const [file, flag] = process.argv.slice(2);
if(!file){ console.error("Usage: node tools/migrate-v2.js <backup.json> [--write]"); process.exit(2); }
const doc = JSON.parse(fs.readFileSync(file, "utf8"));
if(!doc.collections) { console.error("That doesn't look like a BuildKeep backup."); process.exit(1); }
const flat = c => (doc.collections[c] || []).map(x => ({ id: x.id, ...x.data }));
const col = { sites: flat("sites"), equipment: flat("equipment"), assets: flat("assets"), contractor: (doc.collections.contractor || []).map(x => x.data), logs: (doc.collections.logs || []).map(x => x.data) };
const before = PK_counts(col);
const res = PK_migrate(col, tax);
const next = JSON.parse(JSON.stringify(doc));
for(const [coll, list] of [["sites", res.sites], ["equipment", res.equipment]]){
  for(const ch of list){ const row = next.collections[coll].find(x => x.id === ch.id); Object.assign(row.data, ch.patch); }
}
const after = PK_counts({ sites: next.collections.sites.map(x => ({ id: x.id, ...x.data })), equipment: next.collections.equipment.map(x => ({ id: x.id, ...x.data })),
  assets: (next.collections.assets || []).map(x => x.data), contractor: (next.collections.contractor || []).map(x => x.data), logs: (next.collections.logs || []).map(x => x.data) });
let ok = true;
console.log("record".padEnd(20), "before".padStart(7), "after".padStart(7));
for(const k of Object.keys(before)){ const same = before[k] === after[k]; if(!same) ok = false; console.log(k.padEnd(20), String(before[k]).padStart(7), String(after[k]).padStart(7), same ? "" : "  <-- DIFFERENT"); }
// every original field must still be there with the same value
for(const coll of ["sites", "equipment"]) for(const row of next.collections[coll]){
  const old = doc.collections[coll].find(x => x.id === row.id).data;
  for(const k of Object.keys(old)) if(JSON.stringify(old[k]) !== JSON.stringify(row.data[k])){ ok = false; console.log("CHANGED FIELD", coll, row.id, k); }
}
console.log(`\n${res.sites.length} location(s) and ${res.equipment.length} equipment item(s) would get new fields.`);
const other = res.equipment.filter(e => e.patch.systemId === "other").map(e => col.equipment.find(x => x.id === e.id).name);
if(other.length) console.log("Filed under Other (check these):", [...new Set(other)].join("; "));
if(!ok){ console.error("\nSTOPPED: the counts or an original field changed. Nothing was written."); process.exit(1); }
console.log("\nChecks passed: every count and every original field is unchanged.");
if(flag === "--write"){ const out = file.replace(/\.json$/i, "") + "-v2.json"; fs.writeFileSync(out, JSON.stringify(next)); console.log("Wrote", out); }
else console.log("Dry run only. Add --write to save the migrated file.");
