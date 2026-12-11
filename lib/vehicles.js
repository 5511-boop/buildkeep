// BuildKeep vehicles: the tab's name and the odometer (or hour meter) math. A vehicle is an equipment record with
// kind "vehicle"; a PM task can have intervalMeter (miles or hours) as well as intervalDays, whichever comes first.
// The same code runs inside the app and in test/unit.test.js.
function PK_isVehicle(e){ return !!e && e.kind === "vehicle"; }
// "Personal vehicles" at a home or an apartment/condo, "Company vehicles" everywhere else
function PK_vehLabel(type){ return type && type.residence ? "Personal vehicles" : "Company vehicles"; }
// a reading typed in ("47,600", " 120 ") as a whole number, or null
function PK_meterNum(v){
  if(v === null || v === undefined || v === "") return null;
  const n = Math.round(Number(String(v).replace(/[,\s]/g, "")));
  return Number.isFinite(n) && n >= 0 && n < 10000000 ? n : null;
}
// how far a task has left by meter: from the reading when it was last done, else the reading when the vehicle was
// added; null when the task has no meter interval or there's no reading yet. Negative means past due.
function PK_meterLeft(eq, t){
  if(!PK_isVehicle(eq) || !t || !(Number(t.intervalMeter) > 0)) return null;
  const now = PK_meterNum(eq.meter); if(now === null) return null;
  const base = PK_meterNum(t.lastMeter) !== null ? PK_meterNum(t.lastMeter) : PK_meterNum(eq.meterStart);
  return base === null ? null : base + Number(t.intervalMeter) - now;
}
// "due soon" by meter: within 10% of the interval, and never less than 250
function PK_meterNear(t){ return Math.max(250, Math.round(Number(t.intervalMeter) * 0.1)); }
// a vehicle task done now: keep the reading it was done at (the given one, else the vehicle's latest) and the one before, for Undo
function PK_stampMeter(eq, t, reading){
  if(!PK_isVehicle(eq)) return;
  const r = reading !== undefined && reading !== null ? PK_meterNum(reading) : PK_meterNum(eq.meter);
  t.prevMeter = PK_meterNum(t.lastMeter); if(r !== null) t.lastMeter = r;
}
if(typeof module !== "undefined" && module.exports) module.exports = {PK_isVehicle, PK_vehLabel, PK_meterNum, PK_meterLeft, PK_meterNear, PK_stampMeter};
