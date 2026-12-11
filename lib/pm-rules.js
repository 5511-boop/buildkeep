// BuildKeep's house rules for PM plans, names and equipment order.
// They come from a real hotel's PM program, set up by its maintenance engineer:
//   - routine tasks are weekly, every 2 weeks, monthly, every 3 months, every 6 months or yearly (no every-2-months tasks)
//   - electrical connections are inspected by eye, never tightened
//   - no amp-draw readings, and no tests of limit, flow, float, overflow, airflow, pressure or disconnect switches,
//     GFCIs or rapid shutdown (door safety switches and a treadmill's stop key stay)
//   - no firmware or app-settings checks, and none of the small busywork items listed in DROP below
//   - the T&P relief valve on a water heater is tested every 6 months
//   - the same kind of equipment gets the same tasks
//   - equipment names are capitalized properly, and lists keep the same kinds of equipment side by side
// Life-safety and regulated equipment (fire systems, fuel, forklifts, generators, boilers, compressors, production lines)
// keeps the schedule its code or manufacturer sets, and so does any task required by law or code or written or edited by a person.
// Pure functions: the app includes this file at build time, and test/unit.test.js runs it in Node.
const PK_PM_RULES = 2;   // raise this when the rules change, so existing plans are checked again once

// ---------- names ----------
const PK_ACRONYMS = new Set(["AC", "A/C", "AHU", "AO", "BTU", "CCTV", "CO", "CO2", "CRAC", "DC", "DHW", "DOAS", "ECM", "ERV", "ESA", "EV", "FCU", "GE", "GFCI", "HRV", "HVAC", "HWH",
  "II", "III", "IT", "IV", "LCD", "LED", "LG", "LP", "MAU", "MUA", "NG", "OPL", "PRV", "PTAC", "PTHP", "PV", "PVC", "RO", "RTU", "TV", "UPS", "USA", "USB", "UST", "UV", "VAV", "VFD", "VRF", "VRV", "VTAC", "WIFI"]);
