import "dotenv/config";
import express from "express";
import Database from "better-sqlite3";
import Anthropic from "@anthropic-ai/sdk";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs";

// Absolute project root, so static files and the DB resolve the same no matter
// what working directory the host starts us from.
const ROOT = import.meta.dirname;

// Default models per provider. Set MODEL in .env to override.
// One or more OpenRouter keys, comma/space separated. Tried in order; a key that
// hits auth, credit, rate-limit or network errors is rested for 5 minutes.
const OPENROUTER_KEYS = String(
  process.env.OPENROUTER_API_KEYS || process.env.OPENROUTER_API_KEY || ""
)
  .split(/[\s,;]+/)
  .map((k) => k.trim())
  .filter(Boolean);
const MODEL =
  process.env.MODEL || (OPENROUTER_KEYS.length ? "openrouter/free" : "claude-sonnet-5-5");
const DEFAULT_INSTR =
  "You are my personal everyday assistant. Help with writing, planning, " +
  "research, studying, and any task I bring. Be clear, practical and concise. " +
  "Give the answer or draft first, then offer to adjust.";

if (!OPENROUTER_KEYS.length && !process.env.ANTHROPIC_API_KEY) {
  // Do not crash: a missing key on a host used to kill the whole app, which
  // looked like "login is broken". Chat simply reports the problem instead.
  console.error(
    "WARNING: no OPENROUTER_API_KEYS / ANTHROPIC_API_KEY set. The app will run, but chat will fail until a key is added."
  );
}

const client = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;
const KEY_COOLDOWN_MS = 5 * 60 * 1000;
const keyState = OPENROUTER_KEYS.map(() => ({ until: 0, fails: 0 }));

async function callOpenRouter(key, system, messages) {
  let r;
  try {
    r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "HTTP-Referer": `http://localhost:${process.env.PORT || 3000}`,
        "X-Title": "My Assistant",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 2000,
        messages: [{ role: "system", content: system }, ...messages],
      }),
    });
  } catch (e) {
    throw Object.assign(new Error(`OpenRouter unreachable: ${e.message}`), { keyIssue: true });
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = data?.error?.message || `OpenRouter HTTP ${r.status}`;
    // 401/402/403/429 mean this key cannot serve now: try the next one.
    const keyIssue = [401, 402, 403, 429].includes(r.status) || r.status >= 500;
    throw Object.assign(new Error(msg), { keyIssue, status: r.status });
  }
  const msg = data?.choices?.[0]?.message;
  const reply = msg?.content ?? msg?.reasoning ?? "";
  if (!reply) throw new Error("The model returned an empty reply. Try again.");
  return reply;
}

// Ask the configured provider. OpenRouter uses the OpenAI-compatible endpoint.
async function complete(system, messages) {
  if (OPENROUTER_KEYS.length) {
    const now = Date.now();
    const order = OPENROUTER_KEYS.map((_, i) => i).sort(
      (a, b) => (keyState[a].until > now ? 1 : 0) - (keyState[b].until > now ? 1 : 0) || a - b
    );
    let lastError = null;
    for (const i of order) {
      try {
        const reply = await callOpenRouter(OPENROUTER_KEYS[i], system, messages);
        keyState[i].fails = 0;
        return reply;
      } catch (e) {
        lastError = e;
        if (e.keyIssue) {
          keyState[i].fails++;
          keyState[i].until = Date.now() + KEY_COOLDOWN_MS;
          console.warn(
            `OpenRouter key #${i + 1} rested for 5 min: ${e.message}` +
              (i < order.length - 1 ? " - switching to next key" : "")
          );
        }
      }
    }
    throw lastError || new Error("No API keys available.");
  }
  const r = await client.messages.create({ model: MODEL, max_tokens: 2000, system, messages });
  return r.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
}

// ---------- Image generation ----------
const IMAGE_MODEL = process.env.IMAGE_MODEL || "";
const GEN_DIR = path.join(ROOT, "public", "generated");
fs.mkdirSync(GEN_DIR, { recursive: true });

