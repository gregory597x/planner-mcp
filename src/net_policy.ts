// net_policy — network admission control + REST path allowlist.
//
// The gateway is meant to be reached only from this host or a private
// Tailscale network. Two independent controls, both fail-closed:
//
//   1. admit()       — WHERE the request may come from. Loopback or the
//                      Tailscale address ranges only, no requests carrying
//                      CDN/tunnel edge headers, and a Host header we
//                      recognise.
//   2. resolveRest() — WHAT may be proxied. An explicit allowlist of
//                      (method, path) pairs rather than a prefix
//                      pass-through. A route that is not listed here is not
//                      remotely reachable, and a route added to an upstream
//                      service later stays unreachable until someone
//                      deliberately adds it here.
//
// Allowlists over blocklists: anything sensitive an upstream service exposes
// (local execution, HTML surfaces, direct writes) simply never appears below.

import type { IncomingMessage } from "node:http";

/* ------------------------------------------------------------------ *
 * 1. Admission — where a request may originate
 * ------------------------------------------------------------------ */

// Headers set by a CDN edge or public tunnel. Their presence means the request
// did not arrive over the private network, so it is refused.
const EDGE_HEADERS = [
  "cf-connecting-ip",
  "cf-ray",
  "cf-ipcountry",
  "cf-visitor",
  "cf-worker",
  "cdn-loop",
];

/** Tailscale hands out the 100.64/10 CGNAT block for IPv4 and fd7a:115c:a1e0::/48 for IPv6. */
export function isTailscaleAddr(addr: string): boolean {
  const ip = addr.replace(/^::ffff:/i, "");
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    // 100.64/10 => first octet 100, second octet 64..127
    return a === 100 && b >= 64 && b <= 127;
  }
  return ip.toLowerCase().startsWith("fd7a:115c:a1e0:");
}

export function isLoopbackAddr(addr: string): boolean {
  const ip = addr.replace(/^::ffff:/i, "");
  return ip === "127.0.0.1" || ip === "::1" || ip.startsWith("127.");
}

function allowedHosts(): string[] {
  const extra = (process.env.HUB_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return ["localhost", "127.0.0.1", "[::1]", ...extra];
}

/** Host header must be loopback, a Tailscale IP, or a MagicDNS *.ts.net name. */
function hostAllowed(rawHost: string | undefined): boolean {
  if (!rawHost) return false;
  // Strip the port. Bracketed IPv6 literals keep their brackets.
  const host = rawHost.toLowerCase().replace(/:\d+$/, "");
  if (allowedHosts().includes(host)) return true;
  if (host.endsWith(".ts.net")) return true;
  if (isTailscaleAddr(host.replace(/^\[|\]$/g, ""))) return true;
  return false;
}

export interface AdmitResult {
  ok: boolean;
  reason?: string;
}

/**
 * Fail-closed admission check. Called before authentication so that a leaked
 * bearer key is not by itself sufficient to reach the gateway from anywhere.
 */
export function admit(req: IncomingMessage): AdmitResult {
  if (process.env.HUB_TRUST_ALL === "1") return { ok: true };

  for (const h of EDGE_HEADERS) {
    if (req.headers[h] !== undefined) {
      return { ok: false, reason: `edge-fronted request (${h} present)` };
    }
  }

  // A proxy in front of us (tailscale serve) sets X-Forwarded-For with the
  // real tailnet peer. Every hop named there must still be trusted.
  const xff = req.headers["x-forwarded-for"];
  if (xff !== undefined) {
    const list = (Array.isArray(xff) ? xff.join(",") : xff)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const hop of list) {
      const bare = hop.replace(/^\[|\]$/g, "").replace(/:\d+$/, "");
      if (!isLoopbackAddr(bare) && !isTailscaleAddr(bare)) {
        return { ok: false, reason: `untrusted forwarded-for hop ${hop}` };
      }
    }
  }

  const peer = req.socket.remoteAddress ?? "";
  if (!isLoopbackAddr(peer) && !isTailscaleAddr(peer)) {
    return { ok: false, reason: `untrusted peer ${peer || "unknown"}` };
  }

  if (!hostAllowed(req.headers.host)) {
    return { ok: false, reason: `host header not allowed (${req.headers.host ?? "absent"})` };
  }

  return { ok: true };
}

/* ------------------------------------------------------------------ *
 * 2. REST path allowlist — what may be proxied
 * ------------------------------------------------------------------ */

type Upstream = "router" | "planner";

interface RestRule {
  method: "GET" | "POST";
  /** Anchored pattern matched against the full request path (query stripped). */
  pattern: RegExp;
  upstream: Upstream;
}

