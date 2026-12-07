import "dotenv/config";
import express from "express";
import Anthropic from "@anthropic-ai/sdk";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs";

// Absolute project root, so static files and the DB resolve the same no matter
// what working directory the host starts us from.
const ROOT = import.meta.dirname;

// SQLite driver. better-sqlite3 is preferred, but on a brand-new Node release
// it may not have a prebuilt binary and `npm install` cannot compile it. In that
// case fall back to the built-in node:sqlite (Node 22.5+) instead of leaving the
// whole assistant unable to start.
let Database;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch (e) {
  const { DatabaseSync } = await import("node:sqlite");
  Database = DatabaseSync;
  console.warn("better-sqlite3 unavailable, using node:sqlite (" + (e.message || e) + ")");
}

// ---------- AI providers ----------
// One or more OpenRouter keys, comma/space separated. Tried in order. Keys are
// only rested after an auth/credit error, never just because one free model was
// rate limited (that used to silence every user for five minutes).
const OPENROUTER_KEYS = String(
  process.env.OPENROUTER_API_KEYS || process.env.OPENROUTER_API_KEY || ""
)
  .split(/[\s,;]+/)
  .map((k) => k.trim())
  .filter(Boolean);
const OPENROUTER_BASE = (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/+$/, "");
const KEY_COOLDOWN_MS = 5 * 60 * 1000; // invalid / unpaid key
const RATE_COOLDOWN_MS = 15 * 1000; // temporary rate limit
const AI_TIMEOUT_MS = Math.max(5000, Number(process.env.AI_TIMEOUT_MS || 60000));

// Configured model first, then free fallbacks. A model id that vanished, is
// blocked by an account data policy or returns nothing is skipped instead of
// leaving the user with no answer. Override with OPENROUTER_MODELS.
const OPENROUTER_MODEL = process.env.MODEL || "openrouter/free";
const extraModels = String(process.env.OPENROUTER_MODELS || "")
  .split(/[\s,;]+/)
  .map((m) => m.trim())
  .filter(Boolean);
const OPENROUTER_MODELS = [
  ...new Set([
    OPENROUTER_MODEL,
    ...extraModels,
    "google/gemma-4-31b-it:free",
    "nvidia/nemotron-3-ultra-550b-a55b:free",
  ]),
].slice(0, 5);

// Anthropic uses its own model ids; never pass an OpenRouter id like
// openrouter/free to the Anthropic API.
const ANTHROPIC_MODEL =
  process.env.ANTHROPIC_MODEL ||
  (/^claude/i.test(process.env.MODEL || "") ? process.env.MODEL : "claude-sonnet-4-5");

// Keyless last-resort provider so the assistant still answers when every
// configured key is missing, unpaid or rate limited. Set ASSISTANT_FALLBACK=0
// to disable.
const FALLBACK_ON = process.env.ASSISTANT_FALLBACK !== "0";
const POLLINATIONS_URL =
  process.env.POLLINATIONS_TEXT_URL || "https://text.pollinations.ai/openai";
const POLLINATIONS_MODEL = process.env.POLLINATIONS_MODEL || "openai";
const POLLINATIONS_TOKEN = process.env.POLLINATIONS_TOKEN || process.env.POLLINATIONS_API_KEY || "";

const DEFAULT_INSTR =
  "You are my personal everyday assistant. Help with writing, planning, " +
  "research, studying, and any task I bring. Be clear, practical and concise. " +
  "Give the answer or draft first, then offer to adjust.";

if (!OPENROUTER_KEYS.length && !process.env.ANTHROPIC_API_KEY) {
  console.warn(
    "No OPENROUTER_API_KEYS / ANTHROPIC_API_KEY set. Chat will use the free fallback provider."
  );
}

const client = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;
const keyState = OPENROUTER_KEYS.map(() => ({ until: 0, fails: 0 }));
let lastChatError = null;

const timed = () => AbortSignal.timeout(AI_TIMEOUT_MS);
const textOf = (msg) => {
  if (typeof msg === "string") return msg.trim();
  if (Array.isArray(msg)) {
    return msg.map((p) => (typeof p === "string" ? p : p?.text || "")).join("").trim();
  }
  return "";
};

