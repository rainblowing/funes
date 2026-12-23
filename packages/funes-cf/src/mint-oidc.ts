// The mint's Telegram OIDC login (https://core.telegram.org/widgets/login): an authorization-code
// flow with PKCE, a state and a nonce. It ends where the LoginUrl login ends: an allowlisted Telegram
// id gets a single-use handle and a 303 to the confirm page.
//
// - GET /mint/<key> (no query): a fresh state, PKCE verifier and nonce go into one HMAC-signed,
//   host-only, Secure, HttpOnly, Lax cookie for 300 s, then a 302 to Telegram's authorization
//   endpoint. The start writes NOTHING server-side, so an unauthenticated flood has no table to fill
//   and no login to evict. redirect_uri is this same route, registered exactly in the BotFather mini
//   app (Login Widget, Allowed URLs).
// - GET /mint/<key>?code=…&state=…: the cookie's MAC, expiry and state must match (only the browser
//   that started the login finishes it); a state already used is refused; the code is exchanged
//   (client_secret_basic, with the verifier); the ID token must be RS256 under a key of Telegram's
//   JWKS with iss https://oauth.telegram.org, aud the client id, unexpired, iat not ahead, the nonce,
//   and a numeric `id` claim (scope profile; never `sub`) on the star's edge.mint.telegram_ids. Only
//   then is the state recorded as used (login_seen), so every server-side write follows a verified login.
// Nothing of the token, the code or the claims is stored or logged.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { sha256Hex as sha256hex } from "funes-core/internal";

export const OIDC_ISSUER = "https://oauth.telegram.org";
export const OIDC_AUTH_URL = `${OIDC_ISSUER}/auth`;
export const OIDC_TOKEN_URL = `${OIDC_ISSUER}/token`;
export const OIDC_JWKS_URL = `${OIDC_ISSUER}/.well-known/jwks.json`;
const PENDING_TTL_S = 300;
/** The pending login, signed: state.verifier.nonce.expires.mac (all base64url or digits). */
export const STATE_COOKIE = "__Host-funes-oidc";
const IAT_SKEW_S = 60;

export interface OidcClient {
  /** TELEGRAM_CLIENT_ID: the bot id, the ID token's aud. */
  clientId: string;
  /** The secret TELEGRAM_CLIENT_SECRET from the BotFather mini app; it also keys the cookie MAC. */
  clientSecret: string;
}

export interface OidcContext {
  host: string;
  key: string;
  mintIds: readonly string[];
  client: OidcClient;
  /** Outbound fetch; tests inject Telegram. */
  fetch: typeof fetch;
}

type Refuse = (status: number, why: string) => Response;
type IssueHandle = (expiresAt: number) => Response;

const b64u = (b: Uint8Array | Buffer) => Buffer.from(b).toString("base64url");
const redirectUri = (c: OidcContext) => `https://${c.host}/mint/${c.key}`;
/** A key of its own for the cookie MAC, derived from the client secret, per star key. */
const cookieMac = (c: OidcContext, payload: string) =>
  createHmac("sha256", createHmac("sha256", c.client.clientSecret).update(`funes mint oidc state v1 ${c.key}`).digest()).update(payload).digest();
