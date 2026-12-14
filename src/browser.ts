// A real (not headless) Chromium for one Computer task, driven through the Akron Browser Bot extension.
//   akron-browser <tool> '<json input>'     e.g. akron-browser navigate '{"url":"https://example.com"}'
// The first call starts Xvfb, Chromium with the extension loaded, and a local server on 127.0.0.1:8766: the
// extension's desktop bridge (github.com/faysaliteng/akron-browser-bot, docs/BRIDGE_PROTOCOL.md) connects out to
// it, and each call is sent as an `ext_tool` message. All of it lives in the task's container, so the browser
// has the task's firewalled network, sees no other task, and ends with the container.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { Duplex } from "node:stream";

const PORT = 8766; // fixed in the extension (shared/bridge.js)
const EXTENSION = process.env.AKRON_EXTENSION || "/opt/akron";
const PROFILE = `${process.env.HOME || "/tmp"}/.akron-chrome`; // the task's own disk, never /work (sent back to the user)
const LOG = "/tmp/akron-browser.log";
const DISPLAY = ":99";
const WORK = process.env.WORK_DIR || "/work";
/** Header only the CLI sends: a page in the browser cannot set it on a cross-site request without a CORS preflight. */
const CLI_HEADER = "x-akron-cli";
const CONNECT_MS = 60_000;
const CALL_MS = 90_000;
const PING_MS = 20_000; // traffic keeps the extension's service worker awake
/** Page text sent back by default; the model sees about 8000 characters of any tool output anyway. */
const READ_CHARS = 8000;

// ---------- WebSocket frames (RFC 6455, server side) ----------

export function encodeFrame(text: string, opcode = 1): Buffer {
  const body = Buffer.from(text);
  const n = body.length;
  let head: Buffer;
  if (n < 126) head = Buffer.from([0x80 | opcode, n]);
  else if (n < 65536) {
    head = Buffer.from([0x80 | opcode, 126, 0, 0]);
    head.writeUInt16BE(n, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(n), 2);
  }
  return Buffer.concat([head, body]);
}

/** Whole frames at the start of buf, and what is left. shortcut: no fragmented messages (Chrome sends each whole). */
export function decodeFrames(buf: Buffer): { frames: { opcode: number; text: string }[]; rest: Buffer } {
  const frames: { opcode: number; text: string }[] = [];
  let off = 0;
  for (;;) {
    if (buf.length - off < 2) break;
    const opcode = buf[off] & 0x0f;
    const masked = (buf[off + 1] & 0x80) !== 0;
    let len = buf[off + 1] & 0x7f;
    let p = off + 2;
    if (len === 126) {
      if (buf.length < p + 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.length < p + 8) break;
      len = Number(buf.readBigUInt64BE(p));
      p += 8;
    }
    const mask = masked ? buf.subarray(p, p + 4) : null;
    if (masked) p += 4;
    if (buf.length < p + len) break;
    const data = Buffer.from(buf.subarray(p, p + len));
    if (mask) for (let i = 0; i < len; i++) data[i] ^= mask[i % 4];
    frames.push({ opcode, text: data.toString("utf8") });
    off = p + len;
  }
  return { frames, rest: buf.subarray(off) };
}

// ---------- daemon ----------

interface ToolReply {
  ok: boolean;
  result?: { text?: unknown; image?: string; tabId?: number };
  error?: string;
}

function serve() {
  let ext: Duplex | null = null;
  let connected: () => void = () => undefined;
  let ready = new Promise<void>((r) => (connected = r));
  /** The task's own tab: the extension opens its welcome page on first start, which must not be the target. */
  let tabId: number | null = null;
  const waiting = new Map<string, (reply: ToolReply) => void>();

  const send = (msg: unknown) => ext?.write(encodeFrame(JSON.stringify(msg)));

  async function call(tool: string, input: Record<string, unknown>): Promise<ToolReply> {
    const timeout = <T>(ms: number, what: string) => new Promise<T>((_, no) => setTimeout(() => no(new Error(what)), ms));
    await Promise.race([ready, timeout(CONNECT_MS, "The browser extension did not connect.")]);
    const name = tool === "navigate" && tabId === null ? "open_tab" : tool;
    const request_id = randomUUID();
    const reply = new Promise<ToolReply>((resolve) => waiting.set(request_id, resolve));
    send({ type: "ext_tool", request_id, tool: name, args: input, ...(tabId !== null ? { tabId } : {}) });
    try {
      const r = await Promise.race([reply, timeout<ToolReply>(CALL_MS, `${tool} did not answer in ${CALL_MS / 1000} seconds.`)]);
      if (r.ok && name === "open_tab" && Number.isInteger(r.result?.tabId)) tabId = r.result!.tabId!;
      if (r.ok && name === "switch_tab") tabId = Number(input.tabId);
      return r;
    } finally {
      waiting.delete(request_id);
    }
  }

  const server = http.createServer((req, res) => {
    if (req.url === "/v1/health") return void res.end("ok");
    if (req.method !== "POST" || req.url !== "/v1/tool" || req.headers[CLI_HEADER] !== "1") {
      res.statusCode = 404;
      return void res.end();
    }
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      let reply: ToolReply;
      try {
        const { tool, input } = JSON.parse(body) as { tool: string; input: Record<string, unknown> };
        reply = await call(tool, input ?? {});
      } catch (err) {
        reply = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(reply));
    });
  });

  server.on("upgrade", (req, socket: Duplex) => {
    // Only the extension: a web page cannot fake a chrome-extension:// origin.
    const key = req.headers["sec-websocket-key"];
    if (!String(req.headers.origin ?? "").startsWith("chrome-extension://") || typeof key !== "string") return void socket.destroy();
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    ext?.destroy();
    ext = socket;
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      const { frames, rest } = decodeFrames(Buffer.concat([buf, chunk]));
      buf = Buffer.from(rest);
      for (const f of frames) {
        if (f.opcode === 8) return void socket.end();
        if (f.opcode === 9) socket.write(encodeFrame(f.text, 10));
        if (f.opcode !== 1) continue;
        let msg: { type?: string; request_id?: string } & ToolReply;
        try {
          msg = JSON.parse(f.text);
        } catch {
          continue;
        }
        if (msg.type === "ext_hello") connected();
        if (msg.type === "ext_tool_result" && msg.request_id) waiting.get(msg.request_id)?.({ ok: msg.ok, result: msg.result, error: msg.error });
      }
    });
    socket.on("error", () => undefined);
    socket.on("close", () => {
      if (ext !== socket) return;
      ext = null;
      ready = new Promise<void>((r) => (connected = r)); // the extension reconnects on its own
    });
  });

  server.on("error", (err) => {
    console.error("browser server:", err.message); // EADDRINUSE: another start won the race
    process.exit(1);
  });
  server.listen(PORT, "127.0.0.1", () => void startBrowser());
  setInterval(() => send({ type: "ping" }), PING_MS).unref();
}