// Deliberately absent: local execution, HTML surfaces and upstream-side
// writes. Add a route here only after deciding it is safe to expose remotely.
const REST_ALLOW: RestRule[] = [
  { method: "GET", pattern: /^\/router\/health$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/align$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/next$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/current_work$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/sync$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/sessions$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/stale_chats$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/kb_registry$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/workspace\/[A-Za-z0-9_.-]{1,64}$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/tasks\/\d+\/blockers$/, upstream: "router" },
  { method: "POST", pattern: /^\/router\/tasks\/start$/, upstream: "router" },
  { method: "POST", pattern: /^\/router\/tasks\/\d+\/status$/, upstream: "router" },
  { method: "POST", pattern: /^\/router\/tasks\/\d+\/complete$/, upstream: "router" },
  { method: "POST", pattern: /^\/router\/agent$/, upstream: "router" },
  // Mailbox + liveness: clients register, read their mail and see who is
  // active. Scoped to a caller-supplied chat_id; no local execution.
  { method: "POST", pattern: /^\/router\/chats\/register$/, upstream: "router" },
  { method: "POST", pattern: /^\/router\/chats\/close$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/chats$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/chats\/notices$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/chats\/records$/, upstream: "router" },
  { method: "POST", pattern: /^\/router\/chats\/checkpoint$/, upstream: "router" },
  { method: "POST", pattern: /^\/router\/chats\/heartbeat$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/chats\/[A-Za-z0-9_.:-]{1,80}\/handoff$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/who$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/brief$/, upstream: "router" },
  // Roster and assignment suggestions: read-only.
  { method: "GET", pattern: /^\/router\/roster$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/suggest$/, upstream: "router" },
  // Escalations: queued questions. Data only; no local execution.
  { method: "GET", pattern: /^\/router\/escalations$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/escalations\/\d+$/, upstream: "router" },
  { method: "POST", pattern: /^\/router\/escalations\/\d+\/(claim|answer|cancel)$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/roles$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/work_items$/, upstream: "router" },
  { method: "POST", pattern: /^\/router\/work_items$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/work_items\/\d+$/, upstream: "router" },
  { method: "POST", pattern: /^\/router\/work_items\/\d+\/gate$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/planner\/outstanding$/, upstream: "router" },
  { method: "POST", pattern: /^\/router\/chats\/records$/, upstream: "router" },
  { method: "POST", pattern: /^\/router\/mailbox\/send$/, upstream: "router" },
  { method: "GET", pattern: /^\/router\/mailbox\/inbox$/, upstream: "router" },
  { method: "POST", pattern: /^\/router\/mailbox\/\d+\/ack$/, upstream: "router" },

  { method: "POST", pattern: /^\/router\/research\/search$/, upstream: "router" },
  { method: "POST", pattern: /^\/router\/research\/fetch$/, upstream: "router" },
  { method: "POST", pattern: /^\/router\/research\/ingest$/, upstream: "router" },

  { method: "GET", pattern: /^\/planner\/health$/, upstream: "planner" },
  { method: "GET", pattern: /^\/planner\/tasks$/, upstream: "planner" },
  { method: "POST", pattern: /^\/planner\/tasks$/, upstream: "planner" },
  { method: "POST", pattern: /^\/planner\/api\/inbox\/ingest$/, upstream: "planner" },
];

/** True when the path looks like a REST-door request at all (vs the MCP door). */
export function isRestPath(path: string): boolean {
  return path.startsWith("/router/") || path.startsWith("/planner/");
}

export interface RestTarget {
  url: string;
  upstream: Upstream;
}

function upstreamBase(u: Upstream): string {
  return u === "router"
    ? process.env.ADMIN_ROUTER_BASE_URL ?? "http://localhost:8765"
    : process.env.PLANNER_BASE_URL ?? "http://localhost:8000";
}

/**
 * Resolve an allowlisted REST request to its upstream URL.
 * Returns null when the (method, path) pair is not on the list — the caller
 * must answer 403 and MUST NOT fall through to the MCP door.
 */
export function resolveRest(method: string, reqUrl: string): RestTarget | null {
  const qIdx = reqUrl.indexOf("?");
  const path = qIdx === -1 ? reqUrl : reqUrl.slice(0, qIdx);
  const query = qIdx === -1 ? "" : reqUrl.slice(qIdx);

  // Reject traversal and encoded separators before matching.
  if (path.includes("..") || /%2f|%5c/i.test(path)) return null;

  const m = method.toUpperCase();
  if (m !== "GET" && m !== "POST") return null;

  const rule = REST_ALLOW.find((r) => r.method === m && r.pattern.test(path));
  if (!rule) return null;

  const prefix = rule.upstream === "router" ? "/router" : "/planner";
  return {
    url: `${upstreamBase(rule.upstream)}${path.slice(prefix.length)}${query}`,
    upstream: rule.upstream,
  };
}

/** Introspection for the startup banner and for tests. */
export function allowlistSummary(): string {
  return REST_ALLOW.map((r) => `${r.method} ${r.pattern.source}`).join("\n");
}
