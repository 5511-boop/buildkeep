// BuildKeep data migration, version 1 (hotel only) to version 2 (any building).
// Pure and additive: it only adds fields and never removes or changes an existing one, so the old data stays intact.
// The same code runs inside the app (for a company still on version 1) and in tools/migrate-v2.js (dry run and file check).
function PK_systemFor(tax, name){
  const text = String(name || "");
  const list = [];
  for(const s of tax.systems) for(const a of s.assetTypes) list.push({s: s.id, a: a.id, p: a.priority || 50, re: a.match});
  list.sort((x, y) => x.p - y.p);
  for(const x of list){ try{ if(new RegExp(x.re, "i").test(text)) return {systemId: x.s, assetTypeId: x.a}; }catch(e){} }
  return {systemId: "other", assetTypeId: "other"};
}
const PK_CRITICAL = new Set(["fire-pump", "fire-alarm", "sprinkler", "elevator", "generator", "ups", "boiler", "walk-in", "ust"]);
function PK_migrate(col, tax){
  const sites = col.sites || [], equipment = col.equipment || [];
  const out = {sites: [], equipment: []};
  const siteEq = {};
  const firstSite = sites[0] && sites[0].id;
  for(const e of equipment){ const k = e.siteId || firstSite; (siteEq[k] = siteEq[k] || []).push(e); }
  const eqPatch = new Map();
  for(const e of equipment){
    if(e.systemId) continue;
    const m = PK_systemFor(tax, e.name);
    const p = {systemId: m.systemId, assetTypeId: m.assetTypeId, criticality: PK_CRITICAL.has(m.assetTypeId) ? "critical" : "routine"};
    if(!e.place) p.place = {building: "", floor: "", area: String(e.location || "").slice(0, 120)};
    if(!e.expectedLifeYears && e.life && Number(e.life.typicalYears) > 0) p.expectedLifeYears = Number(e.life.typicalYears);
    eqPatch.set(e.id, p); out.equipment.push({id: e.id, patch: p});
  }
  for(const s of sites){
    if(s.schema >= 2) continue;
    const mine = (siteEq[s.id] || []).map(e => ({...e, ...(eqPatch.get(e.id) || {})}));
    const has = f => mine.some(f);
    const attrs = {};
    if(has(e => e.systemId === "pool-spa")) attrs.pool = true;
    if(has(e => e.systemId === "kitchen")) attrs.kitchen = true;
    if(has(e => e.systemId === "elevators")) attrs.elevators = true;
    if(has(e => e.assetTypeId === "boiler")) attrs.boilerPlant = true;
    if(has(e => e.systemId === "generators" && e.assetTypeId === "generator")) attrs.generator = true;
    if(has(e => e.systemId === "refrigeration")) attrs.refrigeration = true;
    if(has(e => e.systemId === "laundry")) attrs.laundry = true;
    out.sites.push({id: s.id, patch: {schema: 2, typeId: s.typeId || "hotel", attributes: s.attributes || attrs, attributesInferred: true,
      jurisdiction: s.jurisdiction || {state: s.state || "", locality: s.city || ""}}});
  }
  return out;
}
// The numbers that must not change. Counts every record that matters, so before and after can be compared.
function PK_counts(col){
  const c = {locations: 0, equipment: 0, vehicles: 0, units: 0, tasks: 0, taskHistory: 0, unitDone: 0, assets: 0, assetHistory: 0, repairs: 0, contractorItems: 0, contractorVisits: 0, logs: 0, logEntries: 0};
  for(const d of col.sites || []) c.locations++;
  for(const e of col.equipment || []){
    c.equipment++; if(e.kind === "vehicle") c.vehicles++; c.units += (e.units || []).length;
    const t = (e.plan && e.plan.tasks) || []; c.tasks += t.length;
    c.taskHistory += (e.history || []).length;
    for(const i of ((e.contractor && e.contractor.items) || [])){ c.contractorItems++; c.contractorVisits += (i.history || []).length; }
    for(const k of t) if(k.unitDone) c.unitDone += Object.keys(k.unitDone).length;
    for(const k of Object.keys(e.unitDone || {})) c.unitDone += Object.keys(e.unitDone[k] || {}).length;
  }
  for(const a of col.assets || []){ c.assets++; c.assetHistory += (a.history || []).length; c.repairs += (a.history || []).filter(h => h.type === "repair").length; }
  for(const x of col.contractor || []){ for(const i of (x.items || [])){ c.contractorItems++; c.contractorVisits += (i.history || []).length; } }
  for(const x of col.logs || []){ c.logs++; for(const i of (x.items || [])) c.logEntries += (i.entries || []).length; }
  return c;
}
if(typeof module !== "undefined" && module.exports) module.exports = {PK_migrate, PK_counts, PK_systemFor};