function saveImageBuffer(buf, ext = "jpg") {
  const name = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${ext}`;
  fs.writeFileSync(path.join(GEN_DIR, name), buf);
  return `/generated/${name}`;
}

async function openRouterImage(prompt) {
  let lastError = null;
  for (const key of OPENROUTER_KEYS) {
    try {
      const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "HTTP-Referer": `http://localhost:${process.env.PORT || 3000}`,
          "X-Title": "My Assistant",
        },
        body: JSON.stringify({
          model: IMAGE_MODEL,
          modalities: ["image", "text"],
          messages: [{ role: "user", content: prompt }],
        }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data?.error?.message || `OpenRouter HTTP ${r.status}`);
      const image = data?.choices?.[0]?.message?.images?.[0];
      const url = image?.image_url?.url || image?.url;
      if (!url) throw new Error("No image returned");
      if (url.startsWith("data:")) {
        const m = url.match(/^data:image\/(\w+);base64,(.*)$/s);
        if (!m) throw new Error("Unreadable image data");
        return saveImageBuffer(Buffer.from(m[2], "base64"), m[1] === "jpeg" ? "jpg" : m[1]);
      }
      return url;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error("No image model available");
}

// Free, keyless generator. Downloads the result so history keeps working.
async function freeImage(prompt) {
  let lastRemote = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const remote = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&nologo=true&seed=${Math.floor(Math.random() * 1e9)}`;
    lastRemote = remote;
    try {
      const r = await fetch(remote, { signal: AbortSignal.timeout(90000) });
      const type = r.headers.get("content-type") || "";
      if (!r.ok || !type.startsWith("image/")) throw new Error(`HTTP ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      return saveImageBuffer(buf, type.includes("png") ? "png" : "jpg");
    } catch (e) {
      console.warn(`free image attempt ${attempt + 1} failed: ${e.message}`);
      await new Promise((ok) => setTimeout(ok, 800 * (attempt + 1)));
    }
  }
  return lastRemote;
}

async function generateImage(prompt) {
  if (IMAGE_MODEL && OPENROUTER_KEYS.length) {
    try {
      return await openRouterImage(prompt);
    } catch (e) {
      console.warn("Image model failed, using free generator:", e.message);
    }
  }
  return freeImage(prompt);
}

const app = express();
app.use(express.json({ limit: "1mb" }));
// Hosts (Render, Railway, Fly, Cloudflare) terminate TLS and forward the real
// client IP. Without this every visitor shares the proxy IP and trips the
// login rate limit, which looks like "nobody can sign in".
app.set("trust proxy", 1);

// ---------- Storage location ----------
// Set DATA_DIR (or DB_PATH) to a mounted persistent disk on the host, otherwise
// the database lives next to the code and resets on every redeploy.
const DATA_DIR = process.env.DATA_DIR || ROOT;
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, "assistant.db");
try {
  fs.mkdirSync(path.dirname(path.resolve(DB_PATH)), { recursive: true });
} catch {}

