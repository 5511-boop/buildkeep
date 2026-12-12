// ---------- on-device data plate reader ----------
// Reads a data plate photo on the person's own phone or computer with Tesseract (free text recognition that runs in the
// browser), then picks out the make, model, serial and year. The photo is never uploaded. The reader itself (a few MB)
// is downloaded from jsDelivr the first time and the browser keeps it.
const PK_OCR = {script: "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js",
  worker: "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js",
  core: "https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.1",
  lang: "https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng@1.0.0/4.0.0_best_int"};
const PK_MAKES = ["A.O. Smith", "AO Smith", "Amana", "American Standard", "Ariston", "Armstrong", "Bell & Gossett", "Bradford White", "Broan", "Bryant", "Carrier", "Cleveland",
  "Coleman", "Cummins", "Daikin", "Dexter", "Electrolux", "Follett", "Friedrich", "Frigidaire", "Fujitsu", "Generac", "GE", "General Electric", "Goodman", "Goulds", "Greenheck",
  "Grundfos", "Haier", "Hayward", "Hobart", "Honeywell", "Hoshizaki", "Ice-O-Matic", "Jandy", "Kidde", "Kohler", "Lennox", "LG", "Lochinvar", "Manitowoc", "Marathon",
  "Maytag", "McQuay", "Midea", "Mitsubishi", "Navien", "Panasonic", "Payne", "Pentair", "Raypak", "Rheem", "Rinnai", "Ruud", "Samsung", "Scotsman", "Speed Queen", "State",
  "Taco", "Takagi", "Toshiba", "Trane", "True", "Turbo Air", "UniMac", "Vulcan", "Watts", "Weil-McLain", "Whirlpool", "York", "Zoeller"];
const PK_KINDS = [[/water\s*heater/i, "Water heater"], [/packaged\s*terminal|\bPTAC\b/i, "PTAC"], [/ice\s*(maker|machine|cube)/i, "Ice machine"], [/rooftop/i, "Rooftop unit"],
  [/condensing\s*unit/i, "Condensing unit"], [/heat\s*pump/i, "Heat pump"], [/air\s*handl/i, "Air handler"], [/furnace/i, "Furnace"], [/boiler/i, "Boiler"],
  [/air\s*condition/i, "Air conditioner"], [/dehumidifier/i, "Dehumidifier"], [/washer|washing\s*machine/i, "Washer"], [/\bdryer\b|tumbler/i, "Dryer"],
  [/dishwasher|warewash/i, "Dishwasher"], [/refrigerator|reach[- ]?in/i, "Refrigerator"], [/freezer/i, "Freezer"], [/range|oven|fryer|griddle/i, "Cooking equipment"],
  [/compressor/i, "Air compressor"], [/generator/i, "Generator"], [/\bpump\b/i, "Pump"], [/exhaust\s*fan|ventilator/i, "Exhaust fan"], [/extinguisher/i, "Fire extinguisher"]];
function PK_parsePlate(text){
  const lines = String(text || "").split(/\r?\n/).map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean), all = lines.join("\n");
  // the value after a label, on the same line or the next one; it has to hold a digit so a word like "VOLTS" isn't taken
  const value = label => {
    for(let i = 0; i < lines.length; i++){
      const m = lines[i].match(label); if(!m) continue;
      for(const rest of [lines[i].slice(m.index + m[0].length), lines[i + 1] || ""]){
        const hit = rest.replace(/^[\s.:#|=_-]+/, "").match(/^(?:(?:NO|NUMBER|NUM)\b[\s.:#]*)?([A-Z0-9][A-Z0-9\-\/.]{3,})/i);
        if(hit && /\d/.test(hit[1])) return hit[1].replace(/[.\-\/]+$/, "").toUpperCase();
      }
    }
    return "";
  };
  const model = value(/\b(MODEL|MODELE|MOD(?=[.:\s])|M\s*\/\s*N)/i), serial = value(/\b(SERIAL|SER(?=[.:\s])|S\s*\/\s*N)/i);
  // short names (GE, LG, True, State) must be in capitals or they match ordinary words
  const make = PK_MAKES.find(n => new RegExp("(^|[^A-Za-z])" + (n.length <= 5 && /^(GE|LG|True|State|York|Taco)$/.test(n) ? n.toUpperCase() : n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) + "($|[^A-Za-z])", /^(GE|LG|True|State|York|Taco)$/.test(n) ? "" : "i").test(all)) || "";
  const kind = PK_KINDS.find(([re]) => re.test(all));
  const year = (all.match(/(?:MFG|MFD|MANUF\w*|DATE)[^\n]{0,20}?\b((?:19|20)\d\d)\b/i) || [])[1] || "";
  return {name: kind ? kind[1] : "", make, model, serial, year, notes: "", readable: !!(model && serial)};
}
let PK_ocrWorker = null;
function PK_loadOcr(){
  if(!PK_ocrWorker) PK_ocrWorker = (async () => {
    if(!window.Tesseract) await new Promise((res, rej) => { const s = document.createElement("script"); s.src = PK_OCR.script; s.onload = res; s.onerror = () => { s.remove(); rej({code: "upstream_error"}); }; document.head.appendChild(s); });
    return window.Tesseract.createWorker("eng", 1, {workerPath: PK_OCR.worker, corePath: PK_OCR.core, langPath: PK_OCR.lang});
  })().catch(e => { PK_ocrWorker = null; throw e; });
  return PK_ocrWorker;
}
// a gray copy about 2000px on the long side: big enough for small print without running a phone out of memory
async function PK_plateImage(file){
  const url = URL.createObjectURL(file);
  try{
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej({code: "image_rejected"}); i.src = url; });
    const k = Math.min(2, 2000 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas"); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    const g = c.getContext("2d"); g.filter = "grayscale(1) contrast(1.3)"; g.drawImage(img, 0, 0, c.width, c.height);
    return c;
  }finally{ URL.revokeObjectURL(url); }
}
async function PK_readPlate(file, signal){
  const stop = () => { if(signal && signal.aborted) throw {code: "cancelled"}; };
  const image = await PK_plateImage(file); stop();
  const worker = await PK_loadOcr(); stop();
  const out = await worker.recognize(image); stop();
  return PK_parsePlate(out.data.text);
}
if(typeof module !== "undefined" && module.exports) module.exports = {PK_parsePlate};
