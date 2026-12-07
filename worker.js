/*
 * My Assistant — Cloudflare Workers edition.
 *
 * Same app as server.js, rebuilt for Workers:
 *   - D1 for accounts, chats and instructions
 *   - PBKDF2 (WebCrypto) password hashes, HMAC-signed session cookies
 *   - OpenRouter chat with multi-key failover
 *   - Pollinations image generation (no local files; Workers have no disk)
 *   - Static app served from ./public through the ASSETS binding
 *
 * Local Node server (server.js) still works for desktop use.
 */

const DEFAULT_INSTR =
  "You are my personal everyday assistant. Help with writing, planning, " +
  "research, studying, and any task I bring. Be clear, practical and concise. " +
  "Give the answer or draft first, then offer to adjust.";

const AVATARS = ["orb", "naruto", "sasuke", "itachi", "gaara"];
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

// Language handling. "auto" (default) answers in the language of the user's
// latest message. Set ASSISTANT_LANGUAGE to force one language.
const AUTO_LANGUAGE_RULE =
  "Language rule (highest priority): always reply in the language of the user's most recent " +
  "message, whatever it is — English, Filipino/Tagalog, Cebuano, Spanish, Chinese, Japanese, " +
  "Korean, Arabic, Hindi, Russian, French, German, Portuguese, Indonesian, Vietnamese, Thai, " +
  "or any other language or script. Detect it from the message itself, follow the user if they " +
  "switch languages mid-conversation, and never translate into English unless the user asks. " +
  "Keep code, names, commands and technical terms unchanged. This rule overrides any earlier " +
  "instruction to use one fixed language, unless the user explicitly asks for a translation.";
const languageRule = (env) => {
  const lang = String(env.ASSISTANT_LANGUAGE || "auto").trim();
  if (!lang || /^auto$/i.test(lang)) return AUTO_LANGUAGE_RULE;
  return `Language rule (highest priority): always reply in ${lang}, unless the user explicitly asks for another language or a translation.`;
};

const COOKIE = "oc_user";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const KEY_COOLDOWN_MS = 5 * 60 * 1000; // invalid / unpaid key
const RATE_COOLDOWN_MS = 15 * 1000; // temporary rate limit
const AI_TIMEOUT_MS = 60000;
const keyState = new Map(); // api key -> rested until (per isolate, best effort)
const attempts = new Map(); // ip -> { count, until }

// ---------- AI providers ----------
// Values live in `env` (wrangler vars/secrets). These helpers build the model
// list per request so a missing/renamed free model cannot silence the app.
const OPENROUTER_BASE = (env) =>
  String(env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/+$/, "");
const openRouterModels = (env) => [
  ...new Set([
    String(env.MODEL || "openrouter/free"),
    "google/gemma-4-31b-it:free",
    "nvidia/nemotron-3-ultra-550b-a55b:free",
  ]),
];
const anthropicModel = (env) =>
  /^claude/i.test(env.MODEL || "") ? env.MODEL : String(env.ANTHROPIC_MODEL || "claude-sonnet-4-5");
const POLLINATIONS_URL = "https://text.pollinations.ai/openai";
const POLLINATIONS_MODEL = "openai";
let lastChatError = null;

const PUBLIC_FILES = new Set([
  "/sw.js",
  "/manifest.webmanifest",
  "/icon.svg",
  "/icon.ico",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-512.png",
]);

const enc = new TextEncoder();

