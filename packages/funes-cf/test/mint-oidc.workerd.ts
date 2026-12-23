// The mint's Telegram OIDC login (mint-oidc.ts): the bare /mint redirect through the Worker, and the
// callback driven inside the star's object with Telegram faked (token endpoint + JWKS, RS256 keys
// made here).
import { createExecutionContext, env, runInDurableObject } from "cloudflare:test";
import { createHash } from "node:crypto";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { createProtocolTables } from "../src/edge-store.ts";
import { OIDC_AUTH_URL, OIDC_ISSUER, OIDC_JWKS_URL, OIDC_TOKEN_URL } from "../src/mint-oidc.ts";
import { serveMint, type MintStar } from "../src/mint-telegram.ts";
import { FIXTURE_KEY, seedStar } from "./fixture-star.ts";

const HOST = env.FUNES_HOST;
const KEY = FIXTURE_KEY;
const MINT = `https://${HOST}/mint/${KEY}`;
const CLIENT = { clientId: env.TELEGRAM_CLIENT_ID, clientSecret: env.TELEGRAM_CLIENT_SECRET };
type WorkerEnv = Parameters<typeof worker.fetch>[1];
const fetchWorker = (input: string, e: WorkerEnv = env) =>
  worker.fetch(new Request(input, { redirect: "manual" }) as Parameters<typeof worker.fetch>[0], e, createExecutionContext());
beforeAll(() => seedStar(env.VAULT));

const b64u = (x: ArrayBuffer | Uint8Array | string) => Buffer.from(typeof x === "string" ? x : new Uint8Array(x)).toString("base64url");
const nowS = () => Math.floor(Date.now() / 1000);
const rsa = () => crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;
let telegram: CryptoKeyPair;
let stranger: CryptoKeyPair;
beforeAll(async () => { [telegram, stranger] = await Promise.all([rsa(), rsa()]); });

async function jwt(claims: Record<string, unknown>, { key = telegram, header = { alg: "RS256", kid: "k1", typ: "JWT" } as Record<string, unknown> } = {}) {
  const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(claims))}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.privateKey, new TextEncoder().encode(input));
  return `${input}.${b64u(sig)}`;
}

interface Seen { auth?: string; form?: URLSearchParams }
/** Telegram: the token endpoint answers `idToken(form)` (or `status`), the JWKS holds `telegram` as k1. */
function fakeTelegram(idToken: (form: URLSearchParams) => Promise<string>, seen: Seen = {}, status = 200): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === OIDC_TOKEN_URL) {
      seen.auth = new Headers(init?.headers).get("authorization") ?? undefined;
      seen.form = new URLSearchParams(String(init?.body));
      if (status !== 200) return new Response("{}", { status });
      return Response.json({ access_token: "a", token_type: "Bearer", expires_in: 3600, id_token: await idToken(seen.form) });
    }
    if (url === OIDC_JWKS_URL) {
      const jwk = await crypto.subtle.exportKey("jwk", telegram.publicKey) as JsonWebKey;
      return Response.json({ keys: [{ kty: "RSA", kid: "k1", alg: "RS256", use: "sig", n: jwk.n, e: jwk.e }] });
    }
    return new Response("unexpected", { status: 599 });
  }) as typeof fetch;
}

/** The callback request as the browser sends it: with the state cookie the start set (or `cookie`). */
const callback = (query: string, cookie: string) => new Request(`${MINT}?${query}`, { headers: { cookie } });
const cookieOf = (start: Response) => start.headers.get("set-cookie")!.split(";")[0]!;
const fromIp = (ip: string) => new Request(MINT, { headers: { "cf-connecting-ip": ip } });

