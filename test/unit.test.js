"use strict";
// Small pure-function tests: client IP behind Cloudflare, Stripe webhook signatures, R2 (S3) request signing, vehicle mileage.
const assert = require("node:assert");
let n = 0; const ok = (name, fn) => { fn(); n++; console.log("PASS", name); };
const U = require("../server/util.js");
const req = (xff, cf) => ({ headers: { "x-forwarded-for": xff, ...(cf ? { "cf-connecting-ip": cf } : {}) }, socket: { remoteAddress: "10.0.0.1" } });

ok("Cloudflare's addresses are recognised, v4 and v6", () => {
  assert(U.isCloudflare("172.70.1.2") && U.isCloudflare("104.23.255.1") && U.isCloudflare("162.159.0.9") && U.isCloudflare("::ffff:172.70.1.2"));
  assert(U.isCloudflare("2a06:98c7::1") && U.isCloudflare("2606:4700:10::6816:1"));
  assert(!U.isCloudflare("8.8.8.8") && !U.isCloudflare("172.63.255.255") && !U.isCloudflare("2001:db8::1") && !U.isCloudflare("nonsense"));
});
ok("through Cloudflare, the visitor's address comes from CF-Connecting-IP", () => {
  assert.strictEqual(U.clientIp(req("203.0.113.9, 172.70.1.2", "203.0.113.9")), "203.0.113.9");
  assert.strictEqual(U.clientIp(req("1.1.1.1, 2a06:98c7::1", "2001:db8::42")), "2001:db8::42");
});
ok("a CF-Connecting-IP that didn't come through Cloudflare is ignored", () => {
  assert.strictEqual(U.clientIp(req("8.8.8.8", "203.0.113.9")), "8.8.8.8");
  assert.strictEqual(U.clientIp(req("172.70.1.2", "not-an-ip")), "172.70.1.2");
  assert.strictEqual(U.clientIp(req("203.0.113.7")), "203.0.113.7");
});