// ---------- small helpers ----------
const b64u = (buf) => {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
const redirect = (to) => new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store" } });
const cookieValue = (req, name) => {
  for (const part of (req.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
};
const parseKeys = (raw) =>
  String(raw || "")
    .split(/[\s,;]+/)
    .map((k) => k.trim())
    .filter(Boolean);
const randomHex = (bytes = 32) =>
  [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

// ---------- secrets that survive redeploys ----------
// SESSION_SECRET is normally a wrangler secret. If the owner forgot to set it,
// the old build put every signed-in visitor in a redirect loop (/ -> /login ->
// / -> ...). Instead, generate one once and keep it in D1's meta table.
let metaReady = false;
const ephemeral = {};
async function ensureMeta(env) {
  if (metaReady) return true;
  try {
    await env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
    ).run();
    metaReady = true;
    return true;
  } catch (e) {
    console.error("meta table unavailable:", e.message || e);
    return false;
  }
}
async function secretValue(env, key, fromEnv) {
  const fixed = String(fromEnv || "").trim();
  if (fixed) return fixed;
  if (ephemeral[key]) return ephemeral[key];
  if (await ensureMeta(env)) {
    try {
      const fresh = randomHex(32);
      await env.DB.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)")
        .bind(key, fresh)
        .run();
      const row = await env.DB.prepare("SELECT value FROM meta WHERE key=?").bind(key).first();
      if (row?.value) return (ephemeral[key] = row.value);
    } catch (e) {
      console.error(`secret ${key} unavailable:`, e.message || e);
    }
  }
  // Last resort: per-isolate random. The app still answers; a redeploy simply
  // asks users to sign in again.
  return (ephemeral[key] = randomHex(32));
}
const sessionSecret = (env) => secretValue(env, "session_secret", env.SESSION_SECRET);
const pepperOf = (env) =>
  secretValue(env, "password_pepper", env.PASSWORD_PEPPER || env.SESSION_SECRET);

// ---------- passwords ----------
// HMAC-SHA256 with a per-user salt and a server-side pepper. PBKDF2 with enough
// rounds exceeds the Workers free-plan CPU limit, which would make every login
// fail with error 1102. The pepper lives in env, so a stolen database alone
// cannot be brute-forced offline.
async function hashPassword(env, pw) {
  const salt = b64u(crypto.getRandomValues(new Uint8Array(16)));
  const mac = await hmac(await pepperOf(env), `${salt}:${pw}`);
  return `hmac-sha256$${salt}$${mac}`;
}
async function checkPassword(env, pw, stored) {
  const [scheme, salt, mac] = String(stored || "").split("$");
  if (scheme !== "hmac-sha256" || !salt || !mac) return false;
  const want = await hmac(await pepperOf(env), `${salt}:${pw}`);
  if (mac.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < mac.length; i++) diff |= mac.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}

// ---------- sessions ----------
async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}
async function versionOf(passHash) {
  return b64u(await crypto.subtle.digest("SHA-256", enc.encode(passHash))).slice(0, 16);
}
async function makeToken(env, user) {
  const exp = Date.now() + SESSION_TTL_MS;
  const ver = await versionOf(user.pass_hash);
  const data = `${user.id}.${exp}.${ver}`;
  return `${data}.${await hmac(await sessionSecret(env), data)}`;
}
async function userFromRequest(req, env) {
  const token = cookieValue(req, COOKIE);
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const [uid, exp, ver, sig] = parts;
  if (Number(exp) < Date.now()) return null;
  const secret = await sessionSecret(env);
  const want = await hmac(secret, `${uid}.${exp}.${ver}`);
  if (sig.length !== want.length) return null;
  let diff = 0;
  for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ want.charCodeAt(i);
  if (diff !== 0) return null;
  const user = await env.DB.prepare("SELECT id, username, pass_hash FROM users WHERE id=?").bind(Number(uid)).first();
  if (!user || (await versionOf(user.pass_hash)) !== ver) return null;
  return { id: user.id, username: user.username };
}
function sessionCookie(token, url) {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}${secure}`;
}
const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

// ---------- data helpers ----------
const users = async (env) => (await env.DB.prepare("SELECT count(*) c FROM users").first())?.c || 0;
const signupOpen = async (env) => env.SIGNUP_OPEN !== "0" || (await users(env)) === 0;
const getInstr = async (env, userId) =>
  (await env.DB.prepare("SELECT value FROM user_settings WHERE user_id=? AND key='instructions'").bind(userId).first())
    ?.value || DEFAULT_INSTR;
const getAvatar = async (env, userId) =>
  (await env.DB.prepare("SELECT avatar FROM users WHERE id=?").bind(userId).first())?.avatar || null;
const systemFor = async (env, userId) =>
  [
    await getInstr(env, userId),
    PERSONAS[await getAvatar(env, userId)] || "",
    OWNER_FACT,
    languageRule(env),
  ]
    .filter(Boolean)
    .join("\n\n");

// ---------- sessions / archive ----------
const titleOf = (text) => {
  const clean = String(text || "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "image")
    .replace(/\s+/g, " ")
    .trim();
  return clean ? clean.slice(0, 60) : "New chat";
};

// Runs once per isolate: creates the archive tables on databases that predate
// them and adopts existing messages so nobody loses their current chat.
let schemaPromise = null;
function ensureSchema(env) {
  if (schemaPromise) return schemaPromise;
  schemaPromise = (async () => {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        title TEXT NOT NULL DEFAULT 'New chat',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        archived_at TEXT
      )`
    ).run();
    await env.DB.prepare(
      "CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_id, archived_at, updated_at)"
    ).run();
    try {
      await env.DB.prepare("ALTER TABLE messages ADD COLUMN conversation_id INTEGER").run();
    } catch {} // already exists on upgraded databases
    await env.DB.prepare(
      "CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, id)"
    ).run();

    // Only one isolate performs the one-time backfill.
    if (await ensureMeta(env)) {
      const claim = await env.DB.prepare(
        "INSERT OR IGNORE INTO meta (key, value) VALUES ('conversation_backfill', ?)"
      )
        .bind(new Date().toISOString())
        .run();
      if (claim.meta?.changes) {
        const orphans = await env.DB.prepare(
          "SELECT DISTINCT user_id FROM messages WHERE conversation_id IS NULL AND user_id IS NOT NULL"
        ).all();
        for (const row of orphans.results || []) {
          const first = await env.DB.prepare(
            "SELECT content FROM messages WHERE user_id=? AND conversation_id IS NULL AND role='user' ORDER BY id LIMIT 1"
          )
            .bind(row.user_id)
            .first();
          const info = await env.DB.prepare("INSERT INTO conversations (user_id, title) VALUES (?, ?)")
            .bind(row.user_id, titleOf(first?.content))
            .run();
          await env.DB.prepare("UPDATE messages SET conversation_id=? WHERE user_id=? AND conversation_id IS NULL")
            .bind(info.meta.last_row_id, row.user_id)
            .run();
        }
      }
    }
  })().catch((e) => console.error("schema setup:", e.message || e));
  return schemaPromise;
}