const star = (fetchImpl: typeof fetch): MintStar => ({ host: HOST, loginKey: env.TELEGRAM_LOGIN_KEY, key: KEY, mintIds: ["4242", "77"], oidc: CLIENT, fetch: fetchImpl });
const claims = (nonce: string, over: Record<string, unknown> = {}) =>
  ({ iss: OIDC_ISSUER, aud: CLIENT.clientId, sub: "1234123412341234123", iat: nowS(), exp: nowS() + 3600, id: 4242, name: "Vlad", nonce, ...over });

/** Start a login and run its callback in the star's object; the callback's response and what Telegram saw. */
async function login(over: Record<string, unknown> | ((nonce: string) => Promise<string>), opts: { status?: number; query?: (state: string) => string; cookie?: string } = {}) {
  return runInDurableObject(env.STAR.getByName(KEY), async (_o, state) => {
    createProtocolTables(state.storage.sql);
    const seen: Seen = {};
    let nonce = "";
    const token = typeof over === "function" ? () => over(nonce) : () => jwt(claims(nonce, over));
    const s = star(fakeTelegram(token, seen, opts.status));
    const start = await serveMint(new Request(MINT), state.storage, s);
    const loc = new URL(start.headers.get("location")!);
    nonce = loc.searchParams.get("nonce")!;
    const st = loc.searchParams.get("state")!;
    const cookie = opts.cookie ?? cookieOf(start);
    const cb = await serveMint(callback(opts.query ? opts.query(st) : `code=c0de&state=${st}`, cookie), state.storage, s);
    // A second callback with the same state, inside this object (I/O never crosses objects).
    const replay = (await serveMint(callback(`code=c0de&state=${st}`, cookie), state.storage, s)).status;
    const text = await cb.clone().text(); // bodies are read inside the object (I/O never crosses objects)
    return { cb, seen, loc, replay, text };
  });
}

