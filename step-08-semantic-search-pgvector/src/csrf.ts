// CSRF protection for our three forms (sign-in, company picker, consent).
//
// A page on another site must not be able to submit these forms for a signed-in user. Two checks:
//  1. The browser's Origin header must be this server. Browsers always send it on a form POST.
//  2. A "double-submit" token: a random value goes in a cookie, and the form carries an HMAC of it
//     made with the server secret. An attacker can neither read the victim's cookie nor forge the HMAC.
// The token never appears in a URL: it travels in a cookie and in the POST body.

const encoder = new TextEncoder();

function toBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  let text = "";
  for (const byte of new Uint8Array(bytes)) text += String.fromCharCode(byte);
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function sign(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toBase64Url(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

// Compares in constant time, so the response time reveals nothing about how much matched.
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

// "__Host-" makes the browser refuse the cookie unless it is Secure, sitewide and set by this host
// itself. It needs HTTPS, so it is only used on the deployed address.
function cookieName(baseURL: string): string {
  return baseURL.startsWith("https:") ? "__Host-csrf" : "csrf";
}

function readNonce(request: Request, baseURL: string): string | undefined {
  const name = cookieName(baseURL);
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, value] = part.trim().split("=");
    if (key === name && value && /^[A-Za-z0-9_-]{20,64}$/.test(value)) return value;
  }
  return undefined;
}

// The token to put in a form, and the cookie to set if the browser has no nonce yet.
export async function issueCsrf(request: Request, secret: string, baseURL: string): Promise<{ token: string; setCookie?: string }> {
  const existing = readNonce(request, baseURL);
  const nonce = existing ?? toBase64Url(crypto.getRandomValues(new Uint8Array(24)));
  const token = await sign(secret, `csrf:${nonce}`);
  if (existing) return { token };
  const secure = baseURL.startsWith("https:") ? "; Secure" : "";
  // Lax, not Strict: the person arrives from claude.ai (another site), and a Strict cookie would
  // be withheld on that first navigation. Lax still blocks cross-site POSTs, which is what matters.
  return { token, setCookie: `${cookieName(baseURL)}=${nonce}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600${secure}` };
}

// Why a POST was refused. Safe to log: a code only, never a token, cookie or value from the request.
export type CsrfFailure = "csrf_origin_missing" | "csrf_origin_null" | "csrf_origin_mismatch" | "csrf_cookie_missing" | "csrf_token_missing" | "csrf_token_mismatch";

// Undefined only for a POST that came from our own pages: right Origin, and a token that matches
// the cookie. Otherwise, the first check that failed.
export async function checkCsrf(request: Request, formToken: unknown, secret: string, baseURL: string): Promise<CsrfFailure | undefined> {
  const origin = request.headers.get("origin");
  if (origin === null) return "csrf_origin_missing";
  // "null" is what a browser sends from a sandboxed frame, or from a page whose Referrer-Policy is
  // "no-referrer". It proves nothing about where the form came from, so it is never accepted.
  if (origin === "null") return "csrf_origin_null";
  if (origin !== new URL(baseURL).origin) return "csrf_origin_mismatch";
  const nonce = readNonce(request, baseURL);
  if (!nonce) return "csrf_cookie_missing";
  if (typeof formToken !== "string" || !formToken) return "csrf_token_missing";
  return sameText(formToken, await sign(secret, `csrf:${nonce}`)) ? undefined : "csrf_token_mismatch";
}