async function findActiveConversation(env, userId) {
  return env.DB.prepare(
    "SELECT id, title FROM conversations WHERE user_id=? AND archived_at IS NULL ORDER BY id DESC LIMIT 1"
  )
    .bind(userId)
    .first();
}
async function activeConversation(env, userId) {
  const row = await findActiveConversation(env, userId);
  if (row) return row;
  const info = await env.DB.prepare("INSERT INTO conversations (user_id) VALUES (?)").bind(userId).run();
  return { id: info.meta.last_row_id, title: "New chat" };
}
async function startNewSession(env, userId) {
  const current = await activeConversation(env, userId);
  const count =
    (await env.DB.prepare("SELECT count(*) c FROM messages WHERE conversation_id=?").bind(current.id).first())?.c || 0;
  if (count === 0) return { archived: null, conversation: current.id };
  await env.DB.prepare(
    "UPDATE conversations SET archived_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=?"
  )
    .bind(current.id)
    .run();
  const info = await env.DB.prepare("INSERT INTO conversations (user_id) VALUES (?)").bind(userId).run();
  return { archived: current.id, conversation: info.meta.last_row_id };
}

async function ensureAdmin(env) {
  const username = String(env.ADMIN_USER || "").trim();
  const password = String(env.ADMIN_PASSWORD || "");
  if (!username || password.length < 8) return;
  const exists = await env.DB.prepare("SELECT 1 FROM users WHERE username=?").bind(username).first();
  if (exists) return;
  const hash = await hashPassword(env, password);
  await env.DB.prepare("INSERT INTO users (username, pass_hash) VALUES (?, ?)").bind(username, hash).run();
}

// ---------- rate limit ----------
const ipOf = (req) => req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for") || "local";
const blocked = (ip) => {
  const a = attempts.get(ip);
  if (!a) return false;
  if (Date.now() > a.until) {
    attempts.delete(ip);
    return false;
  }
  return a.count >= 15;
};
const bumpAttempts = (ip) => {
  const a = attempts.get(ip) || { count: 0, until: Date.now() + 10 * 60 * 1000 };
  a.count++;
  attempts.set(ip, a);
};