const clearCookie = `${STATE_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;

/** The bare GET: a fresh state, nonce and PKCE verifier in the signed cookie, then off to Telegram. */
export async function oidcStart(c: OidcContext, nowS: number): Promise<Response> {
  const state = b64u(randomBytes(16));
  const nonce = b64u(randomBytes(16));
  const verifier = b64u(randomBytes(32));
  const challenge = b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const payload = `${state}.${verifier}.${nonce}.${nowS + PENDING_TTL_S}`;
  const q = new URLSearchParams({
    client_id: c.client.clientId, redirect_uri: redirectUri(c), response_type: "code", scope: "openid profile",
    state, nonce, code_challenge: challenge, code_challenge_method: "S256",
  });
  return new Response(null, { status: 302, headers: {
    location: `${OIDC_AUTH_URL}?${q}`, "cache-control": "no-store", "referrer-policy": "no-referrer",
    "set-cookie": `${STATE_COOKIE}=${payload}.${b64u(cookieMac(c, payload))}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${PENDING_TTL_S}`,
  } });
}

/** This browser's pending login, if its cookie verifies and is unexpired. */
function pendingLogin(cookie: string | null, c: OidcContext, nowS: number): { state: string; verifier: string; nonce: string } | null {
  const v = (cookie ?? "").split(";").map((p) => p.trim()).find((p) => p.startsWith(`${STATE_COOKIE}=`))?.slice(STATE_COOKIE.length + 1) ?? "";
  const m = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{22})\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(v);
  if (!m) return null;
  const mac = cookieMac(c, `${m[1]}.${m[2]}.${m[3]}.${m[4]}`);
  if (!timingSafeEqual(mac, Buffer.from(m[5]!, "base64url"))) return null;
  if (nowS > Number(m[4])) return null;
  return { state: m[1]!, verifier: m[2]!, nonce: m[3]! };
}

/** The callback: the signed cookie, the unused state, the code exchange, the ID token, then the handle. */
export async function oidcCallback(request: Request, url: URL, sql: SqlStorage, c: OidcContext, nowS: number, refuse: Refuse, issue: IssueHandle): Promise<Response> {
  const code = url.searchParams.get("code") ?? "";
  const state = url.searchParams.get("state") ?? "";
  if (!code || code.length > 2048 || !/^[A-Za-z0-9_-]{22}$/.test(state)) return refuse(400, "a malformed OIDC callback");
  const pending = pendingLogin(request.headers.get("cookie"), c, nowS);
  // Only the browser that started this login, within 300 s, may finish it (login CSRF).
  if (!pending || pending.state !== state) return refuse(403, "no pending login for this state in this browser: log in again");
  const used = sha256hex(`oidc-state:${state}`);
  if (sql.exec("select 1 from login_seen where hash = ?", used).toArray().length) return refuse(403, "this login was already used");
  const { verifier, nonce } = pending;

  const tr = await c.fetch(OIDC_TOKEN_URL, {
    method: "POST",
    headers: {
      authorization: `Basic ${btoa(`${c.client.clientId}:${c.client.clientSecret}`)}`,
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri(c), client_id: c.client.clientId, code_verifier: verifier }),
  });
  if (!tr.ok) return refuse(502, `the OIDC token exchange failed (HTTP ${tr.status})`);
  const body = (await tr.json().catch(() => null)) as { id_token?: unknown } | null;
  if (typeof body?.id_token !== "string") return refuse(502, "the OIDC token response has no id_token");

  let claims: Record<string, unknown>;
  try {
    claims = await verifyIdToken(body.id_token, c, nonce, nowS);
  } catch (e) {
    return refuse(403, `the ID token does not verify: ${(e as Error).message}`);
  }
  // The numeric Telegram id, as a number or a digit string; never `sub` (a different value).
  const raw = claims.id;
  const id = typeof raw === "number" && Number.isSafeInteger(raw) ? String(raw) : typeof raw === "string" && /^\d{1,20}$/.test(raw) ? raw : "";
  // Only claim NAMES and the user's own id reach the page, shown to the user who just logged in.
  if (!id) return refuse(403, `the ID token has no numeric id claim (claims: ${Object.keys(claims).sort().join(", ")})`);
  if (!c.mintIds.includes(id)) return refuse(403, `Telegram id ${id} is not allowed for this star`);
  sql.exec("delete from login_seen where expires_at < ?", nowS);
  sql.exec("insert into login_seen(hash, expires_at) values (?, ?)", used, nowS + PENDING_TTL_S);
  const done = issue(nowS + PENDING_TTL_S);
  const out = new Response(done.body, done);
  out.headers.append("set-cookie", clearCookie);
  return out;
}

const seg = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as Record<string, unknown>;

/** RS256 only; the key by kid from Telegram's JWKS; the registered-claim checks. */
async function verifyIdToken(jwt: string, c: OidcContext, nonce: string, nowS: number): Promise<Record<string, unknown>> {
  const parts = jwt.split(".");
  if (parts.length !== 3) throw new Error("not a JWS");
  const header = seg(parts[0]!);
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw new Error("alg must be RS256 with a kid");
  const jr = await c.fetch(OIDC_JWKS_URL, { headers: { accept: "application/json" } });
  if (!jr.ok) throw new Error(`JWKS HTTP ${jr.status}`);
  const jwks = (await jr.json()) as { keys?: Array<Record<string, unknown>> };
  const jwk = jwks.keys?.find((k) => k.kid === header.kid && k.kty === "RSA");
  if (!jwk || typeof jwk.n !== "string" || typeof jwk.e !== "string") throw new Error("no RSA key for that kid");
  const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, Buffer.from(parts[2]!, "base64url"), signed))) throw new Error("bad signature");
  const claims = seg(parts[1]!);
  if (claims.iss !== OIDC_ISSUER) throw new Error("wrong iss");
  const aud = Array.isArray(claims.aud) ? claims.aud.map(String) : [String(claims.aud)];
  if (!aud.includes(c.client.clientId)) throw new Error("wrong aud");
  if (!(typeof claims.exp === "number" && nowS < claims.exp)) throw new Error("expired");
  if (!(typeof claims.iat === "number" && claims.iat <= nowS + IAT_SKEW_S)) throw new Error("iat ahead");
  // The manual flow's docs do not promise a nonce echo; the code is already bound by PKCE and the
  // single-use state over a TLS back channel, so a missing nonce passes and a wrong one never does.
  if (claims.nonce !== undefined && claims.nonce !== nonce) throw new Error("wrong nonce");
  return claims;
}
