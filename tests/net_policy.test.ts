import { describe, expect, it } from "vitest";
import type { IncomingMessage } from "node:http";
import {
  admit,
  isLoopbackAddr,
  isRestPath,
  isTailscaleAddr,
  resolveRest,
} from "../src/net_policy.js";

function req(peer: string, headers: Record<string, string> = {}): IncomingMessage {
  return {
    headers: { host: "127.0.0.1:8770", ...headers },
    socket: { remoteAddress: peer },
  } as unknown as IncomingMessage;
}

describe("address classification", () => {
  it("accepts the Tailscale CGNAT block and ULA prefix only", () => {
    expect(isTailscaleAddr(["100", "64", "0", "1"].join("."))).toBe(true);
    expect(isTailscaleAddr(["100", "127", "255", "254"].join("."))).toBe(true);
    expect(isTailscaleAddr(["100", "128", "0", "1"].join("."))).toBe(false);
    expect(isTailscaleAddr(["100", "63", "0", "1"].join("."))).toBe(false);
    expect(isTailscaleAddr("fd7a:115c:a1e0::1")).toBe(true);
    expect(isTailscaleAddr("8.8.8.8")).toBe(false);
  });
  it("recognises loopback, including IPv4-mapped", () => {
    expect(isLoopbackAddr("127.0.0.1")).toBe(true);
    expect(isLoopbackAddr("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackAddr("::1")).toBe(true);
    expect(isLoopbackAddr("198.51.100.7")).toBe(false);
  });
});

describe("admit", () => {
  it("admits loopback with a loopback Host", () => {
    expect(admit(req("127.0.0.1")).ok).toBe(true);
  });
  it("refuses a public peer", () => {
    expect(admit(req("203.0.113.5")).ok).toBe(false);
  });
  it("refuses requests carrying CDN edge headers", () => {
    expect(admit(req("127.0.0.1", { "cf-ray": "x" })).ok).toBe(false);
  });
  it("refuses an untrusted forwarded-for hop", () => {
    expect(admit(req("127.0.0.1", { "x-forwarded-for": "203.0.113.5" })).ok).toBe(false);
  });
  it("refuses an unknown Host header", () => {
    expect(admit(req("127.0.0.1", { host: "example.com" })).ok).toBe(false);
  });
});

describe("resolveRest", () => {
  it("maps an allowlisted route to its upstream", () => {
    const t = resolveRest("GET", "/router/health?x=1");
    expect(t?.upstream).toBe("router");
    expect(t?.url.endsWith("/health?x=1")).toBe(true);
  });
  it("refuses unlisted routes, methods and traversal", () => {
    expect(resolveRest("POST", "/router/scripts/run")).toBeNull();
    expect(resolveRest("DELETE", "/planner/tasks")).toBeNull();
    expect(resolveRest("GET", "/router/../planner/tasks")).toBeNull();
    expect(resolveRest("GET", "/router/workspace%2fetc")).toBeNull();
  });
  it("classifies REST-door paths", () => {
    expect(isRestPath("/planner/tasks")).toBe(true);
    expect(isRestPath("/mcp")).toBe(false);
  });
});