/** Xvfb, then Chromium with the extension; the server is already listening, so the extension's first probe finds it. */
async function startBrowser() {
  // A crashed earlier start leaves these; Xvfb then refuses the display and the wait below passes too early.
  for (const stale of [`/tmp/.X${DISPLAY.slice(1)}-lock`, `/tmp/.X11-unix/X${DISPLAY.slice(1)}`]) fs.rmSync(stale, { force: true });
  const children = [spawn("Xvfb", [DISPLAY, "-screen", "0", "1280x800x24", "-nolisten", "tcp"], { stdio: "inherit" })];
  for (let i = 0; i < 50 && !fs.existsSync(`/tmp/.X11-unix/X${DISPLAY.slice(1)}`); i++) await new Promise((r) => setTimeout(r, 100));
  fs.mkdirSync(PROFILE, { recursive: true });
  children.push(
    spawn(
      "chromium",
      [
        // No setuid sandbox or user namespaces in a cap-dropped container; the container is the sandbox.
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--password-store=basic",
        "--window-position=0,0",
        "--window-size=1280,800",
        `--user-data-dir=${PROFILE}`,
        `--load-extension=${EXTENSION}`,
        `--disable-extensions-except=${EXTENSION}`,
        "--disable-features=DisableLoadExtensionCommandLineSwitch",
        "about:blank",
      ],
      { stdio: "inherit", env: { ...process.env, DISPLAY } }
    )
  );
  for (const c of children) c.on("exit", () => process.exit(1)); // the next call starts a fresh one
  process.on("exit", () => children.forEach((c) => c.kill("SIGKILL")));
}

// ---------- CLI ----------

async function post(tool: string, input: Record<string, unknown>): Promise<ToolReply> {
  const res = await fetch(`http://127.0.0.1:${PORT}/v1/tool`, {
    method: "POST",
    headers: { "Content-Type": "application/json", [CLI_HEADER]: "1" },
    body: JSON.stringify({ tool, input }),
  });
  return (await res.json()) as ToolReply;
}

/** Starts the daemon in its own session, so a command's time limit (which kills its process group) leaves it running. */
function startDaemon() {
  const log = fs.openSync(LOG, "a");
  spawn(process.execPath, [...process.execArgv, process.argv[1], "--serve"], { detached: true, stdio: ["ignore", log, log] }).unref();
}

async function cli(tool: string, rawInput: string) {
  let input: Record<string, unknown>;
  try {
    input = JSON.parse(rawInput || "{}");
  } catch {
    throw new Error("The input must be a JSON object.");
  }
  if ((tool === "read_page" || tool === "read_text") && input.maxChars === undefined) input = { ...input, maxChars: READ_CHARS };
  let reply: ToolReply | null = null;
  for (let i = 0; i < 40 && !reply; i++) {
    try {
      reply = await post(tool, input);
    } catch {
      if (i === 0) {
        console.log("Starting the browser...");
        startDaemon();
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  if (!reply) throw new Error(`The browser did not start. Its log: ${LOG}`);
  if (!reply.ok) throw new Error(reply.error || "The tool failed.");
  const { image, text, ...rest } = reply.result ?? {};
  if (typeof image === "string" && image.startsWith("data:image/")) {
    const file = `${WORK}/browser-${Date.now()}.png`;
    fs.writeFileSync(file, Buffer.from(image.slice(image.indexOf(",") + 1), "base64"));
    console.log(`Screenshot saved: ${file}`);
  }
  if (text !== undefined) console.log(typeof text === "string" ? text : JSON.stringify(text, null, 1));
  if (Object.keys(rest).length) console.log(JSON.stringify(rest));
}

if (process.argv[2] === "--serve") serve();
else if (process.argv[1]?.endsWith("browser.ts")) {
  const [tool, input] = process.argv.slice(2);
  if (!tool) {
    console.error("Usage: akron-browser <tool> '<json input>'   (tools: navigate, read_page, find, click, type, press_key, scroll, go_back, screenshot, ...)");
    process.exit(2);
  }
  cli(tool, input).catch((err: Error) => {
    console.error(err.message);
    process.exit(1);
  });
}
