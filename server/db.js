"use strict";
// Storage: one SQLite file (Node's built-in driver). Every customer's records are kept apart by company_id.
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS companies(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',          -- active | suspended
  ai_mode TEXT NOT NULL DEFAULT 'on',             -- the hotel's choice: on | off
  ai_allowed INTEGER NOT NULL DEFAULT 1,          -- your switch: 0 turns AI off for this hotel
  ai_allowance REAL NOT NULL DEFAULT 10,          -- most AI you'll pay for this hotel per month, in dollars
  labor_rate REAL NOT NULL DEFAULT 19,            -- the default pay per hour, for the cost check
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
-- One row per person: their email (one sign-in for every account they belong to), name and password.
-- What they can do in each customer's account is in memberships. company_id, role, sites and pay_rate here are from before
-- people could belong to more than one account: kept so no data is lost, copied into memberships once, and no longer read.
-- New people get company_id NULL. (The column still cascades on delete, so it is cleared before a customer is deleted.)
CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY,
  company_id TEXT REFERENCES companies(id) ON DELETE CASCADE,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  pw_hash TEXT,                                   -- empty until the person finishes their setup link
  role TEXT NOT NULL DEFAULT 'member',            -- admin | member
  is_super INTEGER NOT NULL DEFAULT 0,            -- you, the BuildKeep owner
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_login TEXT
);
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  company_id TEXT REFERENCES companies(id) ON DELETE SET NULL   -- the account this sign-in is working in
);
CREATE TABLE IF NOT EXISTS links(
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                             -- setup | reset
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE IF NOT EXISTS docs(
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  coll TEXT NOT NULL,
  id TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(company_id, coll, id)
);
-- Stripe webhook events already handled, so a resent event changes nothing twice
CREATE TABLE IF NOT EXISTS stripe_events(
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_usage(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id TEXT NOT NULL,
  user_id TEXT,
  at TEXT NOT NULL,
  action TEXT NOT NULL,
  model TEXT NOT NULL,
  images INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  minutes_saved REAL NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 1
);
-- When each live demo was opened (the demos themselves are deleted after a day), for the counts in your console
CREATE TABLE IF NOT EXISTS demo_starts(
  at TEXT NOT NULL,
  company_id TEXT NOT NULL,                       -- the demo's account (gone once the demo is deleted)
  used INTEGER NOT NULL DEFAULT 0                 -- 1 once the visitor changed something in it
);
-- How many times each file was downloaded each day (US Central), for the counts in your console. Nothing about who.
CREATE TABLE IF NOT EXISTS downloads(
  day TEXT NOT NULL,                              -- YYYY-MM-DD
  file TEXT NOT NULL,                             -- buildkeep, or a Toolbox app's name
  n INTEGER NOT NULL DEFAULT 0,                   -- by people, as far as the server can tell
  bots INTEGER NOT NULL DEFAULT 0,                -- by crawlers and scripts that say so
  PRIMARY KEY(day, file)
);
CREATE INDEX IF NOT EXISTS demo_starts_at ON demo_starts(at);
CREATE INDEX IF NOT EXISTS ai_usage_company_at ON ai_usage(company_id, at);
CREATE INDEX IF NOT EXISTS ai_usage_action_at ON ai_usage(action, at);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
`;
// A person's place in one customer's account: a person can belong to several accounts, with a different role, pay and
// locations in each. Made by migrate() (new databases too), in the same transaction that copies the old users columns in.
const MEMBERSHIPS = `
CREATE TABLE memberships(
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'technician',        -- admin | gm | manager (old: member) | technician | readonly
  sites TEXT NOT NULL DEFAULT '',                 -- JSON list of location ids; empty = all
  pay_rate REAL,                                  -- this person's pay per hour here; empty = the customer's default
  created_at TEXT NOT NULL,
  last_login TEXT,                                -- last time they signed in to (or switched to) this account
  PRIMARY KEY(user_id, company_id)
);`;

function openDb(dir){
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "plantkeep.db");   // the file keeps its pre-rename name so existing data is found
  const db = new DatabaseSync(file);
  try{
    db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;");
    db.exec(SCHEMA);
    migrate(db);
    db.exec(INDEXES);
  }catch(e){ try{ db.close(); }catch(x){} throw e; }   // don't leave the file locked
  db.file = file;
  return db;
}

// Later additions to older databases. All of them run in one transaction: a crash or error part-way leaves the database
// exactly as it was (never, say, a new max_sites column still at 1 for a customer with three locations), and the next start tries again.
function migrate(db){
  const has = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
  if(has("users", "pay_rate") && has("users", "sites") && has("companies", "max_sites") && has("memberships", "user_id") && has("sessions", "company_id") && has("companies", "trial_until") && has("companies", "stripe_session") && has("companies", "stripe_customer")) return;   // nothing to do: no write lock
  db.exec("BEGIN IMMEDIATE");
  try{
    if(!has("users", "pay_rate")) db.exec("ALTER TABLE users ADD COLUMN pay_rate REAL");   // this person's pay per hour; empty = the customer's default
    if(!has("users", "sites")) db.exec("ALTER TABLE users ADD COLUMN sites TEXT NOT NULL DEFAULT ''");   // JSON list of location ids; empty = all
    if(!has("companies", "max_sites")){
      db.exec("ALTER TABLE companies ADD COLUMN max_sites INTEGER NOT NULL DEFAULT 1");   // locations this customer's plan includes
      // customers that already have more than one location keep them all
      db.exec("UPDATE companies SET max_sites = MAX(1, (SELECT COUNT(*) FROM docs d WHERE d.company_id = companies.id AND d.coll = 'sites'))");
    }
    // People in more than one account: each person's account, role, locations and pay are copied to memberships, once. The
    // table is made here, in this transaction, so its being there marks the copy done: someone later removed from an
    // account is never put back. The old users columns stay as they were.
    if(!has("memberships", "user_id")){
      db.exec(MEMBERSHIPS);
      db.exec(`INSERT INTO memberships(user_id, company_id, role, sites, pay_rate, created_at, last_login)
        SELECT id, company_id, role, COALESCE(sites, ''), pay_rate, created_at, last_login FROM users
        WHERE company_id IS NOT NULL AND company_id IN (SELECT id FROM companies)`);
    }
    // free trial: the last day of the trial; while it is set the customer can't download reports or backups (you end it in the console)
    if(!has("companies", "trial_until")) db.exec("ALTER TABLE companies ADD COLUMN trial_until TEXT");
    // the Stripe checkout an online signup came from: one account per checkout
    if(!has("companies", "stripe_session")) db.exec("ALTER TABLE companies ADD COLUMN stripe_session TEXT");
    // Stripe billing: the customer and subscription webhooks are matched on, a note for you (payment failed, canceled),
    // and whether a Stripe event paused the account (so a later payment can resume it; a pause you made stays)
    if(!has("companies", "stripe_customer")){
      db.exec("ALTER TABLE companies ADD COLUMN stripe_customer TEXT");
      db.exec("ALTER TABLE companies ADD COLUMN stripe_subscription TEXT");
      db.exec("ALTER TABLE companies ADD COLUMN billing_note TEXT NOT NULL DEFAULT ''");
      db.exec("ALTER TABLE companies ADD COLUMN billing_paused INTEGER NOT NULL DEFAULT 0");
    }
    if(!has("sessions", "company_id")){
      db.exec("ALTER TABLE sessions ADD COLUMN company_id TEXT REFERENCES companies(id) ON DELETE SET NULL");
      // devices already signed in stay in the account they were using
      db.exec("UPDATE sessions SET company_id = (SELECT m.company_id FROM users u JOIN memberships m ON m.user_id = u.id AND m.company_id = u.company_id WHERE u.id = sessions.user_id)");
    }
    db.exec("COMMIT");
  }catch(e){
    try{ db.exec("ROLLBACK"); }catch(x){}
    throw e;
  }
}

// Lookups that would otherwise read a whole table. docs(company_id, coll) needs none: its primary key starts with those columns.
const INDEXES = `
CREATE UNIQUE INDEX IF NOT EXISTS companies_stripe_session ON companies(stripe_session) WHERE stripe_session IS NOT NULL;
CREATE INDEX IF NOT EXISTS companies_stripe_customer ON companies(stripe_customer);
CREATE INDEX IF NOT EXISTS users_company ON users(company_id);
CREATE INDEX IF NOT EXISTS memberships_company ON memberships(company_id);
CREATE INDEX IF NOT EXISTS sessions_company ON sessions(company_id);
CREATE INDEX IF NOT EXISTS links_user ON links(user_id);
CREATE INDEX IF NOT EXISTS ai_usage_action_model ON ai_usage(action, model, ok, at);
`;

// small helpers so the rest of the server reads plainly
function q(db){
  const cache = new Map();
  const prep = sql => { let s = cache.get(sql); if(!s){ s = db.prepare(sql); cache.set(sql, s); } return s; };
  return {
    get: (sql, ...a) => prep(sql).get(...a),
    all: (sql, ...a) => prep(sql).all(...a),
    run: (sql, ...a) => prep(sql).run(...a),
    tx(fn){ db.exec("BEGIN IMMEDIATE"); try{ const r = fn(); db.exec("COMMIT"); return r; }catch(e){ try{ db.exec("ROLLBACK"); }catch(x){} throw e; } }
  };
}

// a daily copy of the database on the same disk (kept 14 days), on top of the host's own disk snapshots
function dailyBackup(db, dir, keep = 14){
  const bdir = path.join(dir, "backups");
  fs.mkdirSync(bdir, { recursive: true });
  const day = new Date().toISOString().slice(0, 10);
  const target = path.join(bdir, `plantkeep-${day}.db`);
  if(!fs.existsSync(target)){
    const tmp = target + ".tmp";
    try{ fs.rmSync(tmp, { force: true }); }catch(e){}
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    fs.renameSync(tmp, target);
  }
  const files = fs.readdirSync(bdir).filter(f => /^plantkeep-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
  for(const f of files.slice(0, Math.max(0, files.length - keep))){ fs.rmSync(path.join(bdir, f), { force: true }); fs.rmSync(path.join(bdir, f + ".offsite"), { force: true }); }
  return target;
}

module.exports = { openDb, q, dailyBackup };