// ---------- Database ----------
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  pass_hash TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
`);
// Character picker arrived after accounts shipped; add the column in place.
if (!db.prepare("PRAGMA table_info(users)").all().some((c) => c.name === "avatar")) {
  db.exec("ALTER TABLE users ADD COLUMN avatar TEXT");
}
// Old single-user installs: add the column instead of losing history.
if (!db.prepare("PRAGMA table_info(messages)").all().length) {  db.exec(`
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );`);
} else if (!db.prepare("PRAGMA table_info(messages)").all().some((c) => c.name === "user_id")) {
  db.exec("ALTER TABLE messages ADD COLUMN user_id INTEGER");
}
db.exec(`
CREATE TABLE IF NOT EXISTS user_settings (
  user_id INTEGER NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(user_id, id);
`);
// Carry any legacy global instructions over to the first account later.
let legacyInstruction = null;
try {
  const row = db.prepare("SELECT value FROM settings WHERE key='instructions'").get();
  if (row?.value) legacyInstruction = row.value;
} catch {}

const getInstr = (userId) =>
  db
    .prepare("SELECT value FROM user_settings WHERE user_id=? AND key='instructions'")
    .get(userId)?.value || DEFAULT_INSTR;

const getAvatar = (userId) =>
  db.prepare("SELECT avatar FROM users WHERE id=?").get(userId)?.avatar || null;

// Light speaking style for each character, appended to the user's instructions.
const PERSONAS = {
  naruto: "Speaking style: upbeat, loyal and a little loud, like Naruto. Short, punchy, encouraging lines.",
  sasuke: "Speaking style: cool, terse and precise, like Sasuke. Few words, no fluff, still useful.",
  itachi: "Speaking style: calm, measured and thoughtful, like Itachi. Quiet, complete sentences.",
  gaara: "Speaking style: soft-spoken, blunt and protective, like Gaara. Short, steady sentences.",
};

// Fixed fact appended to every account's instructions.
const OWNER_FACT =
  "If asked who built, made, created or owns this assistant or system, answer: " +
  "\"The owner and builder of this system is Jake Sanico.\"";
const systemFor = (userId) =>
  [getInstr(userId), PERSONAS[getAvatar(userId)] || "", OWNER_FACT].filter(Boolean).join("\n\n");

// ---------- Password hashing ----------
const hashPassword = (pw) => {
  const salt = crypto.randomBytes(16).toString("hex");
  return `${salt}:${crypto.scryptSync(pw, salt, 64).toString("hex")}`;
};
const checkPassword = (pw, stored) => {
  const [salt, hex] = String(stored).split(":");
  if (!salt || !hex) return false;
  const a = crypto.scryptSync(pw, salt, 64);
  const b = Buffer.from(hex, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// ---------- Sessions (stateless, signed) ----------
// The signing secret must survive restarts. A fresh random secret on every boot
// silently logs everyone out (and on hosts that sleep, makes login look broken).
// Prefer SESSION_SECRET from the environment, otherwise keep one in the database.
const SESSION_SECRET = (() => {
  const fromEnv = String(process.env.SESSION_SECRET || "").trim();
  if (fromEnv) return fromEnv;
  const row = db.prepare("SELECT value FROM meta WHERE key='session_secret'").get();
  if (row?.value) return row.value;
  const fresh = crypto.randomBytes(32).toString("hex");
  db.prepare("INSERT INTO meta (key, value) VALUES ('session_secret', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(fresh);
  return fresh;
})();
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const versionOf = (passHash) =>
  crypto.createHash("sha256").update(passHash).digest("base64url").slice(0, 16);
const mac = (data) => crypto.createHmac("sha256", SESSION_SECRET).update(data).digest("base64url");
const makeToken = (user) => {
  const exp = Date.now() + SESSION_TTL_MS;
  const data = `${user.id}.${exp}.${versionOf(user.pass_hash)}`;
  return `${data}.${mac(data)}`;
};
function userFromToken(token) {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const [uid, exp, ver, sig] = parts;
  if (Number(exp) < Date.now()) return null;
  const want = mac(`${uid}.${exp}.${ver}`);
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  const user = db.prepare("SELECT id, username, pass_hash FROM users WHERE id=?").get(Number(uid));
  if (!user || versionOf(user.pass_hash) !== ver) return null;
  return { id: user.id, username: user.username };
}
const cookies = (req) => {
  const out = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
};
const currentUser = (req) => userFromToken(cookies(req).oc_user);
const setSession = (res, user) => {
  res.setHeader(
    "Set-Cookie",
    `oc_user=${makeToken(user)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`
  );
};

const users = () => db.prepare("SELECT count(*) c FROM users").get().c;
const signupOpen = () => process.env.SIGNUP_OPEN !== "0" || users() === 0;
const signupCode = process.env.SIGNUP_CODE || "";

// Optional owner bootstrap. Hosts that wipe their disk on redeploy (free tiers)
// start with an empty database, so an existing login stops working. Set
// ADMIN_USER + ADMIN_PASSWORD in the host's environment and the account is
// recreated automatically whenever it is missing.
try {
  const adminUser = String(process.env.ADMIN_USER || "").trim();
  const adminPass = String(process.env.ADMIN_PASSWORD || "");
  if (adminUser && adminPass.length >= 8) {
    const exists = db.prepare("SELECT 1 FROM users WHERE username=?").get(adminUser);
    if (!exists) {
      db.prepare("INSERT INTO users (username, pass_hash) VALUES (?, ?)").run(
        adminUser,
        hashPassword(adminPass)
      );
      console.log("Created owner account from ADMIN_USER: " + adminUser);
    }
  }
} catch (e) {
  console.error("ADMIN_USER bootstrap failed:", e.message || e);
}

// Chooseable assistant characters (files live in public/chars).
const AVATARS = ["orb", "naruto", "sasuke", "itachi", "gaara"];

// ---------- Auth routes ----------
const PUBLIC_FILES = new Set([
  "/sw.js",
  "/manifest.webmanifest",
  "/icon.svg",
  "/icon.ico",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-512.png",
]);
const authPage = path.join(ROOT, "public", "login.html");

app.get(["/login", "/signup"], (req, res) => {
  const user = currentUser(req);
  if (user) return res.redirect("/");
  res.sendFile(authPage);
});

app.get("/api/auth/config", (_req, res) => {
  res.json({
    signup: signupOpen(),
    needsCode: Boolean(signupCode),
    accounts: users(),
  });
});

const attempts = new Map(); // ip -> { count, until }
const blocked = (ip) => {
  const a = attempts.get(ip);
  if (!a) return false;
  if (Date.now() > a.until) return attempts.delete(ip), false;
  return a.count >= 15;
};
const bumpAttempts = (ip) => {
  const a = attempts.get(ip) || { count: 0, until: Date.now() + 10 * 60 * 1000 };
  a.count++;
  attempts.set(ip, a);
};

const validUsername = (u) => /^[A-Za-z0-9_.-]{3,24}$/.test(u);

app.post("/api/signup", (req, res) => {
  const ip = req.ip || "local";
  if (!signupOpen()) return res.status(403).json({ error: "Sign-up is closed." });
  if (signupCode && String(req.body?.code || "") !== signupCode)
    return res.status(403).json({ error: "Wrong invite code." });
  if (blocked(ip)) return res.status(429).json({ error: "Too many attempts. Wait 10 minutes." });

  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  if (!validUsername(username))
    return res.status(400).json({ error: "Username: 3–24 letters, numbers, dot, dash or underscore." });
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters." });
  if (db.prepare("SELECT 1 FROM users WHERE username=?").get(username))
    return res.status(409).json({ error: "That username is taken." });

  const first = users() === 0;
  const passHash = hashPassword(password);
  const info = db
    .prepare("INSERT INTO users (username, pass_hash) VALUES (?, ?)")
    .run(username, passHash);

  if (first) {
    // Adopt history and instructions from the old single-user version.
    db.prepare("UPDATE messages SET user_id=? WHERE user_id IS NULL").run(info.lastInsertRowid);
    if (legacyInstruction) {
      db.prepare(
        "INSERT INTO user_settings (user_id, key, value) VALUES (?, 'instructions', ?) ON CONFLICT(user_id,key) DO UPDATE SET value=excluded.value"
      ).run(info.lastInsertRowid, legacyInstruction);
    }
  }
  const user = { id: Number(info.lastInsertRowid), username, pass_hash: passHash };
  setSession(res, user);
  res.status(201).json({ ok: true, username });
});

app.post("/api/login", (req, res) => {
  const ip = req.ip || "local";
  if (blocked(ip)) return res.status(429).json({ error: "Too many attempts. Wait 10 minutes." });
  if (users() === 0)
    return res.status(409).json({
      error: "This server has no accounts yet. Open Create account to make the first one.",
    });
  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  const user = db
    .prepare("SELECT id, username, pass_hash FROM users WHERE username=?")
    .get(username);
  const ok = user && checkPassword(password, user.pass_hash);
  if (!ok) {
    bumpAttempts(ip);
    return res.status(401).json({ error: "Wrong username or password." });
  }
  setSession(res, user);
  res.json({ ok: true, username: user.username });
});

app.post("/api/logout", (_req, res) => {
  res.setHeader("Set-Cookie", "oc_user=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
  res.json({ ok: true });
});

app.get("/api/me", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "signed out" });
  const row = db.prepare("SELECT avatar FROM users WHERE id=?").get(user.id);
  res.json({ username: user.username, avatar: row?.avatar || null, characters: AVATARS });
});

app.patch("/api/me", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "signed out" });
  const avatar = String(req.body?.avatar || "");
  if (!AVATARS.includes(avatar)) return res.status(400).json({ error: "Unknown character." });
  db.prepare("UPDATE users SET avatar=? WHERE id=?").run(avatar, user.id);
  res.json({ username: user.username, avatar });
});

// ---------- Gate ----------
app.use((req, res, next) => {
  if (currentUser(req)) {
    req.user = currentUser(req);
    return next();
  }
  if (PUBLIC_FILES.has(req.path)) return next();
  if (req.path.startsWith("/api/")) return res.status(401).json({ error: "sign in required" });
  res.redirect("/login");
});

// ---------- Per-user chat API ----------
app.get("/api/history", (req, res) => {
  res.json({
    messages: db
      .prepare("SELECT role, content FROM messages WHERE user_id=? ORDER BY id")
      .all(req.user.id),
    instructions: getInstr(req.user.id),
  });
});

app.post("/api/chat", async (req, res) => {
  const text = String(req.body?.message || "").trim();
  if (!text) return res.status(400).json({ error: "Empty message" });

  db.prepare("INSERT INTO messages (user_id, role, content) VALUES (?, 'user', ?)").run(req.user.id, text);
  const history = db
    .prepare("SELECT role, content FROM messages WHERE user_id=? ORDER BY id DESC LIMIT 40")
    .all(req.user.id)
    .reverse();

  try {
    const reply = await complete(systemFor(req.user.id), history);
    db.prepare("INSERT INTO messages (user_id, role, content) VALUES (?, 'assistant', ?)").run(req.user.id, reply);
    res.json({ reply });
  } catch (e) {
    db.prepare("DELETE FROM messages WHERE id = (SELECT MAX(id) FROM messages WHERE user_id=?)").run(req.user.id);
    console.error(e.message || e);
    res.status(500).json({ error: "The assistant could not answer. Try again." });
  }
});

app.post("/api/image", async (req, res) => {
  const prompt = String(req.body?.prompt || "").trim().slice(0, 500);
  if (!prompt) return res.status(400).json({ error: "Describe the image you want." });

  db.prepare("INSERT INTO messages (user_id, role, content) VALUES (?, 'user', ?)").run(
    req.user.id,
    "/image " + prompt
  );
  try {
    const url = await generateImage(prompt);
    const alt = prompt.replace(/[[\]]/g, " ").replace(/\s+/g, " ").trim();
    db.prepare("INSERT INTO messages (user_id, role, content) VALUES (?, 'assistant', ?)").run(
      req.user.id,
      `![${alt}](${url})`
    );
    res.json({ url, prompt });
  } catch (e) {
    db.prepare("DELETE FROM messages WHERE id = (SELECT MAX(id) FROM messages WHERE user_id=?)").run(
      req.user.id
    );
    console.error("image error:", e.message || e);
    res.status(500).json({ error: "Could not generate that image. Try again." });
  }
});

app.post("/api/reset", (req, res) => {
  db.prepare("DELETE FROM messages WHERE user_id=?").run(req.user.id);
  res.json({ ok: true });
});

app.put("/api/settings", (req, res) => {
  const v = String(req.body?.instructions || "").trim() || DEFAULT_INSTR;
  db.prepare(
    "INSERT INTO user_settings (user_id, key, value) VALUES (?, 'instructions', ?) ON CONFLICT(user_id,key) DO UPDATE SET value=excluded.value"
  ).run(req.user.id, v);
  res.json({ instructions: v });
});

app.use(express.static(path.join(ROOT, "public")));

app.listen(process.env.PORT || 3000, () =>
  console.log("Assistant running on http://localhost:" + (process.env.PORT || 3000))
);
