"use strict";
// Alerts to you, the BuildKeep owner: a push to your phone (the free ntfy app) and, if ALERT_EMAIL is set, an email.
// ALERT_NTFY_TOPIC: a long, hard-to-guess topic name you subscribe to in the ntfy app. Without it, nothing is sent.
const URL_ = String(process.env.NTFY_URL || "https://ntfy.sh").replace(/\/+$/, "");
const topic = () => String(process.env.ALERT_NTFY_TOPIC || "").trim();
const email = () => String(process.env.ALERT_EMAIL || "").trim();
const configured = () => /^[A-Za-z0-9_-]{6,64}$/.test(topic());

// never throws and never holds anything up: an alert that can't be sent is only logged
function send(title, message, opts = {}){
  if(!configured()) return Promise.resolve(false);
  const body = { topic: topic(), title: String(title).slice(0, 200), message: String(message).slice(0, 2000), priority: opts.priority || 4, tags: opts.tags || [] };
  if(opts.click) body.click = opts.click;
  if(email()) body.email = email();
  return fetch(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) })
    .then(r => { if(!r.ok) console.warn("[buildkeep] Alert not sent: ntfy answered " + r.status); return r.ok; })
    .catch(e => { console.warn("[buildkeep] Alert not sent: " + e.message); return false; });
}

module.exports = { configured, send };
