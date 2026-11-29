/**
 * GM auth unit tests — pure functions, no server, no sockets. Env is mutated
 * per test (saved/restored in beforeEach/afterEach) since every helper reads
 * process.env AT CALL TIME (a module-load cache would break these tests).
 */

import crypto from "node:crypto";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  GM_COOKIE_MAX_AGE_SECONDS,
  GM_COOKIE_NAME,
  gmCookieClearHeader,
  gmCookieHeader,
  gmPasswordMatches,
  isGmAuthEnabled,
  isValidGmCookieValue,
  issueGmCookieValue,
} from "./gm-auth";

const PASSWORD = "swordfish-123";
const SECRET = "rotating-session-secret";

let saved: { GM_PASSWORD?: string; SESSION_SECRET?: string };

beforeEach(() => {
  saved = {
    GM_PASSWORD: process.env.GM_PASSWORD,
    SESSION_SECRET: process.env.SESSION_SECRET,
  };
  delete process.env.GM_PASSWORD;
  delete process.env.SESSION_SECRET;
});

afterEach(() => {
  if (saved.GM_PASSWORD === undefined) delete process.env.GM_PASSWORD;
  else process.env.GM_PASSWORD = saved.GM_PASSWORD;
  if (saved.SESSION_SECRET === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = saved.SESSION_SECRET;
});

describe("isGmAuthEnabled", () => {
  it("is disabled when GM_PASSWORD is unset", () => {
    expect(isGmAuthEnabled()).toBe(false);
    expect(isGmAuthEnabled({} as unknown as NodeJS.ProcessEnv)).toBe(false);
  });

  it("is disabled for an empty password", () => {
    expect(isGmAuthEnabled({ GM_PASSWORD: "" } as unknown as NodeJS.ProcessEnv)).toBe(false);
    // A whitespace-only password is treated as a real (enabled) password, not as unset.
    expect(isGmAuthEnabled({ GM_PASSWORD: "   " } as unknown as NodeJS.ProcessEnv)).toBe(true);
  });

  it("is enabled for a non-empty password", () => {
    expect(isGmAuthEnabled({ GM_PASSWORD: PASSWORD } as unknown as NodeJS.ProcessEnv)).toBe(true);
  });
});

describe("gmPasswordMatches", () => {
  it("rejects the wrong password", () => {
    process.env.GM_PASSWORD = PASSWORD;
    expect(gmPasswordMatches("wrong")).toBe(false);
    expect(gmPasswordMatches("")).toBe(false);
    expect(gmPasswordMatches(undefined)).toBe(false);
    expect(gmPasswordMatches(42)).toBe(false);
  });

  it("accepts the correct password", () => {
    process.env.GM_PASSWORD = PASSWORD;
    expect(gmPasswordMatches(PASSWORD)).toBe(true);
  });

  it("never matches when auth is disabled (even empty === empty)", () => {
    delete process.env.GM_PASSWORD;
    expect(gmPasswordMatches("")).toBe(false);
  });
});

describe("cookie issue/verify roundtrip", () => {
  it("verifies a freshly minted cookie (SESSION_SECRET unset → key = sha256(GM_PASSWORD))", () => {
    process.env.GM_PASSWORD = PASSWORD;
    const value = issueGmCookieValue();
    expect(value).toMatch(/^[0-9a-f]+\.[0-9a-f]+$/);
    expect(isValidGmCookieValue(value)).toBe(true);
  });

  it("verifies a freshly minted cookie with SESSION_SECRET set", () => {
    process.env.GM_PASSWORD = PASSWORD;
    process.env.SESSION_SECRET = SECRET;
    const value = issueGmCookieValue();
    expect(isValidGmCookieValue(value)).toBe(true);
  });

  it("mints two different tokens (random bytes, not deterministic)", () => {
    process.env.GM_PASSWORD = PASSWORD;
    const a = issueGmCookieValue();
    const b = issueGmCookieValue();
    expect(a.split(".")[0]).not.toBe(b.split(".")[0]);
  });

  it("rejects a tampered mac (valid token part, flipped mac char)", () => {
    process.env.GM_PASSWORD = PASSWORD;
    const value = issueGmCookieValue();
    const [token, mac] = value.split(".") as [string, string];
    const flipped = mac[0] === "0" ? `1${mac.slice(1)}` : `0${mac.slice(1)}`;
    expect(isValidGmCookieValue(`${token}.${flipped}`)).toBe(false);
  });

  it("rejects a cookie signed with a foreign key (SESSION_SECRET changed after minting)", () => {
    process.env.GM_PASSWORD = PASSWORD;
    const value = issueGmCookieValue(); // key = sha256(GM_PASSWORD)
    process.env.SESSION_SECRET = SECRET; // key switches
    expect(isValidGmCookieValue(value)).toBe(false);
  });

  it("rejects a cookie minted under a different password when key derives from it", () => {
    process.env.GM_PASSWORD = PASSWORD;
    const value = issueGmCookieValue();
    process.env.GM_PASSWORD = "different-password";
    expect(isValidGmCookieValue(value)).toBe(false);
  });

  it("rejects malformed values", () => {
    process.env.GM_PASSWORD = PASSWORD;
    const value = issueGmCookieValue();
    expect(isValidGmCookieValue("")).toBe(false);
    expect(isValidGmCookieValue(undefined)).toBe(false);
    expect(isValidGmCookieValue(null)).toBe(false);
    expect(isValidGmCookieValue("no-dot")).toBe(false);
    expect(isValidGmCookieValue(".")).toBe(false);
    expect(isValidGmCookieValue(".mac")).toBe(false);
    expect(isValidGmCookieValue(`${value.split(".")[0]}.`)).toBe(false);
    expect(isValidGmCookieValue(`.${value.split(".")[1]}`)).toBe(false);
    expect(isValidGmCookieValue(`${value}.extra`)).toBe(false);
  });

  it("rejects a mac of the wrong length (length mismatch path)", () => {
    process.env.GM_PASSWORD = PASSWORD;
    const token = issueGmCookieValue().split(".")[0]!;
    expect(isValidGmCookieValue(`${token}.short`)).toBe(false);
  });

  it("SESSION_SECRET works for issuing AND verifying symmetrically", () => {
    process.env.GM_PASSWORD = PASSWORD;
    process.env.SESSION_SECRET = SECRET;
    const value = issueGmCookieValue();
    const [token, mac] = value.split(".") as [string, string];
    const expectedMac = crypto
      .createHmac("sha256", crypto.createHash("sha256").update(SECRET, "utf8").digest())
      .update(token, "utf8")
      .digest("hex");
    expect(mac).toBe(expectedMac);
    expect(isValidGmCookieValue(value)).toBe(true);
  });
});

describe("cookie headers", () => {
  const ATTRS = "HttpOnly; SameSite=Lax; Path=/; Max-Age=604800";

  it("gmCookieHeader carries name=value + security attributes", () => {
    const header = gmCookieHeader("tok.mac");
    expect(header.startsWith(`${GM_COOKIE_NAME}=${encodeURIComponent("tok.mac")}; `)).toBe(true);
    for (const attr of ATTRS.split("; ")) expect(header).toContain(attr);
    expect(header).toContain(`Max-Age=${GM_COOKIE_MAX_AGE_SECONDS}`);
    expect(header).not.toContain("Secure");
  });

  it("gmCookieHeader appends Secure when asked", () => {
    const header = gmCookieHeader("tok.mac", true);
    expect(header).toContain("Secure");
    expect(gmCookieHeader("tok.mac", false)).not.toContain("Secure");
  });

  it("gmCookieClearHeader empties the cookie with Max-Age=0", () => {
    const header = gmCookieClearHeader();
    expect(header).toBe(`${GM_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  });
});
