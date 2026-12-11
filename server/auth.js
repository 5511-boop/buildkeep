"use strict";
// Passwords, sign-in sessions and one-time setup/reset links.
const crypto = require("node:crypto");

const SESSION_DAYS = 30;
const LINK_DAYS = { setup: 7, reset: 2 };

const now = () => new Date().toISOString();
const addDays = d => new Date(Date.now() + d * 86400000).toISOString();
const newId = () => crypto.randomBytes(12).toString("base64url");
const newToken = () => crypto.randomBytes(32).toString("base64url");
const hashToken = t => crypto.createHash("sha256").update(String(t)).digest("hex");

// scrypt with a random salt per password; the stored value says which settings made it.
// The work runs off the main thread (about 50 ms each), so sign-ins don't hold up everyone else's requests.
const scrypt = require("node:util").promisify(crypto.scrypt);
async function hashPassword(pw){
  const salt = crypto.randomBytes(16);
  const N = 16384, r = 8, p = 1;
  const key = await scrypt(String(pw).normalize("NFKC"), salt, 64, { N, r, p, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${N}$${r}$${p}$${salt.toString("base64")}$${key.toString("base64")}`;
}
async function verifyPassword(pw, stored){
  try{
    const [alg, N, r, p, salt, key] = String(stored || "").split("$");
    if(alg !== "scrypt" || !salt || !key) return false;
    const want = Buffer.from(key, "base64");
    if(!want.length) return false;
    const got = await scrypt(String(pw).normalize("NFKC"), Buffer.from(salt, "base64"), want.length, { N: Number(N), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  }catch(e){ return false; }
}
// checked on the server so a weak password can't slip past the page
function passwordProblem(pw){
  pw = String(pw || "");
  if(pw.length < 10) return "Use at least 10 characters.";
  if(pw.length > 200) return "That password is too long.";
  if(/^(.)\1+$/.test(pw)) return "Use a mix of characters, not one repeated.";
  if(/^(password|1234567890|qwertyuiop|buildkeep|plantkeep|fixflow)/i.test(pw)) return "That password is too easy to guess.";
  return "";
}

// The account a person works in when they sign in: an active one they used most recently (a paused one only if that's all
// they have), or null if they belong to none (the BuildKeep owner, say).
function pickAccount(Q, userId){
  const m = Q.get(`SELECT m.company_id FROM memberships m JOIN companies c ON c.id = m.company_id WHERE m.user_id = ?
    ORDER BY c.status = 'active' DESC, m.last_login IS NULL, m.last_login DESC, m.created_at DESC LIMIT 1`, userId);
  return m ? m.company_id : null;
}

function sessions(Q){
  // Each sign-in works in one account at a time (sessions.company_id). Its role, locations and pay come from the person's
  // membership there, so every permission check reads me.role, me.sites, me.pay_rate and me.company_id as before.
  const LOOKUP = `SELECT s.token_hash, s.expires_at, s.company_id AS session_company, u.id AS user_id, u.email, u.name, u.is_super, u.disabled,
      m.company_id, m.role, m.sites, m.pay_rate,
      c.name AS company_name, c.status AS company_status, c.ai_mode, c.ai_allowed, c.ai_allowance, c.labor_rate, c.max_sites, c.trial_until
    FROM sessions s JOIN users u ON u.id = s.user_id
      LEFT JOIN memberships m ON m.user_id = u.id AND m.company_id = s.company_id
      LEFT JOIN companies c ON c.id = m.company_id
    WHERE s.token_hash = ?`;
  return {
    // days: how long the sign-in lasts (a live demo's lasts one day)
    create(userId, days = SESSION_DAYS){
      const token = newToken(), cid = pickAccount(Q, userId);
      Q.run("INSERT INTO sessions(token_hash, user_id, created_at, expires_at, company_id) VALUES (?, ?, ?, ?, ?)", hashToken(token), userId, now(), addDays(days), cid);
      Q.run("UPDATE users SET last_login = ? WHERE id = ?", now(), userId);
      if(cid) Q.run("UPDATE memberships SET last_login = ? WHERE user_id = ? AND company_id = ?", now(), userId, cid);
      return token;
    },
    // who is signed in with this cookie, with the account they're working in, or null
    lookup(token){
      if(!token || token.length > 200) return null;
      const th = hashToken(token);
      let row = Q.get(LOOKUP, th);
      if(!row) return null;
      if(row.expires_at < now() || row.disabled){ Q.run("DELETE FROM sessions WHERE token_hash = ?", row.token_hash); return null; }
      // No membership in the account this sign-in was using (they were removed from it, or it was deleted): it moves to another
      // account they belong to, if any. Nothing of the old account is reachable either way.
      if(!row.company_id){
        const cid = pickAccount(Q, row.user_id);
        if(cid || row.session_company){
          Q.run("UPDATE sessions SET company_id = ? WHERE token_hash = ?", cid, th);
          row = Q.get(LOOKUP, th);
          if(!row) return null;
        }
      }
      return row;
    },
    // works in another account the person belongs to; false if they don't belong to it
    switchTo(tokenHash, userId, companyId){
      if(!Q.get("SELECT 1 AS x FROM memberships WHERE user_id = ? AND company_id = ?", userId, companyId)) return false;
      Q.run("UPDATE sessions SET company_id = ? WHERE token_hash = ?", companyId, tokenHash);
      Q.run("UPDATE memberships SET last_login = ? WHERE user_id = ? AND company_id = ?", now(), userId, companyId);
      return true;
    },
    destroy(token){ if(token) Q.run("DELETE FROM sessions WHERE token_hash = ?", hashToken(token)); },
    destroyAllFor(userId){ Q.run("DELETE FROM sessions WHERE user_id = ?", userId); },
    purge(){ Q.run("DELETE FROM sessions WHERE expires_at < ?", now()); Q.run("DELETE FROM links WHERE expires_at < ?", addDays(-30)); }
  };
}

function links(Q){
  return {
    create(kind, userId){
      const token = newToken();
      Q.run("UPDATE links SET used_at = ? WHERE user_id = ? AND used_at IS NULL", now(), userId);   // one live link per person
      Q.run("INSERT INTO links(token_hash, kind, user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)", hashToken(token), kind, userId, now(), addDays(LINK_DAYS[kind] || 2));
      return token;
    },
    peek(token){
      if(!token || token.length > 200) return null;
      // the account named on the page: the one they were added to most recently (what the link was made for)
      const row = Q.get(`SELECT l.token_hash, l.kind, l.expires_at, l.used_at, u.id AS user_id, u.email, u.name, u.pw_hash, u.disabled,
          (SELECT c.name FROM memberships m JOIN companies c ON c.id = m.company_id WHERE m.user_id = u.id ORDER BY m.created_at DESC LIMIT 1) AS company_name
        FROM links l JOIN users u ON u.id = l.user_id WHERE l.token_hash = ?`, hashToken(token));
      if(!row || row.used_at || row.expires_at < now() || row.disabled) return null;
      return row;
    },
    // marks the link used; false if it was already used (two tries at once with the same link: only one wins)
    use(token){ return Q.run("UPDATE links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL", now(), hashToken(token)).changes > 0; }
  };
}

module.exports = { newId, newToken, hashToken, hashPassword, verifyPassword, passwordProblem, sessions, links, pickAccount, now, addDays };