// ---------- AI providers ----------
const textOf = (msg) => {
  if (typeof msg === "string") return msg.trim();
  if (Array.isArray(msg)) {
    return msg.map((p) => (typeof p === "string" ? p : p?.text || "")).join("").trim();
  }
  return "";
};

async function callOpenRouter(env, key, model, system, history) {
  let r;
  try {
    r = await fetch(`${OPENROUTER_BASE(env)}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "x-title": "My Assistant",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "system", content: system }, ...history],
      }),
      signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    });
  } catch (e) {
    throw Object.assign(new Error(`OpenRouter unreachable: ${e.message}`), { retryKey: true });
  }
  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    const msg = data?.error?.message || `OpenRouter HTTP ${r.status}`;
    throw Object.assign(new Error(msg), {
      status: r.status,
      retryKey: [401, 402, 403].includes(r.status),
      retryModel: [400, 404, 422].includes(r.status),
    });
  }
  const j = await r.json().catch(() => ({}));
  const msg = j.choices?.[0]?.message;
  const text = textOf(msg?.content) || textOf(msg?.reasoning);
  if (!text) throw Object.assign(new Error("OpenRouter returned an empty reply"), { retryModel: true });
  return text;
}

async function openRouterReply(env, system, history) {
  const keys = parseKeys(env.OPENROUTER_API_KEYS || env.OPENROUTER_API_KEY);
  if (!keys.length) return null;
  for (const model of openRouterModels(env)) {
    const now = Date.now();
    // Resting keys go last but are still tried, so a full cooldown list can
    // never turn every reply into an instant failure.
    const order = keys
      .map((key, i) => ({ key, i }))
      .sort((a, b) => ((keyState.get(a.key) || 0) > now ? 1 : 0) - ((keyState.get(b.key) || 0) > now ? 1 : 0) || a.i - b.i);
    let modelError = null;
    for (const { key } of order) {
      try {
        const reply = await callOpenRouter(env, key, model, system, history);
        keyState.delete(key);
        return reply;
      } catch (e) {
        modelError = e;
        if (e.retryKey) {
          keyState.set(key, Date.now() + KEY_COOLDOWN_MS);
          console.warn(`OpenRouter key rested: ${e.message}`);
        } else if (e.status === 429 || e.status >= 500) {
          keyState.set(key, Date.now() + RATE_COOLDOWN_MS);
        }
        if (e.retryModel) break; // another key would hit the same model error
      }
    }
    if (modelError) console.warn(`OpenRouter model ${model} failed: ${modelError.message}`);
  }
  throw new Error("No OpenRouter model answered.");
}

async function anthropicReply(env, system, history) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: anthropicModel(env),
      max_tokens: 1024,
      system,
      messages: history.map((m) => ({
        role: m.role === "assistant" ? "assistant" : "user",
        content: m.content,
      })),
    }),
    signal: AbortSignal.timeout(AI_TIMEOUT_MS),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error?.message || `Anthropic ${r.status}`);
  const text = textOf(j.content);
  if (!text) throw new Error("Empty Anthropic reply");
  return text;
}

// Keyless OpenAI-compatible fallback (the same provider used for images), so
// users still get an answer when no configured key can serve the request.
async function pollinationsReply(env, system, history) {
  const token = env.POLLINATIONS_TOKEN || env.POLLINATIONS_API_KEY || "";
  const r = await fetch(POLLINATIONS_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      model: POLLINATIONS_MODEL,
      messages: [{ role: "system", content: system }, ...history],
    }),
    signal: AbortSignal.timeout(AI_TIMEOUT_MS),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error?.message || j?.error || `Fallback HTTP ${r.status}`);
  const text = textOf(j?.choices?.[0]?.message?.content);
  if (!text) throw new Error("Fallback returned an empty reply");
  return text;
}

async function complete(env, system, history) {
  const failures = [];

  if (env.ANTHROPIC_API_KEY) {
    try {
      return await anthropicReply(env, system, history);
    } catch (e) {
      failures.push(`Anthropic: ${e.message}`);
    }
  }

  try {
    const reply = await openRouterReply(env, system, history);
    if (reply) return reply;
  } catch (e) {
    failures.push(`OpenRouter: ${e.message}`);
  }

  if (env.ASSISTANT_FALLBACK !== "0") {
    try {
      return await pollinationsReply(env, system, history);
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

function imageUrl(prompt) {
  const seed = Math.floor(Math.random() * 1_000_000_000);
  return `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&nologo=true&seed=${seed}`;
}

// ---------- API ----------
async function handleApi(request, env, url) {
  const method = request.method;
  const path = url.pathname;
  const body = method === "POST" || method === "PATCH" || method === "PUT"
    ? await request.json().catch(() => ({}))
    : {};
  await ensureSchema(env);

  if (path === "/api/auth/config" && method === "GET") {
    await ensureAdmin(env);
    return json({
      signup: await signupOpen(env),
      needsCode: Boolean(env.SIGNUP_CODE),
      accounts: await users(env),
    });
  }

  if (path === "/api/signup" && method === "POST") {
    const ip = ipOf(request);
    if (blocked(ip)) return json({ error: "Too many attempts. Wait 10 minutes." }, 429);
    if (!(await signupOpen(env))) return json({ error: "Sign-up is closed." }, 403);
    if (env.SIGNUP_CODE && String(body.code || "") !== env.SIGNUP_CODE)
      return json({ error: "Wrong invite code." }, 403);

    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    if (!/^[A-Za-z0-9_.-]{3,24}$/.test(username))
      return json({ error: "Username: 3–24 letters, numbers, dot, dash or underscore." }, 400);
    if (password.length < 8) return json({ error: "Password must be at least 8 characters." }, 400);
    if (await env.DB.prepare("SELECT 1 FROM users WHERE username=?").bind(username).first())
      return json({ error: "That username is taken." }, 409);

    const passHash = await hashPassword(env, password);
    let created;
    try {
      created = await env.DB.prepare("INSERT INTO users (username, pass_hash) VALUES (?, ?)")
        .bind(username, passHash)
        .run();
    } catch {
      return json({ error: "That username is taken." }, 409);
    }
    const user = { id: created.meta.last_row_id, username, pass_hash: passHash };
    return json({ ok: true, username }, 201, { "set-cookie": sessionCookie(await makeToken(env, user), url) });
  }

  if (path === "/api/login" && method === "POST") {
    const ip = ipOf(request);
    if (blocked(ip)) return json({ error: "Too many attempts. Wait 10 minutes." }, 429);
    await ensureAdmin(env);
    if ((await users(env)) === 0)
      return json({ error: "This server has no accounts yet. Open Create account to make the first one." }, 409);

    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    const user = await env.DB.prepare("SELECT id, username, pass_hash FROM users WHERE username=?")
      .bind(username)
      .first();
    const ok = user && (await checkPassword(env, password, user.pass_hash));
    if (!ok) {
      bumpAttempts(ip);
      return json({ error: "Wrong username or password." }, 401);
    }
    return json({ ok: true, username: user.username }, 200, {
      "set-cookie": sessionCookie(await makeToken(env, user), url),
    });
  }

  if (path === "/api/logout" && method === "POST") {
    return json({ ok: true }, 200, { "set-cookie": clearCookie() });
  }

  // Everything below needs a signed-in user.
  const user = await userFromRequest(request, env);
  if (!user) return json({ error: "sign in required" }, 401);

  if (path === "/api/me" && method === "GET") {
    const row = await env.DB.prepare("SELECT avatar FROM users WHERE id=?").bind(user.id).first();
    return json({ username: user.username, avatar: row?.avatar || null, characters: AVATARS });
  }

  // Diagnostics for the owner. Never returns secret values.
  if (path === "/api/health" && method === "GET") {
    const keys = parseKeys(env.OPENROUTER_API_KEYS || env.OPENROUTER_API_KEY);
    return json({
      ok: Boolean(env.ANTHROPIC_API_KEY || keys.length || env.ASSISTANT_FALLBACK !== "0"),
      providers: {
        anthropic: Boolean(env.ANTHROPIC_API_KEY),
        anthropicModel: env.ANTHROPIC_API_KEY ? anthropicModel(env) : null,
        openrouterKeys: keys.length,
        openrouterModels: openRouterModels(env),
        freeFallback: env.ASSISTANT_FALLBACK !== "0",
      },
      lastChatError,
      time: new Date().toISOString(),
    });
  }

  if (path === "/api/me" && method === "PATCH") {
    const avatar = String(body.avatar || "");
    if (!AVATARS.includes(avatar)) return json({ error: "Unknown character." }, 400);
    await env.DB.prepare("UPDATE users SET avatar=? WHERE id=?").bind(avatar, user.id).run();
    return json({ username: user.username, avatar });
  }

  if (path === "/api/history" && method === "GET") {
    const wantId = Number(url.searchParams.get("conversation") || 0);
    let convo;
    let archived = false;
    if (wantId) {
      convo = await env.DB.prepare(
        "SELECT id, title, archived_at FROM conversations WHERE id=? AND user_id=?"
      )
        .bind(wantId, user.id)
        .first();
      if (!convo) return json({ error: "Conversation not found." }, 404);
      archived = Boolean(convo.archived_at);
    } else {
      convo = await activeConversation(env, user.id);
    }
    const rows = await env.DB.prepare(
      "SELECT role, content FROM messages WHERE user_id=? AND conversation_id=? ORDER BY id"
    )
      .bind(user.id, convo.id)
      .all();
    return json({
      messages: rows.results || [],
      instructions: await getInstr(env, user.id),
      conversation: { id: convo.id, title: convo.title, archived },
    });
  }

  // Archive the current chat and start a clean session.
  if ((path === "/api/new-session" || path === "/api/reset") && method === "POST") {
    return json({ ok: true, ...(await startNewSession(env, user.id)) });
  }

  if (path === "/api/archive" && method === "GET") {
    const rows = await env.DB.prepare(
      `SELECT c.id, c.title, c.created_at, c.archived_at,
        (SELECT COUNT(*) FROM messages m WHERE m.conversation_id=c.id) AS count,
        (SELECT m.content FROM messages m WHERE m.conversation_id=c.id AND m.role='user' ORDER BY m.id LIMIT 1) AS preview
       FROM conversations c
       WHERE c.user_id=? AND c.archived_at IS NOT NULL
       ORDER BY c.archived_at DESC, c.id DESC`
    )
      .bind(user.id)
      .all();
    return json({
      conversations: (rows.results || []).map((r) => ({
        ...r,
        preview: String(r.preview || "").replace(/\s+/g, " ").slice(0, 120),
      })),
    });
  }

  const archiveMatch = path.match(/^\/api\/archive\/(\d+)(\/restore)?$/);

  if (archiveMatch && method === "POST" && archiveMatch[2]) {
    const id = Number(archiveMatch[1]);
    const target = await env.DB.prepare("SELECT id FROM conversations WHERE id=? AND user_id=?")
      .bind(id, user.id)
      .first();
    if (!target) return json({ error: "Conversation not found." }, 404);
    const current = await findActiveConversation(env, user.id);
    if (current && current.id !== id) {
      const count =
        (await env.DB.prepare("SELECT count(*) c FROM messages WHERE conversation_id=?").bind(current.id).first())
          ?.c || 0;
      if (count > 0) {
        await env.DB.prepare(
          "UPDATE conversations SET archived_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=?"
        )
          .bind(current.id)
          .run();
      } else {
        await env.DB.prepare("DELETE FROM conversations WHERE id=?").bind(current.id).run();
      }
    }
    await env.DB.prepare("UPDATE conversations SET archived_at=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?")
      .bind(id)
      .run();
    return json({ ok: true, conversation: id });
  }

  if (archiveMatch && method === "DELETE" && !archiveMatch[2]) {
    const id = Number(archiveMatch[1]);
    const convo = await env.DB.prepare(
      "SELECT id FROM conversations WHERE id=? AND user_id=? AND archived_at IS NOT NULL"
    )
      .bind(id, user.id)
      .first();
    if (!convo) return json({ error: "Archived conversation not found." }, 404);
    await env.DB.prepare("DELETE FROM messages WHERE user_id=? AND conversation_id=?").bind(user.id, id).run();
    await env.DB.prepare("DELETE FROM conversations WHERE id=?").bind(id).run();
    return json({ ok: true });
  }

  if (path === "/api/chat" && method === "POST") {
    const text = String(body.message || "").trim();
    if (!text) return json({ error: "Empty message" }, 400);

    const convo = await activeConversation(env, user.id);
    await env.DB.prepare("INSERT INTO messages (user_id, role, content, conversation_id) VALUES (?, 'user', ?, ?)")
      .bind(user.id, text, convo.id)
      .run();
    await env.DB.prepare(
      "UPDATE conversations SET title=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND title='New chat'"
    )
      .bind(titleOf(text), convo.id)
      .run();
    const rows = await env.DB.prepare(
      "SELECT role, content FROM messages WHERE user_id=? AND conversation_id=? ORDER BY id DESC LIMIT 40"
    )
      .bind(user.id, convo.id)
      .all();
    const history = (rows.results || []).slice().reverse();

    try {
      const reply = await complete(env, await systemFor(env, user.id), history);
      await env.DB.prepare(
        "INSERT INTO messages (user_id, role, content, conversation_id) VALUES (?, 'assistant', ?, ?)"
      )
        .bind(user.id, reply, convo.id)
        .run();
      return json({ reply });
    } catch (e) {
      await env.DB.prepare(
        "DELETE FROM messages WHERE id = (SELECT MAX(id) FROM messages WHERE user_id=? AND conversation_id=?)"
      )
        .bind(user.id, convo.id)
        .run();
      await env.DB.prepare(
        "UPDATE conversations SET title='New chat' WHERE id=? AND NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id=?)"
      )
        .bind(convo.id, convo.id)
        .run();
      lastChatError = { message: String(e.message || e).slice(0, 500), at: new Date().toISOString() };
      console.error("chat error:", e.message || e);
      return json(
        {
          error: /no ai provider|not configured/i.test(String(e.message))
            ? "No AI provider is configured on the server."
            : "The assistant could not answer. All AI providers are busy or unavailable.",
          detail: String(e.message || e).slice(0, 300),
        },
        502
      );
    }
  }

  if (path === "/api/image" && method === "POST") {
    const prompt = String(body.prompt || "").trim().slice(0, 500);
    if (!prompt) return json({ error: "Describe the image you want." }, 400);
    const convo = await activeConversation(env, user.id);
    const urlImg = imageUrl(prompt);
    const alt = prompt.replace(/[[\]]/g, " ").replace(/\s+/g, " ").trim();
    await env.DB.prepare("INSERT INTO messages (user_id, role, content, conversation_id) VALUES (?, 'user', ?, ?)")
      .bind(user.id, "/image " + prompt, convo.id)
      .run();
    await env.DB.prepare(
      "UPDATE conversations SET title=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND title='New chat'"
    )
      .bind(titleOf("/image " + prompt), convo.id)
      .run();
    await env.DB.prepare(
      "INSERT INTO messages (user_id, role, content, conversation_id) VALUES (?, 'assistant', ?, ?)"
    )
      .bind(user.id, `![${alt}](${urlImg})`, convo.id)
      .run();
    return json({ url: urlImg, prompt });
  }

  if (path === "/api/settings" && method === "PUT") {
    const value = String(body.instructions || "").trim() || DEFAULT_INSTR;
    await env.DB.prepare(
      "INSERT INTO user_settings (user_id, key, value) VALUES (?, 'instructions', ?) ON CONFLICT(user_id,key) DO UPDATE SET value=excluded.value"
    )
      .bind(user.id, value)
      .run();
    return json({ instructions: value });
  }

  return json({ error: "not found" }, 404);
}

// ---------- router ----------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path.startsWith("/api/")) {
      try {
        return await handleApi(request, env, url);
      } catch (e) {
        console.error("api error:", e.message || e);
        return json({ error: "Server error. Try again." }, 500);
      }
    }

    // Auth pages
    if (path === "/login.html") return redirect("/login");
    if (path === "/login" || path === "/signup") {
      if (await userFromRequest(request, env)) return redirect("/");
      return env.ASSETS.fetch(new Request(new URL("/login.html", url), request));
    }

    // Public static files
    if (PUBLIC_FILES.has(path) || path.startsWith("/chars/") || path.startsWith("/generated/")) {
      return env.ASSETS.fetch(request);
    }

    // App shell requires a session, same as the Node server.
    if (!(await userFromRequest(request, env))) return redirect("/login");
    if (path === "/index.html") return redirect("/");
    if (path === "/") {
      return env.ASSETS.fetch(new Request(new URL("/index.html", url), request));
    }
    return env.ASSETS.fetch(request);
  },
};
