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

const COOKIE = "oc_user";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const KEY_COOLDOWN_MS = 5 * 60 * 1000;
const keyState = new Map(); // api key -> rested until (per isolate, best effort)
const attempts = new Map(); // ip -> { count, until }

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

// ---------- passwords ----------
// HMAC-SHA256 with a per-user salt and a server-side pepper. PBKDF2 with enough
// rounds exceeds the Workers free-plan CPU limit, which would make every login
// fail with error 1102. The pepper lives in env, so a stolen database alone
// cannot be brute-forced offline.
const pepperOf = (env) => String(env.PASSWORD_PEPPER || env.SESSION_SECRET || "");
async function hashPassword(env, pw) {
  const salt = b64u(crypto.getRandomValues(new Uint8Array(16)));
  const mac = await hmac(pepperOf(env), `${salt}:${pw}`);
  return `hmac-sha256$${salt}$${mac}`;
}
async function checkPassword(env, pw, stored) {
  const [scheme, salt, mac] = String(stored || "").split("$");
  if (scheme !== "hmac-sha256" || !salt || !mac) return false;
  const want = await hmac(pepperOf(env), `${salt}:${pw}`);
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
  return `${data}.${await hmac(env.SESSION_SECRET, data)}`;
}
async function userFromRequest(req, env) {
  const token = cookieValue(req, COOKIE);
  if (!token || !env.SESSION_SECRET) return null;
  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const [uid, exp, ver, sig] = parts;
  if (Number(exp) < Date.now()) return null;
  const want = await hmac(env.SESSION_SECRET, `${uid}.${exp}.${ver}`);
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
  [await getInstr(env, userId), PERSONAS[await getAvatar(env, userId)] || "", OWNER_FACT]
    .filter(Boolean)
    .join("\n\n");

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

// ---------- OpenRouter ----------
async function complete(env, system, history) {
  let keys = parseKeys(env.OPENROUTER_API_KEYS || env.OPENROUTER_API_KEY);
  if (env.ANTHROPIC_API_KEY) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: env.MODEL || "claude-sonnet-4-5",
        max_tokens: 1024,
        system,
        messages: history.map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content })),
      }),
    });
    if (!r.ok) throw new Error(`Anthropic ${r.status}`);
    const j = await r.json();
    const text = j.content?.map((c) => c.text || "").join("").trim();
    if (text) return text;
    throw new Error("Empty Anthropic reply");
  }

  if (!keys.length) throw new Error("No API key configured on this server.");
  const model = env.MODEL || "openrouter/free";
  let lastErr = null;
  for (const key of keys) {
    const until = keyState.get(key) || 0;
    if (until > Date.now()) continue;
    try {
      const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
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
      });
      if (!r.ok) {
        if (r.status === 401 || r.status === 402 || r.status === 403 || r.status === 429 || r.status >= 500) {
          keyState.set(key, Date.now() + KEY_COOLDOWN_MS);
        }
        lastErr = new Error(`OpenRouter ${r.status}`);
        continue;
      }
      const j = await r.json();
      const text = j.choices?.[0]?.message?.content;
      if (typeof text === "string" && text.trim()) return text;
      lastErr = new Error("Empty reply from model");
    } catch (e) {
      keyState.set(key, Date.now() + KEY_COOLDOWN_MS);
      lastErr = e;
    }
  }
  throw lastErr || new Error("All API keys are resting. Try again in a few minutes.");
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
    if (!env.SESSION_SECRET)
      return json({ error: "Server is missing SESSION_SECRET. Add it in Cloudflare and redeploy." }, 500);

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

  if (path === "/api/me" && method === "PATCH") {
    const avatar = String(body.avatar || "");
    if (!AVATARS.includes(avatar)) return json({ error: "Unknown character." }, 400);
    await env.DB.prepare("UPDATE users SET avatar=? WHERE id=?").bind(avatar, user.id).run();
    return json({ username: user.username, avatar });
  }

  if (path === "/api/history" && method === "GET") {
    const rows = await env.DB.prepare("SELECT role, content FROM messages WHERE user_id=? ORDER BY id")
      .bind(user.id)
      .all();
    return json({ messages: rows.results || [], instructions: await getInstr(env, user.id) });
  }

  if (path === "/api/chat" && method === "POST") {
    const text = String(body.message || "").trim();
    if (!text) return json({ error: "Empty message" }, 400);

    await env.DB.prepare("INSERT INTO messages (user_id, role, content) VALUES (?, 'user', ?)")
      .bind(user.id, text)
      .run();
    const rows = await env.DB.prepare(
      "SELECT role, content FROM messages WHERE user_id=? ORDER BY id DESC LIMIT 40"
    )
      .bind(user.id)
      .all();
    const history = (rows.results || []).slice().reverse();

    try {
      const reply = await complete(env, await systemFor(env, user.id), history);
      await env.DB.prepare("INSERT INTO messages (user_id, role, content) VALUES (?, 'assistant', ?)")
        .bind(user.id, reply)
        .run();
      return json({ reply });
    } catch (e) {
      await env.DB.prepare(
        "DELETE FROM messages WHERE id = (SELECT MAX(id) FROM messages WHERE user_id=?)"
      )
        .bind(user.id)
        .run();
      console.error("chat error:", e.message || e);
      return json({ error: "The assistant could not answer. Try again." }, 500);
    }
  }

  if (path === "/api/image" && method === "POST") {
    const prompt = String(body.prompt || "").trim().slice(0, 500);
    if (!prompt) return json({ error: "Describe the image you want." }, 400);
    const urlImg = imageUrl(prompt);
    const alt = prompt.replace(/[[\]]/g, " ").replace(/\s+/g, " ").trim();
    await env.DB.prepare("INSERT INTO messages (user_id, role, content) VALUES (?, 'user', ?)")
      .bind(user.id, "/image " + prompt)
      .run();
    await env.DB.prepare("INSERT INTO messages (user_id, role, content) VALUES (?, 'assistant', ?)")
      .bind(user.id, `![${alt}](${urlImg})`)
      .run();
    return json({ url: urlImg, prompt });
  }

  if (path === "/api/reset" && method === "POST") {
    await env.DB.prepare("DELETE FROM messages WHERE user_id=?").bind(user.id).run();
    return json({ ok: true });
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