async function callOpenRouter(key, model, system, messages) {
  let r;
  try {
    r = await fetch(`${OPENROUTER_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "HTTP-Referer": process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`,
        "X-Title": "My Assistant",
      },
      body: JSON.stringify({
        model,
        max_tokens: 2000,
        messages: [{ role: "system", content: system }, ...messages],
      }),
      signal: timed(),
    });
  } catch (e) {
    throw Object.assign(new Error(`OpenRouter unreachable: ${e.message}`), { retryKey: true });
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = data?.error?.message || `OpenRouter HTTP ${r.status}`;
    throw Object.assign(new Error(msg), {
      status: r.status,
      // The key itself is the problem: try the next key.
      retryKey: [401, 402, 403].includes(r.status),
      // The model is the problem (unknown, no endpoint, blocked): next model.
      retryModel: [400, 404, 422].includes(r.status),
    });
  }
  const msg = data?.choices?.[0]?.message;
  const reply = textOf(msg?.content) || textOf(msg?.reasoning);
  if (!reply) throw Object.assign(new Error("OpenRouter returned an empty reply"), { retryModel: true });
  return reply;
}

async function openRouterReply(system, messages) {
  if (!OPENROUTER_KEYS.length) return null;
  for (const model of OPENROUTER_MODELS) {
    const now = Date.now();
    // Resting keys go last, but are still attempted: never refuse every request
    // just because the cooldown list is full.
    const order = OPENROUTER_KEYS.map((_, i) => i).sort(
      (a, b) => (keyState[a].until > now ? 1 : 0) - (keyState[b].until > now ? 1 : 0) || a - b
    );
    let modelError = null;
    for (const i of order) {
      try {
        const reply = await callOpenRouter(OPENROUTER_KEYS[i], model, system, messages);
        keyState[i].until = 0;
        keyState[i].fails = 0;
        return reply;
      } catch (e) {
        modelError = e;
        if (e.retryKey) {
          keyState[i].fails++;
          keyState[i].until = Date.now() + KEY_COOLDOWN_MS;
          console.warn(`OpenRouter key #${i + 1} rested: ${e.message}`);
        } else if (e.status === 429 || e.status >= 500) {
          keyState[i].until = Date.now() + RATE_COOLDOWN_MS;
        }
        if (e.retryModel) break; // another key will hit the same model error
      }
    }
    if (modelError) console.warn(`OpenRouter model ${model} failed: ${modelError.message}`);
  }
  throw new Error(`No OpenRouter model answered (${OPENROUTER_MODELS.join(", ")}).`);
}

async function anthropicReply(system, messages) {
  const r = await client.messages.create(
    { model: ANTHROPIC_MODEL, max_tokens: 2000, system, messages },
    { signal: timed() }
  );
  const reply = r.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
  if (!reply) throw new Error("Anthropic returned an empty reply");
  return reply;
}

// Free, keyless OpenAI-compatible endpoint (same provider the image generator
// uses). This is what keeps the assistant answering when no paid key is usable.
async function pollinationsReply(system, messages) {
  const r = await fetch(POLLINATIONS_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(POLLINATIONS_TOKEN ? { Authorization: `Bearer ${POLLINATIONS_TOKEN}` } : {}),
    },
    body: JSON.stringify({
      model: POLLINATIONS_MODEL,
      messages: [{ role: "system", content: system }, ...messages],
    }),
    signal: timed(),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new Error(data?.error?.message || data?.error || `Fallback HTTP ${r.status}`);
  }
  const reply = textOf(data?.choices?.[0]?.message?.content);
  if (!reply) throw new Error("Fallback returned an empty reply");
  return reply;
}

