import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// How Better Auth downloads a client's Client ID Metadata Document (the JSON file a client such
// as ChatGPT publishes at its client_id URL). The package's own Node fetcher pins DNS answers with
// node:dns and node:tls, which Workers cannot do, so this is the Workers version.
//
// What it enforces:
// - HTTPS only, on port 443, with no user:password in the address, and never to a localhost,
//   .local or private-address IP literal.
// - Redirects are refused: the request is sent with redirect: "manual", and any 3xx answer
//   (301, 302, 303, 307, 308 and the rest) is turned into an error. A document that moves is not
//   trusted, because a redirect could land on an address that was never checked.
// - The one 3xx that is allowed is 304 Not Modified. It is the normal answer to the revalidation
//   request Better Auth sends with If-None-Match, and it carries no redirect, so it passes through.
// - A 5 second limit, so a slow client site cannot hold a sign-in open.
//
// What it cannot do on Workers: choose the IP address to connect to. Workers' fetch() runs on
// Cloudflare's network and cannot reach private networks, which covers most of what DNS pinning
// protects against, but the checks below on the hostname are the only ones this code can make.
const TIMEOUT_MS = 5_000;

const PRIVATE_IPV4 = /^(0\.|10\.|127\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;

export function isAllowedMetadataUrl(url: URL): boolean {
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== "443") return false;
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (host.startsWith("[")) return false; // IPv6 literals are not accepted
  if (PRIVATE_IPV4.test(host)) return false;
  return true;
}

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!isAllowedMetadataUrl(url)) {
    throw new Error("Client metadata URLs must be public HTTPS addresses.");
  }
  const response = await fetch(url, {
    ...init,
    redirect: "manual",
    signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status >= 300 && response.status < 400 && response.status !== 304) {
    throw new Error(`Client metadata URL answered with a redirect (HTTP ${response.status}); redirects are not followed.`);
  }
  return response;
};