const PK_SMALL = new Set(["a", "an", "and", "as", "at", "by", "for", "from", "in", "into", "nor", "of", "on", "or", "per", "the", "to", "vs", "with"]);
// "air handler unit" -> "Air Handler Unit", "PTAC", "Mini-Split", "Refrigerator/Freezer", "Pool and Spa Heater", "Heat Pump (Outdoor VRF Unit)".
// Only the case of letters changes, so anything matched on the lowercase name still matches.
function PK_titleCase(name){
  const s = String(name || "");
  if(!/[a-z]/i.test(s)) return s;
  const parts = s.split(/([\s\-/(),&+:;"]+)/);
  let first = true;
  return parts.map((p, i) => {
    if(i % 2 === 1 || !p) return p;                         // a separator
    const prev = parts[i - 1] || "";
    const word = p, bare = word.replace(/[^A-Za-z0-9/]/g, "").toUpperCase();
    let out;
    if(/\d/.test(word)) out = word;                          // model numbers, sizes ("12K", "3-ton")
    else if(PK_ACRONYMS.has(bare)) out = word.toUpperCase();
    else if(/[a-z][A-Z]/.test(word) && word !== word.toUpperCase()) out = word;   // McQuay, iPad, SolarEdge
    else if(!first && PK_SMALL.has(word.toLowerCase()) && !/[(\-/]\s*$/.test(prev)) out = word.toLowerCase();
    else out = word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    first = false;
    return out;
  }).join("");
}
// A make: only words written all in lowercase get a capital ("home HME030065N" -> "Home HME030065N"). Brands keep their own styling otherwise.
function PK_fixMake(make){
  return String(make || "").replace(/(^|[\s(])([a-z]{2,})(?=$|[\s),])/g, (m, a, w) => a + (PK_SMALL.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)));
}
// A task title: starts with a capital, and a title written In Every Word Capitalized becomes a sentence.
function PK_fixTaskTitle(title){
  let s = String(title || "").trim();
  if(!s) return s;
  const words = s.split(/(\s+|\/)/), long = words.filter(w => /^[A-Za-z]{4,}$/.test(w));
  if(long.length >= 3 && long.every(w => /^[A-Z][a-z]/.test(w)))
    s = words.map((w, i) => i === 0 || /\d/.test(w) || PK_ACRONYMS.has(w.replace(/[^A-Za-z0-9/]/g, "").toUpperCase()) || (w === w.toUpperCase() && w.length > 1) ? w : w.toLowerCase()).join("");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ---------- equipment order ----------
// Systems in the order a building is usually walked: HVAC, then water, pool, laundry, kitchen, the building itself, then everything else.
const PK_SYSTEM_ORDER = ["hvac", "plumbing", "water-treatment", "pool-spa", "laundry", "refrigeration", "kitchen", "elevators", "security-access", "electrical", "generators",
  "lighting", "grounds", "roofing-envelope", "fire-life-safety", "fuel", "compressed-air", "production", "material-handling", "it-low-voltage", "fitness", "other", "vehicles"];
// Kinds of equipment that belong side by side even when their names differ ("Upright Vacuum Cleaner" and "Wet/Dry Vacuum").
// Checked in this order; the system each kind is listed under (so a carpet steamer sits with the carpet shampooer, not in the kitchen);
// and inside a system, kinds follow PK_FAMILY_RANK (outdoor units, then indoor units, then fans).
const PK_FAMILIES = [["dehumidifier", /dehumidif/i, "hvac"], ["ptac", /\bptac|\bpthp|packaged terminal|through[- ]the[- ]wall/i, "hvac"], ["mini-split", /mini[- ]?split|ductless/i, "hvac"],
  ["heat-recovery", /heat recovery/i, "hvac"], ["air-handler", /air handler|fan coil|cassette|\bahu\b/i, "hvac"], ["heat-pump", /heat pump|\bvrf\b|\bvrv\b|condensing unit/i, "hvac"],
  ["condenser", /condenser/i, "hvac"], ["duct-heater", /duct heater|heat strip|unit heater/i, "hvac"], ["fan", /\bfans?\b|ventilator/i, "hvac"],
  ["pool", /\bpool\b|\bspa\b|hot tub|sand filter|pool filter/i, "pool-spa"], ["water-heater", /water heater|hot water/i, "plumbing"],
  ["washer", /wash(er|ing machine)/i, "laundry"], ["dryer", /\bdryer/i, "laundry"],
  ["ice", /\bice (machine|maker|dispenser)|ice and water/i, "refrigeration"], ["refrigeration", /refrigerat|fridge|freezer|cooler|walk[- ]in/i, "refrigeration"],
  ["solar", /solar|inverter|\bpv\b|dc disconnect/i, "electrical"], ["ev", /\bev\b|charging station|car charger/i, "electrical"],
  ["light", /light|lamp|fixture/i, "lighting"], ["fitness", /treadmill|elliptical|exercise|bike|functional trainer|rower|weight (machine|stack)/i, "fitness"],
  ["vacuum", /vacuum|shop vac/i, "other"], ["carpet", /carpet|upholstery/i, "other"], ["floor", /floor (machine|polisher|buffer|scrubber)|\bbuffer\b|scrubber|burnisher/i, "other"]];
const PK_FAMILY_RANK = ["heat-pump", "heat-recovery", "air-handler", "mini-split", "ptac", "dehumidifier", "condenser", "duct-heater", "fan", "water-heater", "pool",
  "washer", "dryer", "ice", "refrigeration", "solar", "ev", "light", "fitness", "vacuum", "carpet", "floor"];
const PK_baseName = name => String(name || "").replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim().toLowerCase().replace(/s$/, "");
const PK_familyHit = name => PK_FAMILIES.find(([, re]) => re.test(String(name || ""))) || null;
function PK_familyOf(name){ const f = PK_familyHit(name); return f ? f[0] : PK_baseName(name); }
// Sort key for one item: system, then kind of equipment, then name, make and model.
function PK_eqSortKey(eq, tax){
  let sys = eq && eq.systemId, asset = eq && eq.assetTypeId;
  if(!sys && tax && typeof PK_systemFor === "function"){ const m = PK_systemFor(tax, eq && eq.name); sys = m.systemId; asset = m.assetTypeId; }
  const fam = PK_familyHit(eq && eq.name);
  if(fam && sys !== "vehicles") sys = fam[2];
  const si = PK_SYSTEM_ORDER.indexOf(sys || "other"), s = tax && tax.systems ? tax.systems.find(x => x.id === sys) : null;
  const ai = s ? s.assetTypes.findIndex(a => a.id === asset) : -1, fr = fam ? PK_FAMILY_RANK.indexOf(fam[0]) : -1;
  return [si < 0 ? 99 : si, fr < 0 ? 50 : fr, ai < 0 ? 99 : ai, PK_familyOf(eq && eq.name), PK_baseName(eq && eq.name), String((eq && eq.name) || "").toLowerCase(),
    [eq && eq.make, eq && eq.model].filter(Boolean).join(" ").toLowerCase(), String((eq && eq.createdAt) || "")];
}
function PK_compareEq(a, b, tax){
  const x = PK_eqSortKey(a, tax), y = PK_eqSortKey(b, tax);
  for(let i = 0; i < x.length; i++){
    if(x[i] === y[i]) continue;
    return typeof x[i] === "number" ? x[i] - y[i] : String(x[i]).localeCompare(String(y[i]), undefined, {numeric: true});
  }
  return 0;
}
const PK_sortEquipment = (list, tax) => [...(list || [])].sort((a, b) => PK_compareEq(a, b, tax));

// ---------- PM tasks ----------
// Equipment whose schedule a code, a regulator or the manufacturer sets: the house rules don't touch it.
const PK_EXEMPT_SYSTEMS = new Set(["fire-life-safety", "fuel", "material-handling", "generators", "compressed-air", "production", "vehicles"]);
const PK_EXEMPT_ASSETS = new Set(["boiler", "fire-pump", "sprinkler", "fire-alarm", "extinguisher", "exit-lighting", "forklift", "ust", "dispenser", "generator", "ups", "backflow"]);
const PK_EXEMPT_NAME = /\bfire\b|sprinkler|generator|forklift|lift truck|\bfuel\b|boiler|backflow|air compressor/i;
const PK_ruleExempt = eq => !eq || eq.kind === "vehicle" || PK_EXEMPT_SYSTEMS.has(eq.systemId) || PK_EXEMPT_ASSETS.has(eq.assetTypeId) || PK_EXEMPT_NAME.test(String(eq.name || ""));
// Pieces of work that aren't part of routine in-house PM. A task (or a step) that is only this is removed; a task that also does
// something else keeps the rest ("Check fan motor operation and amp draw" -> "Check fan motor operation").
const PK_DROP = [
  /\bamp(s|erage)?\b|\bamp draws?\b|current draw|running (amps|amperage|current)|\bmegger\b|supply voltage|voltage (reading|check|drop)|measure (the )?voltage|control transformer|\b24 ?v(olt)?\b/i,
  /limit (switch|thermostat|control|cut-?out|safety)|high[- ]limit|low[- ]water cut-?off(?!.*boiler)|rollout switch/i,
  /flow switch|float (switch|safety)|condensate (float|safety|overflow)|overflow (switch|safety)|safety switch(es)?(?!.*door)|sail switch|airflow (proving|switch)|pressure switch|vacuum switch|interlock(?!.*door)(?=.*(test|check|verify))/i,
  /\bgfci\b|ground[- ]fault|\bgfi\b|\blcdi\b|arc[- ]fault/i,
  /(test|check|exercise|operate|cycle|verify)[^.;]*\bdisconnect\b|\bdisconnect (switch )?(test|operation)|rapid[- ]shutdown (system )?(test|operation|function)|test[^.;]*rapid[- ]shutdown/i,
  /firmware|software update|app update|account settings|update (the )?(software|app)/i,
  /contactor|carbon brush|motor brushes|o-?rings?\b(?=[^.;]*lubric)|lubricat\w*[^.;]*o-?rings?|air relief|bleed valve|moisture (sensor|bar)|battery health|storage charge|headlight|storage check|winter storage/i
];
const PK_isDropped = text => PK_DROP.some(re => re.test(String(text || "")));
// door safety switches, door interlocks and a treadmill's stop key are kept
const PK_KEEP = /door (?:interlock )?(?:safety )?(?:switch(?:es)?|interlock)|safety key|emergency stop|e-?stop|obstruction|door sensors?|safety sensors?|reopening/i;
const PK_ELEC = /terminal|termination|electrical|wiring|wire|\blugs?\b|connections?\b(?![^.;]*(hose|pipe|duct|water|refrigerant|gas))/i;
const PK_MECH = /mount|bolt|hardware|set ?screws?|fasten|frame|bracket|isolator|anchor|handle|pulley|belt|wheel|caster|hinge|latch|guard|screw/i;
const PK_VERB = "(?:check|inspect|test|verify|measure|record|log|read|clean|confirm|look|note|tighten|re-?tighten|lubricate|clear|replace|update|operate|exercise|cycle|compare|listen|review|monitor|empty|flush|wipe|vacuum|brush|drain)";
const PK_join = a => a.length > 1 ? a.slice(0, -1).join(", ") + " and " + a[a.length - 1] : (a[0] || "");
const PK_cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
// splits "A and B", "A, B and C", "A; B" into the separate jobs, keeping brackets with the job they belong to.
// A lone verb ("Check and tighten ...") stays with the job after it.
function PK_clauses(text){
  const raw = String(text || "").split(new RegExp(`\\s*;\\s*|\\s*,?\\s+(?:and|then)\\s+(?=${PK_VERB}\\b)|\\s*,\\s*(?=${PK_VERB}\\b)`, "i"));
  const out = [];
  for(let i = 0; i < raw.length; i++){
    const c = raw[i].trim(); if(!c) continue;
    if(new RegExp(`^${PK_VERB}$`, "i").test(c) && i + 1 < raw.length){ raw[i + 1] = c + " and " + raw[i + 1].trim(); continue; }
    out.push(c);
  }
  return out;
}
// "Tighten electrical connections" -> "Visually inspect electrical connections"; hardware in the same job is still tightened
function PK_noTightenOne(c){
  if(!/tighten/i.test(c) || !PK_ELEC.test(c)) return c;
  const m = c.match(/^(.*?)\b(?:(?:check|inspect)\s+(?:and|&)\s+)?(?:re-?)?tighten(?:ed)?(?:\s+(?:and|&)\s+(?:check|inspect)(?:ed)?)?\b\s*(.*)$/i);
  if(!m) return c;
  const items = m[2].split(/\s*,\s*(?:and\s+)?|\s+and\s+/).filter(Boolean);
  const mech = items.filter(x => PK_MECH.test(x) && !PK_ELEC.test(x)), elec = items.filter(x => !mech.includes(x));
  return (m[1] + (elec.length ? "visually inspect " + PK_join(elec).replace(/^any loose\b/i, "for loose") : "") + (mech.length ? (elec.length ? "; tighten " : "tighten ") + PK_join(mech) : "")).replace(/\s{2,}/g, " ").trim();
}
const PK_noTighten = text => { const s = String(text || ""); return !/tighten/i.test(s) || !PK_ELEC.test(s) ? s : PK_cap(PK_clauses(s).map(PK_noTightenOne).join(s.includes(";") || PK_clauses(s).length > 2 ? "; " : " and ")); };
const PK_hit = c => PK_isDropped(c) && (!PK_KEEP.test(c) || PK_isDropped(c.replace(new RegExp(PK_KEEP.source, "ig"), " ")));
// Removes the dropped pieces of a title or step. Returns "" when nothing worth doing is left.
function PK_cleanText(text){
  const s = String(text || "").trim();
  if(!s) return "";
  if(!PK_hit(s)) return PK_noTighten(s);
  const cl = PK_clauses(s), kept = [];
  let lastDropped = false;
  for(const c0 of cl){
    const c = c0.replace(/^and\s+/i, "");
    const main = c.replace(/\s*\([^)]*\)/g, "");
    if(PK_hit(main)){
      // one verb over a list: "Inspect power cord, plug, and GFCI operation" keeps "Inspect power cord and plug"
      const items = main.split(/\s*,\s*(?:and\s+)?|\s+and\s+/);
      const ok = items.filter(x => !PK_hit(x));
      if(items.length > 1 && !PK_hit(items[0]) && ok.length < items.length){ kept.push(PK_join(ok)); lastDropped = false; continue; }
      lastDropped = true; continue;
    }
    // "... amp draw and compare to nameplate", "test the GFCI and confirm shutdown": the follow-up goes with it
    if(lastDropped && /^(compare|record|log|note|confirm|verify|reset)\b/i.test(c)) continue;
    lastDropped = false;
    kept.push(PK_hit(c) ? main : c);
  }
  if(!kept.length) return "";
  let out = kept.join(kept.length > 2 || s.includes(";") ? "; " : " and ").replace(/\s{2,}/g, " ").trim();
  if(!new RegExp(`^${PK_VERB}\\b`, "i").test(out) && new RegExp(`^${PK_VERB}\\b`, "i").test(s) && PK_hit(cl[0])) out = s.match(new RegExp(`^${PK_VERB}`, "i"))[0] + " " + out;
  if(out.split(/\s+/).length < 2) return "";   // a lone word left over isn't a task
  return PK_noTighten(PK_cap(out));
}
// Interval: weekly, every 2 weeks, monthly, every 3 months, every 6 months or yearly. Daily checks stay daily.
function PK_snapInterval(days){
  const n = Math.round(Number(days) || 0);
  if(n <= 0) return 0;
  if(n <= 4) return n;
  if(n <= 10) return 7;
  if(n <= 21) return 14;
  if(n <= 45) return 30;
  if(n <= 135) return 90;
  if(n <= 270) return 180;
  if(n <= 548) return 365;
  return n;   // a task every 2 years or more stays as it is
}
const PK_isTP = t => /t ?& ?p|temperature (and|&) pressure relief|relief valve/i.test(String(t && t.title || "")) && !/pool|spa|boiler/i.test(String(t && t.title || ""));
// One task under the house rules. Returns the cleaned task, or null when the task should be removed.
// Tasks someone wrote or edited, and tasks required by law or code, are left exactly as they are.
function PK_cleanTask(t, eq){
  if(!t || t.custom || t.edited || t.practice === "law" || t.practice === "code" || PK_ruleExempt(eq)) return t;
  const title = PK_cleanText(PK_fixTaskTitle(t.title));
  if(!title) return null;
  let iv = PK_snapInterval(t.intervalDays);
  if(!iv) return null;
  if(PK_isTP({title}) && /water heater|hot water|\bhwh\b|\bdhw\b/i.test(String(eq && eq.name || "") + " " + title)) iv = 180;
  const steps = (Array.isArray(t.steps) ? t.steps : []).map(PK_cleanText).filter(Boolean);
  if(Array.isArray(t.steps) && t.steps.length && !steps.length) return null;
  const out = {...t, title, intervalDays: iv, steps};
  if(t.tools) out.tools = String(t.tools).replace(/,?\s*(clamp[- ]on )?(amp|amme)ter( \(clamp\))?/ig, "").replace(/,?\s*gfci tester/ig, "").replace(/^,\s*/, "");
  return out;
}
// A whole plan. Removed tasks are listed under "skipped" so you can see what went and why.
function PK_cleanPlan(plan, eq){
  if(!plan || !Array.isArray(plan.tasks)) return plan;
  if(PK_ruleExempt(eq)) return {...plan, pmRules: PK_PM_RULES};
  const tasks = [], gone = [];
  for(const t of plan.tasks){
    const c = PK_cleanTask(t, eq);
    if(c) tasks.push(c); else gone.push(t);
  }
  // two tasks that ended up the same: keep the first (and the latest history from either)
  const seen = new Map(), dedup = [];
  for(const t of tasks){
    const k = t.title.toLowerCase() + "|" + t.intervalDays;
    if(seen.has(k)){ const a = seen.get(k); if(t.lastDone && (!a.lastDone || t.lastDone > a.lastDone)) a.lastDone = t.lastDone; continue; }
    seen.set(k, t); dedup.push(t);
  }
  const skipped = [...(plan.skipped || []), ...gone.filter(t => !(plan.skipped || []).some(s => String(s.task).toLowerCase() === String(t.title).toLowerCase()))
    .map(t => ({task: String(t.title || "").slice(0, 120), reason: "Not part of BuildKeep's standard in-house PM."}))].slice(0, 24);
  return {...plan, tasks: dedup, skipped, pmRules: PK_PM_RULES};
}
// The same kind of equipment gets the same tasks: an item with no plan yet copies the plan of a matching item at the same
// location (same name, ignoring words in brackets, and same type). History stays with each item.
function PK_planTwin(eq, all){
  if(!eq || eq.kind === "vehicle") return null;
  const key = PK_baseName(eq.name);
  if(!key) return null;
  const cands = (all || []).filter(o => o && o.id !== eq.id && o.kind !== "vehicle" && o.status === "ready" && o.plan && Array.isArray(o.plan.tasks) && o.plan.tasks.length
    && PK_baseName(o.name) === key && (!eq.assetTypeId || !o.assetTypeId || o.assetTypeId === eq.assetTypeId) && (o.siteId || "") === (eq.siteId || ""));
  if(!cands.length) return null;
  // the one with the most hand-made changes, then the most tasks
  cands.sort((a, b) => b.plan.tasks.filter(t => t.edited || t.custom).length - a.plan.tasks.filter(t => t.edited || t.custom).length || b.plan.tasks.length - a.plan.tasks.length);
  return cands[0];
}
function PK_copyPlan(src, eq){
  const p = src.plan, rnd = () => Math.random().toString(36).slice(2, 7);
  return {identified: `Same PM tasks as your other ${String(src.name || "").trim()}${[src.make, src.model].filter(Boolean).length ? ` (${[src.make, src.model].filter(Boolean).join(" ")})` : ""}.`,
    confidence: p.confidence || "medium", specs: [], caution: "Copied from the same kind of equipment at this location, so they stay alike. Edit any task to change it.",
    tasks: p.tasks.map((t, i) => {
      const o = {id: "t" + i + "-" + rnd(), title: t.title, intervalDays: t.intervalDays, who: t.who || "In-house", minutes: t.minutes || 0, tools: t.tools || "",
        steps: [...(t.steps || [])], why: t.why || "", months: [...(t.months || [])], lastDone: null};
      for(const k of ["practice", "intervalMeter", "custom", "edited"]) if(t[k] !== undefined) o[k] = t[k];
      return o;
    }),
    skipped: [...(p.skipped || [])], source: "twin", twinOf: src.id, pmRules: PK_PM_RULES};
}
// Groups a task's interval into the printed PM sheets.
function PK_bucketOf(days){
  const n = Math.round(Number(days) || 0);
  return n >= 5 && n <= 9 ? "weekly" : n >= 12 && n <= 16 ? "q2w" : n >= 26 && n <= 35 ? "monthly" : n >= 80 && n <= 100 ? "q3" : n >= 170 && n <= 190 ? "q6" : n >= 355 && n <= 375 ? "yearly" : "other";
}
// Version 1 of these rules removed weekly and every-2-weeks tasks and noted each one under "skipped" with this reason.
const PK_V1_SHORT_REASON = "Not part of BuildKeep's standard PM: routine tasks are monthly, every 3 months, every 6 months or yearly.";
if(typeof module !== "undefined" && module.exports) module.exports = {PK_PM_RULES, PK_titleCase, PK_fixMake, PK_fixTaskTitle, PK_familyOf, PK_baseName, PK_eqSortKey, PK_compareEq, PK_sortEquipment,
  PK_ruleExempt, PK_isDropped, PK_noTighten, PK_cleanText, PK_snapInterval, PK_cleanTask, PK_cleanPlan, PK_planTwin, PK_copyPlan, PK_bucketOf, PK_V1_SHORT_REASON};