// Ask the configured provider, falling through until one of them answers.
async function complete(system, messages) {
  const failures = [];

  if (client) {
    try {
      return await anthropicReply(system, messages);
    } catch (e) {
      failures.push(`Anthropic: ${e.message}`);
    }
  }

  if (OPENROUTER_KEYS.length) {
    try {
      return await openRouterReply(system, messages);
    } catch (e) {
      failures.push(`OpenRouter: ${e.message}`);
    }
  }

  if (FALLBACK_ON) {
    try {
      return await pollinationsReply(system, messages);
    } catch (e) {
      failures.push(`Free fallback: ${e.message}`);
    }
  }

  const err = new Error(
    failures.length ? failures.join(" | ") : "No AI provider is configured on this server."
  );
  err.chatCode = "no_provider";
  throw err;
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
if (typeof db.pragma === "function") db.pragma("journal_mode = WAL");
else db.exec("PRAGMA journal_mode = WAL");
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

-- Sessions: one active conversation per user, older ones are archived.
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT 'New chat',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  archived_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_id, archived_at, updated_at);
`);

// Add the conversation link to older databases and adopt existing messages so
// nobody loses the chat they already had.
if (!db.prepare("PRAGMA table_info(messages)").all().some((c) => c.name === "conversation_id")) {
  db.exec("ALTER TABLE messages ADD COLUMN conversation_id INTEGER");
}
db.exec("CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, id)");

const titleOf = (text) => {
  const clean = String(text || "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "image")
    .replace(/\s+/g, " ")
    .trim();
  return clean ? clean.slice(0, 60) : "New chat";
};

try {
  const orphans = db
    .prepare("SELECT DISTINCT user_id FROM messages WHERE conversation_id IS NULL AND user_id IS NOT NULL")
    .all();
  for (const { user_id } of orphans) {
    const first = db
      .prepare("SELECT content FROM messages WHERE user_id=? AND conversation_id IS NULL AND role='user' ORDER BY id LIMIT 1")
      .get(user_id);
    const info = db
      .prepare("INSERT INTO conversations (user_id, title) VALUES (?, ?)")
      .run(user_id, titleOf(first?.content));
    db.prepare("UPDATE messages SET conversation_id=? WHERE user_id=? AND conversation_id IS NULL").run(
      info.lastInsertRowid,
      user_id
    );
  }
} catch (e) {
  console.error("conversation backfill failed:", e.message || e);
}

// The one unarchived conversation for a user, created on first use.
function findActiveConversation(userId) {
  return db
    .prepare("SELECT id, title FROM conversations WHERE user_id=? AND archived_at IS NULL ORDER BY id DESC LIMIT 1")
    .get(userId);
}
function activeConversation(userId) {
  let row = findActiveConversation(userId);
  if (!row) {
    const info = db.prepare("INSERT INTO conversations (user_id) VALUES (?)").run(userId);
    row = { id: Number(info.lastInsertRowid), title: "New chat" };
  }
  return row;
}

// Archive whatever is active (only if it has messages) and start a fresh one.
function startNewSession(userId) {
  const current = activeConversation(userId);
  const count = db.prepare("SELECT count(*) c FROM messages WHERE conversation_id=?").get(current.id).c;
  if (count === 0) return { archived: null, conversation: current.id };
  db.prepare("UPDATE conversations SET archived_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=?").run(current.id);
  const info = db.prepare("INSERT INTO conversations (user_id) VALUES (?)").run(userId);
  return { archived: current.id, conversation: Number(info.lastInsertRowid) };
}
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

// Language handling. "auto" (the default) makes the assistant answer in the
// language of the user's latest message and follow them when they switch.
// Set ASSISTANT_LANGUAGE to a language name to force one (e.g. Filipino).
const ASSISTANT_LANGUAGE = String(process.env.ASSISTANT_LANGUAGE || "auto").trim();
const AUTO_LANGUAGE_RULE =
  "Language rule (highest priority): always reply in the language of the user's most recent " +
  "message, whatever it is — English, Filipino/Tagalog, Cebuano, Spanish, Chinese, Japanese, " +
  "Korean, Arabic, Hindi, Russian, French, German, Portuguese, Indonesian, Vietnamese, Thai, " +
  "or any other language or script. Detect it from the message itself, follow the user if they " +
  "switch languages mid-conversation, and never translate into English unless the user asks. " +
  "Keep code, names, commands and technical terms unchanged. This rule overrides any earlier " +
  "instruction to use one fixed language, unless the user explicitly asks for a translation.";
const LANGUAGE_RULE = !ASSISTANT_LANGUAGE || /^auto$/i.test(ASSISTANT_LANGUAGE)
  ? AUTO_LANGUAGE_RULE
  : `Language rule (highest priority): always reply in ${ASSISTANT_LANGUAGE}, unless the user explicitly asks for another language or a translation.`;

const systemFor = (userId) =>
  [getInstr(userId), PERSONAS[getAvatar(userId)] || "", OWNER_FACT, LANGUAGE_RULE]
    .filter(Boolean)
    .join("\n\n");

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

// Diagnostics for the owner: why chat failed, which providers are configured.
// No secret values are returned.
app.get("/api/health", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "signed out" });
  res.json({
    ok: Boolean(client || OPENROUTER_KEYS.length || FALLBACK_ON),
    providers: {
      anthropic: Boolean(client),
      anthropicModel: client ? ANTHROPIC_MODEL : null,
      openrouterKeys: OPENROUTER_KEYS.length,
      openrouterModels: OPENROUTER_MODELS,
      freeFallback: FALLBACK_ON,
    },
    lastChatError,
    time: new Date().toISOString(),
  });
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
  const wantId = Number(req.query.conversation || 0);
  let convo;
  let archived = false;
  if (wantId) {
    convo = db
      .prepare("SELECT id, title, archived_at FROM conversations WHERE id=? AND user_id=?")
      .get(wantId, req.user.id);
    if (!convo) return res.status(404).json({ error: "Conversation not found." });
    archived = Boolean(convo.archived_at);
  } else {
    convo = activeConversation(req.user.id);
  }
  res.json({
    messages: db
      .prepare("SELECT role, content FROM messages WHERE user_id=? AND conversation_id=? ORDER BY id")
      .all(req.user.id, convo.id),
    instructions: getInstr(req.user.id),
    conversation: { id: convo.id, title: convo.title, archived },
  });
});

// Archive the current chat and start a clean session.
app.post(["/api/new-session", "/api/reset"], (req, res) => {
  const r = startNewSession(req.user.id);
  res.json({ ok: true, ...r });
});

// List archived sessions, newest first.
app.get("/api/archive", (req, res) => {
  const rows = db
    .prepare(
      `SELECT c.id, c.title, c.created_at, c.archived_at,
        (SELECT COUNT(*) FROM messages m WHERE m.conversation_id=c.id) AS count,
        (SELECT m.content FROM messages m WHERE m.conversation_id=c.id AND m.role='user' ORDER BY m.id LIMIT 1) AS preview
       FROM conversations c
       WHERE c.user_id=? AND c.archived_at IS NOT NULL
       ORDER BY c.archived_at DESC, c.id DESC`
    )
    .all(req.user.id);
  res.json({
    conversations: rows.map((r) => ({
      ...r,
      preview: String(r.preview || "").replace(/\s+/g, " ").slice(0, 120),
    })),
  });
});

// Reopen an archived session as the active chat.
app.post("/api/archive/:id/restore", (req, res) => {
  const id = Number(req.params.id);
  const target = db
    .prepare("SELECT id, archived_at FROM conversations WHERE id=? AND user_id=?")
    .get(id, req.user.id);
  if (!target) return res.status(404).json({ error: "Conversation not found." });
  const current = findActiveConversation(req.user.id);
  if (current && current.id !== id) {
    const count = db.prepare("SELECT count(*) c FROM messages WHERE conversation_id=?").get(current.id).c;
    if (count > 0) {
      db.prepare("UPDATE conversations SET archived_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=?").run(current.id);
    } else {
      db.prepare("DELETE FROM conversations WHERE id=?").run(current.id);
    }
  }
  db.prepare("UPDATE conversations SET archived_at=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?").run(id);
  res.json({ ok: true, conversation: id });
});

// Permanently delete one archived session.
app.delete("/api/archive/:id", (req, res) => {
  const id = Number(req.params.id);
  const convo = db
    .prepare("SELECT id FROM conversations WHERE id=? AND user_id=? AND archived_at IS NOT NULL")
    .get(id, req.user.id);
  if (!convo) return res.status(404).json({ error: "Archived conversation not found." });
  db.prepare("DELETE FROM messages WHERE user_id=? AND conversation_id=?").run(req.user.id, id);
  db.prepare("DELETE FROM conversations WHERE id=?").run(id);
  res.json({ ok: true });
});

app.post("/api/chat", async (req, res) => {
  const text = String(req.body?.message || "").trim();
  if (!text) return res.status(400).json({ error: "Empty message" });

  const convo = activeConversation(req.user.id);
  db.prepare("INSERT INTO messages (user_id, role, content, conversation_id) VALUES (?, 'user', ?, ?)").run(
    req.user.id,
    text,
    convo.id
  );
  db.prepare("UPDATE conversations SET title=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND title='New chat'").run(
    titleOf(text),
    convo.id
  );
  const history = db
    .prepare("SELECT role, content FROM messages WHERE user_id=? AND conversation_id=? ORDER BY id DESC LIMIT 40")
    .all(req.user.id, convo.id)
    .reverse();

  try {
    const reply = await complete(systemFor(req.user.id), history);
    db.prepare("INSERT INTO messages (user_id, role, content, conversation_id) VALUES (?, 'assistant', ?, ?)").run(
      req.user.id,
      reply,
      convo.id
    );
    res.json({ reply });
  } catch (e) {
    db.prepare("DELETE FROM messages WHERE id = (SELECT MAX(id) FROM messages WHERE user_id=? AND conversation_id=?)").run(
      req.user.id,
      convo.id
    );
    db.prepare(
      "UPDATE conversations SET title='New chat' WHERE id=? AND NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id=?)"
    ).run(convo.id, convo.id);
    lastChatError = { message: String(e.message || e).slice(0, 500), at: new Date().toISOString() };
    console.error("chat error:", e.message || e);
    res.status(502).json({
      error: /no ai provider|not configured/i.test(String(e.message))
        ? "No AI provider is configured on the server."
        : "The assistant could not answer. All AI providers are busy or unavailable.",
      detail: String(e.message || e).slice(0, 300),
    });
  }
});

app.post("/api/image", async (req, res) => {
  const prompt = String(req.body?.prompt || "").trim().slice(0, 500);
  if (!prompt) return res.status(400).json({ error: "Describe the image you want." });

  const convo = activeConversation(req.user.id);
  db.prepare("INSERT INTO messages (user_id, role, content, conversation_id) VALUES (?, 'user', ?, ?)").run(
    req.user.id,
    "/image " + prompt,
    convo.id
  );
  db.prepare("UPDATE conversations SET title=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND title='New chat'").run(
    titleOf("/image " + prompt),
    convo.id
  );
  try {
    const url = await generateImage(prompt);
    const alt = prompt.replace(/[[\]]/g, " ").replace(/\s+/g, " ").trim();
    db.prepare("INSERT INTO messages (user_id, role, content, conversation_id) VALUES (?, 'assistant', ?, ?)").run(
      req.user.id,
      `![${alt}](${url})`,
      convo.id
    );
    res.json({ url, prompt });
  } catch (e) {
    db.prepare("DELETE FROM messages WHERE id = (SELECT MAX(id) FROM messages WHERE user_id=? AND conversation_id=?)").run(
      req.user.id,
      convo.id
    );
    db.prepare(
      "UPDATE conversations SET title='New chat' WHERE id=? AND NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id=?)"
    ).run(convo.id, convo.id);
    console.error("image error:", e.message || e);
    res.status(500).json({ error: "Could not generate that image. Try again." });
  }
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
  console.log(
    `Assistant running on http://localhost:${process.env.PORT || 3000} ` +
      `(openrouter keys: ${OPENROUTER_KEYS.length}, anthropic: ${Boolean(client)}, free fallback: ${FALLBACK_ON})`
  )
);
