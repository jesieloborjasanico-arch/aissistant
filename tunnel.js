// Keeps the public phone link (Cloudflare quick tunnel) alive.
// Restarts cloudflared if it crashes or loses the network, and always
// publishes the current URL so the link never has to be guessed.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const DIR = import.meta.dirname;
const EXE = path.join(process.env.LOCALAPPDATA || "", "MyAssistant", "cloudflared.exe");
const PID_FILE = path.join(DIR, "tunnel.pid");
const URL_FILE = path.join(DIR, "tunnel-url.txt");
const LOG_FILE = path.join(DIR, "tunnel.log");
const DESKTOP = path.join(process.env.USERPROFILE || "", "Desktop", "My Assistant link.txt");
const PORT = process.env.PORT || 3000;
const CODE = process.env.SIGNUP_CODE || "";

// Only one supervisor per machine.
try {
  const old = Number(fs.readFileSync(PID_FILE, "utf8").trim());
  if (old && old !== process.pid) {
    process.kill(old, 0);
    console.log(`tunnel supervisor already running (pid ${old})`);
    process.exit(0);
  }
} catch {}
fs.writeFileSync(PID_FILE, String(process.pid));
const cleanup = () => {
  try {
    if (fs.readFileSync(PID_FILE, "utf8").trim() === String(process.pid)) fs.unlinkSync(PID_FILE);
  } catch {}
};
process.on("exit", cleanup);
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));

let lastUrl = "";

function publish(url) {
  const link = url + "/";
  fs.writeFileSync(URL_FILE, link + "\n");
  const text =
    "My Assistant\r\n" +
    "============\r\n\r\n" +
    "Open on phone:  " + link + "\r\n" +
    (CODE ? "Invite code:    " + CODE + "\r\n" : "") +
    "\r\nIf the link stops working, open it again in a minute:\r\n" +
    "the tunnel reconnects by itself.\r\n";
  try {
    fs.writeFileSync(DESKTOP, text);
  } catch {}
  console.log("public url: " + link);
}

function start() {
  const child = spawn(
    EXE,
    ["tunnel", "--url", `http://localhost:${PORT}`, "--no-autoupdate", "--protocol", "http2"],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
  );

  let buf = "";
  const onData = (d) => {
    buf = (buf + String(d)).slice(-8000);
    const m = buf.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m && m[0] !== lastUrl) {
      lastUrl = m[0];
      publish(m[0]);
    }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);

  child.on("error", (e) => {
    console.error("cloudflared failed to start: " + e.message);
    setTimeout(start, 10000);
  });
  child.on("exit", (code) => {
    console.log(`cloudflared exited (${code}); restarting in 3s`);
    try {
      fs.appendFileSync(LOG_FILE, buf.slice(-4000) + "\n");
    } catch {}
    setTimeout(start, 3000);
  });
}

if (!fs.existsSync(EXE)) {
  console.error("cloudflared not found at " + EXE);
  process.exit(1);
}
start();
