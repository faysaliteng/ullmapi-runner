// Sites users host on their full computers, at <name>.apps.ullmapi.com. The server tells this node which name
// goes to which computer and port (node poll); nginx on the server reaches this router through a reverse SSH
// tunnel this machine opens (ullmapi-apps-tunnel.service), so nothing connects in to this network.
import http from "node:http";
import net from "node:net";
import { fullIp, validOwner } from "./full.ts";

export interface App {
  name: string;
  owner: string;
  port: number;
}

const DOMAIN = (process.env.APPS_DOMAIN || "apps.ullmapi.com").toLowerCase();
const ROUTER_PORT = Number(process.env.APPS_ROUTER_PORT || 8780);
let apps = new Map<string, App>();

export function setApps(list: unknown): void {
  if (!Array.isArray(list)) return;
  const next = new Map<string, App>();
  for (const a of list as Partial<App>[]) {
    if (typeof a.name === "string" && /^[a-z0-9-]{1,40}$/.test(a.name) && validOwner(a.owner) && Number.isInteger(a.port) && a.port! > 0 && a.port! < 65536) {
      next.set(a.name, { name: a.name, owner: a.owner, port: a.port! });
    }
  }
  apps = next;
}

/** The site a Host header names, with its computer's current address (it changes when the computer restarts). */
export async function target(host: string | undefined): Promise<{ ip: string; port: number } | null> {
  const name = (host ?? "").toLowerCase().replace(/:\d+$/, "");
  if (!name.endsWith(`.${DOMAIN}`)) return null;
  const app = apps.get(name.slice(0, -DOMAIN.length - 1));
  if (!app) return null;
  const ip = await fullIp(app.owner);
  return ip ? { ip, port: app.port } : null;
}

const NOT_HERE = "No site is published at this address.";
const NOT_ANSWERING = "This site is not answering. Its program may have stopped.";

export function startAppRouter(): http.Server {
  const server = http.createServer(async (req, res) => {
    const to = await target(req.headers.host);
    if (!to) return void res.writeHead(404, { "Content-Type": "text/plain" }).end(NOT_HERE);
    const up = http.request({ host: to.ip, port: to.port, method: req.method, path: req.url, headers: req.headers, timeout: 60_000 }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on("timeout", () => up.destroy(new Error("timeout")));
    up.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain" });
      res.end(NOT_ANSWERING);
    });
    req.pipe(up);
  });
  // WebSockets and other upgrades: pass the raw connection through.
  server.on("upgrade", async (req, socket, head) => {
    const to = await target(req.headers.host);
    if (!to) return void socket.destroy();
    const up = net.connect(to.port, to.ip, () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      up.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) up.write(head);
      socket.pipe(up).pipe(socket);
    });
    up.on("error", () => socket.destroy());
    socket.on("error", () => up.destroy());
  });
  server.listen(ROUTER_PORT, "127.0.0.1", () => console.log(`site router on 127.0.0.1:${ROUTER_PORT} for *.${DOMAIN}`));
  return server;
}