it("the bare /mint redirects to Telegram's authorization endpoint with the client, this route, PKCE S256, a state and a nonce", async () => {
  const r = await fetchWorker(MINT);
  expect(r.status).toBe(302);
  expect(r.headers.get("cache-control")).toBe("no-store");
  const to = new URL(r.headers.get("location")!);
  expect(`${to.origin}${to.pathname}`).toBe(OIDC_AUTH_URL);
  const q = Object.fromEntries(to.searchParams);
  expect(q).toMatchObject({ client_id: "7790120705", redirect_uri: MINT, response_type: "code", scope: "openid profile", code_challenge_method: "S256" });
  expect(q.state).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(q.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(q.code_challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
});

it("a valid callback exchanges the code with Basic auth and the PKCE verifier, and answers the 303 to a single-use handle", async () => {
  const { cb, seen, loc, replay } = await login({});
  expect(cb.status).toBe(303);
  const to = new URL(cb.headers.get("location")!);
  expect(`${to.origin}${to.pathname}`).toBe(MINT);
  expect([...to.searchParams.keys()]).toEqual(["h"]);
  expect(seen.auth).toBe(`Basic ${btoa(`${CLIENT.clientId}:${CLIENT.clientSecret}`)}`);
  expect(Object.fromEntries(seen.form!)).toMatchObject({ grant_type: "authorization_code", code: "c0de", redirect_uri: MINT, client_id: CLIENT.clientId });
  expect(b64u(createHash("sha256").update(seen.form!.get("code_verifier")!).digest())).toBe(loc.searchParams.get("code_challenge"));
  expect(replay).toBe(403); // the state is single-use
});

it("the handle from an OIDC login opens the confirm page", async () => {
  const { cb } = await login({});
  const page = await fetchWorker(cb.headers.get("location")!);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain(`<h1>Grants for ${KEY}</h1>`);
});

it("an ID token is refused for a wrong iss, aud, an expiry, an iat ahead, a wrong nonce, or an id off the allowlist", async () => {
  for (const over of [{ iss: "https://evil.example" }, { aud: "1" }, { exp: nowS() - 1 }, { iat: nowS() + 600 }, { nonce: "other" }, { id: 999 }, { id: "4242x" }, { id: 4242.5 }]) {
    const { cb } = await login(over);
    expect(cb.status, JSON.stringify(over)).toBe(403);
  }
});

it("an ID token is refused unless RS256 under Telegram's key: another key, alg none/HS256, an unknown kid, or not a JWS", async () => {
  const bad = [
    (n: string) => jwt(claims(n), { key: stranger }),
    async (n: string) => `${b64u(JSON.stringify({ alg: "none", kid: "k1" }))}.${b64u(JSON.stringify(claims(n)))}.`,
    (n: string) => jwt(claims(n), { header: { alg: "HS256", kid: "k1" } }),
    (n: string) => jwt(claims(n), { header: { alg: "RS256", kid: "k9" } }),
    async () => "not-a-jwt",
  ];
  for (const b of bad) expect((await login(b)).cb.status).toBe(403);
});

it("a failed token exchange answers 502; a declined login, an unknown state, or extra keys are refused", async () => {
  expect((await login({}, { status: 400 })).cb.status).toBe(502);
  expect((await login({}, { query: (s) => `error=access_denied&state=${s}` })).cb.status).toBe(403);
  expect((await login({}, { query: () => `code=c0de&state=${"A".repeat(22)}` })).cb.status).toBe(403);
  expect((await login({}, { query: (s) => `code=c0de&state=${s}&id=4242` })).cb.status).toBe(400);
});

it("a token without the id claim (only sub) is refused; one without a nonce passes (the manual flow does not promise it)", async () => {
  const { id: _id, ...noId } = claims("x");
  expect((await login(async () => jwt({ ...noId, nonce: undefined }))).cb.status).toBe(403);
  const { nonce: _n, ...noNonce } = claims("x");
  expect((await login(async () => jwt(noNonce))).cb.status).toBe(303);
});

it("a failed JWKS fetch refuses the login", async () => {
  const r = await runInDurableObject(env.STAR.getByName(KEY), async (_o, state) => {
    createProtocolTables(state.storage.sql);
    let nonce = "";
    const tg = fakeTelegram(() => jwt(claims(nonce)));
    const s = star((async (i: RequestInfo | URL, init?: RequestInit) => String(i) === OIDC_JWKS_URL ? new Response("", { status: 503 }) : tg(i, init)) as typeof fetch);
    const start = await serveMint(new Request(MINT), state.storage, s);
    const loc = new URL(start.headers.get("location")!);
    nonce = loc.searchParams.get("nonce")!;
    return (await serveMint(callback(`code=c0de&state=${loc.searchParams.get("state")}`, cookieOf(start)), state.storage, s)).status;
  });
  expect(r).toBe(403);
});

it("the start writes nothing server-side; an expired, tampered or foreign cookie is refused", async () => {
  const out = await runInDurableObject(env.STAR.getByName(KEY), async (_o, state) => {
    createProtocolTables(state.storage.sql);
    const tables = () => state.storage.sql.exec<{ n: number }>("select count(*) as n from sqlite_master").one().n;
    const seen = () => state.storage.sql.exec<{ n: number }>("select count(*) as n from login_seen").one().n;
    const before = [tables(), seen()];
    let nonce = "";
    const s = star(fakeTelegram(() => jwt(claims(nonce))));
    for (let i = 0; i < 50; i++) await serveMint(fromIp(`2001:db8::${i}`), state.storage, s);
    const after = [tables(), seen()];
    const start = await serveMint(new Request(MINT), state.storage, s);
    const loc = new URL(start.headers.get("location")!);
    nonce = loc.searchParams.get("nonce")!;
    const st = loc.searchParams.get("state")!;
    const cookie = cookieOf(start);
    const at = (c: string, when?: Date) => serveMint(callback(`code=c0de&state=${st}`, c), state.storage, s, when).then((r) => r.status);
    const flip = (c: string, i: number) => c.slice(0, i) + (c[i] === "A" ? "B" : "A") + c.slice(i + 1);
    const eq = cookie.indexOf("=") + 1;
    const foreign = star(fakeTelegram(() => jwt(claims(nonce))));
    return {
      before, after,
      expired: await at(cookie, new Date(Date.now() + 301_000)),
      tamperedVerifier: await at(flip(cookie, eq + 30)),
      tamperedExpiry: await at(cookie.replace(/\.(\d+)\./, (_m, d) => `.${Number(d) + 3600}.`)),
      otherSecret: await serveMint(callback(`code=c0de&state=${st}`, cookie), state.storage, { ...foreign, oidc: { ...CLIENT, clientSecret: "another-secret" } }).then((r) => r.status),
      good: await at(cookie),
    };
  });
  expect(out.after).toEqual(out.before);
  expect([out.expired, out.tamperedVerifier, out.tamperedExpiry, out.otherSecret]).toEqual([403, 403, 403, 403]);
  expect(out.good).toBe(303);
});

it("the state is bound to the browser: no cookie, or another login's cookie, is refused; success clears the cookie", async () => {
  expect((await login({}, { cookie: "" })).cb.status).toBe(403);
  expect((await login({}, { cookie: `__Host-funes-oidc=${"B".repeat(22)}` })).cb.status).toBe(403);
  const { cb } = await login({});
  expect(cb.status).toBe(303);
  expect(cb.headers.get("set-cookie")).toMatch(/^__Host-funes-oidc=; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=0/);
});

it("the start sets the signed state cookie host-only, Secure, HttpOnly, SameSite=Lax, for 300 s", async () => {
  const r = await fetchWorker(MINT);
  expect(r.headers.get("set-cookie")).toMatch(/^__Host-funes-oidc=[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{22}\.\d+\.[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=300$/);
});

it("a callback on a deployment with no OIDC client is refused with 404, and the widget still serves the bare page there", async () => {
  const noOidc = { host: HOST, loginKey: env.TELEGRAM_LOGIN_KEY, key: KEY, mintIds: ["4242"], botUsername: env.TELEGRAM_BOT_USERNAME };
  expect((await serveMint(new Request(`${MINT}?code=c&state=${"A".repeat(22)}`), {} as DurableObjectStorage, noOidc)).status).toBe(404);
  expect((await serveMint(new Request(MINT), {} as DurableObjectStorage, noOidc)).status).toBe(200);
});

it("with no injected fetch, the deployed default calls the global fetch unbound (workerd throws Illegal invocation otherwise)", async () => {
  const status = await runInDurableObject(env.STAR.getByName(KEY), async (_o, state) => {
    createProtocolTables(state.storage.sql);
    let nonce = "";
    const tg = fakeTelegram(() => jwt(claims(nonce)));
    vi.stubGlobal("fetch", function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      return tg(input, init);
    });
    try {
      const { fetch: _f, ...noFetch } = star(tg);
      const start = await serveMint(new Request(MINT), state.storage, noFetch);
      const loc = new URL(start.headers.get("location")!);
      nonce = loc.searchParams.get("nonce")!;
      return (await serveMint(callback(`code=c0de&state=${loc.searchParams.get("state")}`, cookieOf(start)), state.storage, noFetch)).status;
    } finally {
      vi.unstubAllGlobals();
    }
  });
  expect(status).toBe(303);
});

it("an id claim as a digit string is accepted; a refusal names the claims, never their values", async () => {
  expect((await login({ id: "4242" })).cb.status).toBe(303);
  const { cb, text } = await login(async (n) => jwt({ ...claims(n), id: undefined }));
  expect(cb.status).toBe(403);
  expect(text).toContain("claims: aud, exp, iat, iss, name, nonce, sub");
  expect(text).not.toContain("1234123412341234123");
  const off = await login({ id: 999 });
  expect(off.text).toContain("Telegram id 999 is not allowed");
});