// AWS's own Signature Version 4 examples (aws-sig-v4-test-suite "get-vanilla", and the S3 docs' GET Object and list examples)
const { sign } = require("../server/r2.js");
const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
ok("R2 request signing matches AWS's published examples", () => {
  assert.strictEqual(sign({ method: "GET", url: "https://example.amazonaws.com/", payloadHash: EMPTY, accessKey: "AKIDEXAMPLE",
    secretKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", region: "us-east-1", service: "service", amzDate: "20150830T123600Z" }).signature,
    "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
  const s3 = { accessKey: "AKIAIOSFODNN7EXAMPLE", secretKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1", service: "s3", amzDate: "20130524T000000Z", payloadHash: EMPTY };
  assert.strictEqual(sign({ ...s3, method: "GET", url: "https://examplebucket.s3.amazonaws.com/test.txt", headers: { range: "bytes=0-9", "x-amz-content-sha256": EMPTY } }).signature,
    "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  assert.strictEqual(sign({ ...s3, method: "GET", url: "https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J", headers: { "x-amz-content-sha256": EMPTY } }).signature,
    "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7");
});
ok("Stripe webhook signatures: only the right secret, the exact body and a recent time pass", () => {
  const { verifySignature } = require("../server/stripe.js"), crypto = require("node:crypto");
  const body = '{"id":"evt_1"}', t = 1700000000, v1 = crypto.createHmac("sha256", "whsec_x").update(`${t}.${body}`).digest("hex");
  assert(verifySignature(body, `t=${t},v1=${v1}`, "whsec_x", 300, t + 10));
  assert(verifySignature(body, `t=${t},v1=deadbeef,v1=${v1}`, "whsec_x", 300, t));
  assert(!verifySignature(body + " ", `t=${t},v1=${v1}`, "whsec_x", 300, t));
  assert(!verifySignature(body, `t=${t},v1=${v1}`, "whsec_y", 300, t));
  assert(!verifySignature(body, `t=${t},v1=${v1}`, "whsec_x", 300, t + 301));
  assert(!verifySignature(body, "", "whsec_x", 300, t) && !verifySignature(body, `t=${t},v1=${v1}`, "", 300, t));
});

// vehicles: the tab's name, and mileage (or hours) due, done and undone
const V = require("../lib/vehicles.js");
const types = require("../taxonomy/property-types.json").types, type = id => types.find(t => t.id === id);
ok("vehicles: Personal vehicles at a home or apartment, Company vehicles at every other building type", () => {
  assert.strictEqual(V.PK_vehLabel(type("home")), "Personal vehicles");
  assert.strictEqual(V.PK_vehLabel(type("apartment-unit")), "Personal vehicles");
  for(const t of types) if(!t.residence) assert.strictEqual(V.PK_vehLabel(t), "Company vehicles", t.id);
  for(const id of ["hotel", "office", "school", "hospital"]) if(type(id)) assert.strictEqual(V.PK_vehLabel(type(id)), "Company vehicles", id);
  assert.strictEqual(V.PK_vehLabel(null), "Company vehicles");
});
ok("vehicles: readings typed with commas or spaces are read; nonsense is not", () => {
  assert.strictEqual(V.PK_meterNum("47,600"), 47600); assert.strictEqual(V.PK_meterNum(" 120 "), 120); assert.strictEqual(V.PK_meterNum(0), 0);
  for(const x of ["", null, undefined, "abc", -5, 1e9]) assert.strictEqual(V.PK_meterNum(x), null, String(x));
});
ok("vehicles: a task is due by mileage from the reading it was last done at, else the reading when added", () => {
  const van = {kind: "vehicle", meter: 47500, meterStart: 42000}, oil = {intervalMeter: 5000, intervalDays: 182};
  assert.strictEqual(V.PK_meterLeft(van, oil), -500);                       // 42,000 + 5,000 = 47,000: 500 over
  assert.strictEqual(V.PK_meterLeft(van, {...oil, lastMeter: 46000}), 3500);
  assert.strictEqual(V.PK_meterLeft(van, {intervalDays: 30}), null);        // time-only task
  assert.strictEqual(V.PK_meterLeft({...van, meter: null}, oil), null);     // no reading yet
  assert.strictEqual(V.PK_meterLeft({name: "Pump", meter: 47500, meterStart: 1}, oil), null);   // equipment never goes by mileage
  assert.strictEqual(V.PK_meterNear(oil), 500); assert.strictEqual(V.PK_meterNear({intervalMeter: 50}), 250);
});
ok("vehicles: Done with a reading resets the next-due mileage; Undo has the reading before", () => {
  const van = {kind: "vehicle", meter: 47500, meterStart: 42000}, oil = {intervalMeter: 5000, lastMeter: 37000};
  V.PK_stampMeter(van, oil, "47,600");
  assert.strictEqual(oil.lastMeter, 47600); assert.strictEqual(oil.prevMeter, 37000);
  assert.strictEqual(V.PK_meterLeft({...van, meter: 47600}, oil), 5000);
  const t2 = {intervalMeter: 6000}; V.PK_stampMeter(van, t2);               // Done on Today: the latest reading
  assert.strictEqual(t2.lastMeter, 47500); assert.strictEqual(t2.prevMeter, null);
  const pump = {intervalDays: 30}; V.PK_stampMeter({name: "Pump"}, pump); assert.deepStrictEqual(pump, {intervalDays: 30});
});

// house PM rules (lib/pm-rules.js)
const R = require("../lib/pm-rules.js");
const SYS = require("../taxonomy/systems.json");
const { PK_systemFor } = require("../lib/migrate-v2.js");
const eqOf = name => ({ name, ...PK_systemFor(SYS, name) });
ok("equipment names are capitalized properly, changing only the case", () => {
  const cases = [["air handler", "Air Handler"], ["exhaust fan (power ventilator)", "Exhaust Fan (Power Ventilator)"], ["ptac", "PTAC"], ["mini-split heat pump outdoor condensing unit", "Mini-Split Heat Pump Outdoor Condensing Unit"],
    ["pool and spa heater", "Pool and Spa Heater"], ["Upright convertible refrigerator/freezer", "Upright Convertible Refrigerator/Freezer"], ["wet/dry vacuum (shop vac)", "Wet/Dry Vacuum (Shop Vac)"],
    ["Commercial Area/Shoebox LED Light Pole", "Commercial Area/Shoebox LED Light Pole"], ["reach-in refrigerator", "Reach-In Refrigerator"], ["EV wall connector", "EV Wall Connector"], ["dc disconnect switch", "DC Disconnect Switch"]];
  for(const [a, b] of cases){ assert.strictEqual(R.PK_titleCase(a), b); assert.strictEqual(R.PK_titleCase(a).toLowerCase(), a.toLowerCase()); }
  assert.strictEqual(R.PK_fixMake("home HME030065N"), "Home HME030065N");
  assert.strictEqual(R.PK_fixMake("SolarEdge"), "SolarEdge");
  assert.strictEqual(R.PK_fixTaskTitle("Pole Base, Anchor Bolts and Handhole Cover Check"), "Pole base, anchor bolts and handhole cover check");
  assert.strictEqual(R.PK_fixTaskTitle("Clean washable filters"), "Clean washable filters");
});
ok("electrical connections are looked at, never tightened; hardware is still tightened", () => {
  const t = (title, name = "Air Handler") => R.PK_cleanTask({ title, intervalDays: 365, steps: ["Lock out power"] }, eqOf(name));
  assert.strictEqual(t("Inspect and tighten accessible electrical terminals").title, "Visually inspect accessible electrical terminals");
  assert.strictEqual(t("Tighten and inspect electrical connections").title, "Visually inspect electrical connections");
  assert.strictEqual(t("Check and tighten electrical connections and mounting hardware", "Exhaust Fan").title, "Visually inspect electrical connections; tighten mounting hardware");
  assert.strictEqual(t("Check and tighten mounting hardware and fan fasteners", "Exhaust Fan").title, "Check and tighten mounting hardware and fan fasteners");
});
ok("amp draws, switch tests, GFCI tests and firmware checks are removed; door switches stay", () => {
  const t = (title, name, iv = 365) => R.PK_cleanTask({ title, intervalDays: iv, steps: ["Lock out power"] }, eqOf(name));
  assert.strictEqual(t("Measure motor amp draw and compare to nameplate", "Exhaust Fan"), null);
  assert.strictEqual(t("Test condensate float/safety switch", "Air Handler"), null);
  assert.strictEqual(t("Test GFCI outlet used with the unit", "Carpet Shampooer"), null);
  assert.strictEqual(t("Functional test of disconnect switch and rapid shutdown", "DC Disconnect Switch"), null);
  assert.strictEqual(t("Check for firmware/software updates", "Solar Inverter"), null);
  assert.strictEqual(t("Check fan motor operation and amp draw", "Air-Cooled Remote Condenser").title, "Check fan motor operation");
  assert.strictEqual(t("Test door safety switch and high-limit thermostat operation", "Clothes Dryer (Gas)", 180).title, "Test door safety switch");
  assert.strictEqual(t("Test door interlock safety switch", "Commercial Washing Machine", 90).title, "Test door interlock safety switch");
  assert.strictEqual(t("Inspect power cord, plug, and GFCI operation", "Commercial Floor Polisher").title, "Inspect power cord and plug");
});
ok("weekly, every-2-weeks, monthly, 3-month, 6-month and yearly tasks; T&P valves every 6 months", () => {
  assert.deepStrictEqual([1, 7, 10, 14, 30, 60, 90, 120, 180, 365, 400, 730].map(R.PK_snapInterval), [1, 7, 7, 14, 30, 90, 90, 90, 180, 365, 365, 730]);
  const tp = R.PK_cleanTask({ title: "Test T&P relief valve", intervalDays: 365, steps: ["Put a bucket under the discharge"] }, eqOf("Water Heater"));
  assert.strictEqual(tp.intervalDays, 180);
  const plan = R.PK_cleanPlan({ tasks: [{ title: "Clean lint screen", intervalDays: 7, steps: ["Pull it"] }, { title: "Clean moisture sensor bars", intervalDays: 90, steps: ["Wipe them"] }], skipped: [] }, eqOf("Clothes Dryer (Gas)"));
  assert.deepStrictEqual(plan.tasks.map(x => [x.title, x.intervalDays]), [["Clean lint screen", 7]]);
  assert.strictEqual(plan.skipped.length, 1); assert.strictEqual(plan.pmRules, R.PK_PM_RULES);
});
ok("tasks you wrote, law and code tasks, vehicles and life-safety equipment keep their schedule", () => {
  const weekly = { title: "Weekly visual check of the fire pump room", intervalDays: 7, steps: ["Look"] };
  assert.deepStrictEqual(R.PK_cleanTask(weekly, eqOf("Fire pump")), weekly);
  for(const extra of [{ custom: true }, { edited: true }, { practice: "law" }]){ const x = { ...weekly, title: "Test GFCI", ...extra }; assert.deepStrictEqual(R.PK_cleanTask(x, eqOf("Treadmill")), x); }
  const oil = { title: "Change oil", intervalDays: 7, steps: ["Drain"] }; assert.deepStrictEqual(R.PK_cleanTask(oil, { name: "Van", kind: "vehicle" }), oil);
});
ok("the same kinds of equipment sort side by side, and a new item copies its twin's plan", () => {
  const items = ["Exhaust Fan", "Ice Machine", "Exhaust Fan (Power Roof Ventilator)", "Air Handler", "Water Heater", "Exhaust Fan (Power Ventilator)", "Treadmill", "Air Handler"]
    .map((n, i) => ({ id: "e" + i, ...eqOf(n), createdAt: "2026-01-0" + i }));
  const order = R.PK_sortEquipment(items, SYS).map(e => e.name);
  const fans = order.map((n, i) => /Exhaust Fan/.test(n) ? i : -1).filter(i => i >= 0);
  assert.strictEqual(fans[fans.length - 1] - fans[0], 2, order.join(", "));
  assert.ok(order.indexOf("Air Handler") < order.indexOf("Water Heater") && order.indexOf("Water Heater") < order.indexOf("Ice Machine"), order.join(", "));
  const src = { id: "a", name: "Air Handler", assetTypeId: "rtu", siteId: "s", status: "ready", plan: { tasks: [{ id: "t0", title: "Clean filters", intervalDays: 30, steps: ["x"], lastDone: "2026-10-01" }], skipped: [] } };
  const twin = R.PK_planTwin({ id: "b", name: "air handler (ceiling)", assetTypeId: "rtu", siteId: "s" }, [src]);
  assert.strictEqual(twin, src);
  const copy = R.PK_copyPlan(src, {});
  assert.strictEqual(copy.tasks[0].title, "Clean filters"); assert.strictEqual(copy.tasks[0].lastDone, null); assert.notStrictEqual(copy.tasks[0].id, "t0");
  assert.strictEqual(R.PK_planTwin({ id: "c", name: "Air Handler", siteId: "other" }, [src]), null);
});

module.exports.ok = ok;
process.on("exit", () => console.log(`${n}/${n} passed`));
