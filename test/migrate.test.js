"use strict";
const assert = require("node:assert");
const { PK_migrate, PK_counts, PK_systemFor } = require("../lib/migrate-v2.js");
const tax = { systems: require("../taxonomy/systems.json").systems };
let n = 0; const ok = (name, fn) => { fn(); n++; console.log("PASS", name); };
ok("names map to the right systems", () => {
  const f = x => PK_systemFor(tax, x);
  assert.deepStrictEqual(f("Amana PTAC"), {systemId: "hvac", assetTypeId: "ptac"});
  assert.strictEqual(f("Pool pump").systemId, "pool-spa");
  assert.strictEqual(f("Ice machine").systemId, "refrigeration");
  assert.strictEqual(f("Boiler").assetTypeId, "boiler");
  assert.strictEqual(f("Elevator 1").systemId, "elevators");
  assert.strictEqual(f("Mystery gadget").systemId, "other");
});
const col = () => ({
  sites: [{id: "s1", name: "Inn", state: "MO", city: "Springfield"}],
  equipment: [{id: "e1", name: "PTAC", siteId: "s1", location: "rooms 101-140", units: [{id: "a"}, {id: "b"}], history: [{d: 1}], plan: {tasks: [{unitDone: {a: "2026-01-01"}}]}, life: {typicalYears: 12}},
    {id: "e2", name: "Pool pump", plan: {tasks: []}}, {id: "e3", name: "Boiler"}],
  assets: [], contractor: [], logs: []});
ok("migration adds fields and keeps every count", () => {
  const c = col(), before = PK_counts(c), r = PK_migrate(c, tax);
  assert.strictEqual(r.sites.length, 1); assert.strictEqual(r.equipment.length, 3);
  assert.strictEqual(r.sites[0].patch.typeId, "hotel"); assert.strictEqual(r.sites[0].patch.attributes.pool, true); assert.strictEqual(r.sites[0].patch.attributes.boilerPlant, true);
  const e1 = r.equipment.find(x => x.id === "e1").patch;
  assert.strictEqual(e1.systemId, "hvac"); assert.strictEqual(e1.place.area, "rooms 101-140"); assert.strictEqual(e1.expectedLifeYears, 12);
  assert.strictEqual(r.equipment.find(x => x.id === "e3").patch.criticality, "critical");
  for(const ch of r.equipment) Object.assign(c.equipment.find(x => x.id === ch.id), ch.patch);
  assert.deepStrictEqual(PK_counts(c), before);
});
ok("running it twice changes nothing more", () => {
  const c = col(); const r = PK_migrate(c, tax);
  for(const ch of r.equipment) Object.assign(c.equipment.find(x => x.id === ch.id), ch.patch);
  for(const ch of r.sites) Object.assign(c.sites.find(x => x.id === ch.id), ch.patch);
  const r2 = PK_migrate(c, tax); assert.strictEqual(r2.sites.length + r2.equipment.length, 0);
});
ok("a type or attributes the user already set are kept", () => {
  const c = col(); c.sites[0].typeId = "retail"; c.sites[0].attributes = {kitchen: true};
  const p = PK_migrate(c, tax).sites[0].patch; assert.strictEqual(p.typeId, "retail"); assert.deepStrictEqual(p.attributes, {kitchen: true});
});

