# My Assistant

Personal AI assistant with multi-user accounts, saved chats, image generation and
pickable characters. Runs locally with Node + SQLite, talks to OpenRouter (or
Anthropic), and installs on phones as a PWA.

## Features

- **Accounts** — each person signs up with their own username + password (scrypt hashed).
  Chats, instructions and character choice are private per account.
- **Chat** — saved history per user, custom system instructions.
- **Sessions & archive** — “New chat” archives the current conversation and starts
  a fresh one. The **Archive** button lists old chats; open them read-only,
  restore one as the current chat, or delete it permanently.
- **Any language** — replies in whatever language the user writes in (English,
  Filipino/Tagalog, Cebuano, Spanish, Chinese, Japanese, Korean, Arabic, Hindi and
  more), and follows them when they switch. Set `ASSISTANT_LANGUAGE` to force one.
- **Image generation** — type `/image a red fox at sunset` in chat.
  Uses an OpenRouter image model when configured, otherwise a free keyless generator.
- **Characters** — Naruto, Sasuke, Itachi, Gaara or the glow orb. Changes the avatar
  and the reply tone.
- **Multiple API keys with failover** — keys are tried in order; a key that is
  invalid, out of credit or rate limited is rested for 5 minutes.
- **PWA** — installable on Android/iPhone, offline shell, service worker cache.
- **Phone access** — Cloudflare quick tunnel with a watchdog that keeps it alive.

## Setup

```bash
npm install
cp .env.example .env    # then fill in your key(s)
npm start               # http://localhost:3000
```

First visit opens **Create account**. If `SIGNUP_CODE` is set, new accounts need
that invite code. If `SIGNUP_OPEN=0`, sign-up closes after the first account.

### Environment

| Variable | Purpose |
|---|---|
| `OPENROUTER_API_KEYS` | One or more OpenRouter keys, comma separated, tried in order |
| `OPENROUTER_API_KEY` | Single-key fallback for the variable above |
| `ANTHROPIC_API_KEY` | Optional; used instead of OpenRouter when set |
| `MODEL` | OpenRouter model id, defaults to `openrouter/free` |
| `OPENROUTER_MODELS` | Extra model ids tried if the main model fails |
| `ANTHROPIC_MODEL` | Anthropic model id, default `claude-sonnet-4-5` |
| `ASSISTANT_FALLBACK` | `0` disables the keyless fallback (leave enabled) |
| `ASSISTANT_LANGUAGE` | `auto` matches the user's language; or force one, e.g. `Filipino` |
| `POLLINATIONS_TOKEN` | Optional free token; removes the fallback rate limit |
| `AI_TIMEOUT_MS` | Timeout per AI request, default `60000` |
| `IMAGE_MODEL` | Optional paid image model, e.g. `google/gemini-2.5-flash-image` |
| `SIGNUP_CODE` | Invite code required to create an account |
| `SIGNUP_OPEN` | `0` closes sign-up once an account exists |
| `ADMIN_USER` | Optional account recreated on boot if missing (use with password) |
| `ADMIN_PASSWORD` | Password for `ADMIN_USER` (8+ characters) |
| `SESSION_SECRET` | Optional fixed cookie signing key; otherwise stored in the database |
| `DATA_DIR` | Folder for `assistant.db`; point at a persistent disk on hosts |
| `DB_PATH` | Exact database path, overrides `DATA_DIR` |
| `PORT` | Defaults to `3000` |

### If the assistant stops replying

Open `/api/health` while signed in. It reports which providers are configured and
the last chat error without exposing any secret.

- **No keys / "All providers busy"** — add or replace `OPENROUTER_API_KEYS`. Free
  models on OpenRouter can require enabling prompt training in the account's
  privacy settings; a key that works for paid models may still hit that limit.
- **Free fallback rate limit** — the keyless fallback allows one reply per 45s per
  IP. Set `POLLINATIONS_TOKEN` (free) or a real OpenRouter key for normal use.
- **Worker redirects between `/` and `/login`** — this build stores a generated
  `SESSION_SECRET` in D1, so it no longer needs the secret to be set manually.
  Set `SESSION_SECRET` as a wrangler secret if you prefer to manage it yourself.
- **Old UI after an update** — reload once; the service worker refreshes the app
  shell on the next navigation.

### Phone / shared link

```bash
node tunnel.js        # keeps a public https link alive, writes tunnel-url.txt
```

`tunnel.js` restarts cloudflared if it drops and publishes the current URL to
`tunnel-url.txt` and to `My Assistant link.txt` on the Desktop. Expect the free
tunnel hostname to change when it restarts — install the PWA from a stable
tunnel or deployment if the phone icon must survive.

### Cloudflare Workers (permanent, PC can be off)

Cloudflare Pages alone cannot run the Express server. Use the Workers build in
`worker.js`, which stores data in D1 and serves the same `public/` UI.

```bash
npm install
npx wrangler login
npx wrangler d1 create aissistant          # copy the database_id into wrangler.jsonc
npx wrangler d1 migrations apply aissistant --remote
npx wrangler secret put SESSION_SECRET     # any long random string
npx wrangler secret put OPENROUTER_API_KEYS
npx wrangler secret put SIGNUP_CODE        # optional
npx wrangler deploy
```

Result: `https://aissistant.<your-subdomain>.workers.dev` — permanent, HTTPS,
works with the phone off. To make an account survive a fresh database, also set
`ADMIN_USER` and `ADMIN_PASSWORD` secrets; the account is created on first load.

Notes for Workers:
- `SESSION_SECRET` is generated once and stored in the D1 `meta` table if it is
  not provided as a secret; set it explicitly if you want full control.
- Passwords are salted HMAC-SHA256 keyed with `PASSWORD_PEPPER` (falls back to
  `SESSION_SECRET` or a generated D1 secret) because PBKDF2 exceeds the Workers
  free-plan CPU limit. Accounts from the Node/SQLite build must sign up again on Workers.
- `/image` returns a Pollinations URL instead of saving a local file.
- Set secrets in the dashboard: Worker → Settings → Variables and Secrets.

## Project layout

```
server.js            Express API for local Node use
worker.js            Cloudflare Workers API + D1 + static assets
migrations/          D1 schema
wrangler.jsonc       Worker config
tunnel.js            Cloudflare quick-tunnel watchdog
launch.vbs           Windows launcher (server + app window + tunnel)
start-tunnel.vbs     Starts tunnel.js hidden
public/index.html    Chat UI
public/login.html    Sign in / create account
public/chars/*.svg   Character avatars
public/sw.js         Service worker
```

## API

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/auth/config` | Sign-up state and whether an invite code is needed |
| `POST` | `/api/signup` | Create account |
| `POST` | `/api/login` | Sign in (sets `oc_user` cookie) |
| `POST` | `/api/logout` | Sign out |
| `GET` | `/api/me` | Current user, avatar, choosable characters |
| `GET` | `/api/health` | Provider config + last chat error (owner diagnostics) |
| `PATCH` | `/api/me` | Change avatar |
| `GET` | `/api/history` | Active conversation messages (add `?conversation=ID` to open an archived one) |
| `POST` | `/api/new-session` | Archive the current chat and start a new session (`/api/reset` is an alias) |
| `GET` | `/api/archive` | List archived conversations |
| `POST` | `/api/archive/:id/restore` | Make an archived conversation the active chat |
| `DELETE` | `/api/archive/:id` | Permanently delete an archived conversation |
| `POST` | `/api/chat` | Send a message |
| `POST` | `/api/image` | Generate an image |
| `PUT` | `/api/settings` | Save instructions |

`.env`, the SQLite database, generated images and tunnel state are git-ignored.