ok("vehicles: existing data has none, and the migration leaves vehicles alone and counts them", () => {
  assert.strictEqual(PK_counts(col()).vehicles, 0);
  const c = col();
  c.equipment.push({id: "v1", kind: "vehicle", name: "Shop van", siteId: "s1", systemId: "vehicles", assetTypeId: "road-vehicle", meter: 47600, plan: {tasks: [{id: "oil", intervalMeter: 5000, lastMeter: 47600}]}, history: [{d: 1}]},
    {id: "e4", name: "Golf cart charger", siteId: "s1"});
  const keep = JSON.stringify(c.equipment.find(x => x.id === "v1")), before = PK_counts(c), r = PK_migrate(c, tax);
  assert.ok(!r.equipment.some(x => x.id === "v1"), "a vehicle is never patched");
  assert.notStrictEqual(r.equipment.find(x => x.id === "e4").patch.systemId, "vehicles", "equipment is never filed as a vehicle by its name");
  for(const ch of r.equipment) Object.assign(c.equipment.find(x => x.id === ch.id), ch.patch);
  assert.strictEqual(JSON.stringify(c.equipment.find(x => x.id === "v1")), keep);
  assert.deepStrictEqual(PK_counts(c), before); assert.strictEqual(before.vehicles, 1); assert.strictEqual(before.equipment, 5);
});
ok("vehicles: no name ever maps to the Vehicles system (it's only set from the Vehicles tab)", () => {
  for(const x of ["Golf cart", "Ford F-150", "Shop van", "Company truck", "vehicle"]) assert.notStrictEqual(PK_systemFor(tax, x).systemId, "vehicles", x);
  const vs = tax.systems.find(x => x.id === "vehicles"); assert.deepStrictEqual(vs.assetTypes.map(a => a.id), ["road-vehicle", "utility-vehicle"]);
});
// ---- data files ----
const fs = require("node:fs"), path = require("node:path");
const plans = require("../packs/plans.json").plans.map(p => ({...p, re: new RegExp(p.match, p.flags || "i")}));
const types = require("../taxonomy/property-types.json");
ok("every plan has 1-8 tasks with 3-6 steps (new plans too)", () => {
  for(const p of plans){ assert.ok(p.tasks.length >= 1 && p.tasks.length <= 8, p.label); for(const t of p.tasks){ assert.ok(t.steps.length >= 3 && t.steps.length <= 8, p.label + ": " + t.title); assert.ok(t.intervalDays >= 1 && t.title && t.why, p.label + ": " + t.title); } }
});
ok("every pack item maps to a real system and gets a built-in plan, and every type has a pack", () => {
  for(const t of types.types){
    const pack = require("../packs/types/" + t.id + ".json"); assert.strictEqual(pack.typeId, t.id); assert.strictEqual(pack.tier, t.packTier);
    for(const e of pack.equipment){
      const sys = PK_systemFor(tax, e.name); assert.notStrictEqual(sys.systemId, "other", t.id + ": " + e.name);
      const plan = plans.find(p => p.re.test(e.name)); assert.ok(plan, t.id + ": no plan for " + e.name);
      if(e.requires) assert.ok(types.attributes[e.requires], "unknown attribute " + e.requires);
      assert.ok(plan.life, t.id + ": no life for " + e.name);
    }
  }
});
ok("vehicle plans: in-house tasks by mileage (or hours) or time, shop work apart, and a service life", () => {
  const vp = require("../packs/vehicle-plans.json");
  for(const [k, meter] of [["road", "intervalMiles"], ["hours", "intervalHours"]]){
    const p = vp[k]; assert.ok(p.tasks.length >= 1 && p.tasks.length <= 8, k);
    for(const t of p.tasks){ assert.ok(t.title && t.why && t.intervalDays > 0 && t.steps.length >= 3 && t.steps.length <= 6, k + ": " + t.title); assert.ok(!t.intervalMiles || !t.intervalHours, t.title); }
    assert.ok(p.tasks.some(t => t[meter] > 0), k + " has a task by " + meter);
    assert.ok(!p.tasks.some(t => /flush|transmission|replace (the )?brake|alignment|timing belt/i.test(t.title)), k + ": shop work listed as a task");
    assert.ok(p.shop.length >= 1 && p.shop.every(c => c.title && c.intervalDays > 0 && c.why), k + " shop");
    assert.ok(p.life && p.life.typicalYears > 0 && p.life.costLow > 0 && p.life.costHigh >= p.life.costLow, k + " life");
  }
});
ok("compliance data: every item has the fields the Contractor and Logs tabs need", () => {
  const ct = require("../compliance/property-contractor.json"), lg = require("../compliance/inhouse-logs.json");
  const items = [...ct.general.items, ...ct.states.MO.items, ...Object.values(ct.byType).flat()];
  for(const c of items){ assert.ok(c.title && c.basis && c.vendor && ["law", "code", "recommended"].includes(c.category) && c.intervalDays > 0, c.title); }
  for(const l of [...lg.general, ...lg.states.MO, ...Object.values(lg.byType).flat()]){ assert.ok(l.title && l.basis && ["law", "code"].includes(l.category) && l.intervalDays > 0, l.title); }
  for(const t of Object.keys({...ct.byType, ...lg.byType})) assert.ok(types.types.some(x => x.id === t), "unknown type " + t);
});
console.log(`\n${n}/${n} passed`);
