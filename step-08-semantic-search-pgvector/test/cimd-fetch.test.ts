import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource, isAllowedMetadataUrl } from "../src/cimd-fetch";

// Our downloader for Client ID Metadata Documents must never follow a redirect, but must let a
// 304 Not Modified through, because Better Auth revalidates a cached document with If-None-Match.
const URL_OF_CLIENT = "https://client.example/oauth/client.json";

function answerWith(status: number, headers: Record<string, string> = {}) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(status === 304 ? null : "{}", { status, headers }));
}

afterEach(() => vi.restoreAllMocks());

describe("redirects", () => {
  it.each([301, 302, 303, 307, 308])("refuses HTTP %i and does not follow it", async (status) => {
    const spy = answerWith(status, { location: "https://elsewhere.example/client.json" });

    await expect(fetchClientMetadataResource(URL_OF_CLIENT)).rejects.toThrow(/redirect/i);

    // One request only: the Location address was never fetched.
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
  });

  it("lets 304 Not Modified through, and sends the validator it was given", async () => {
    const spy = answerWith(304, { etag: '"abc"' });

    const response = await fetchClientMetadataResource(URL_OF_CLIENT, { headers: { "If-None-Match": '"abc"' } });

    expect(response.status).toBe(304);
    const sent = spy.mock.calls[0]?.[1] as RequestInit;
    expect(new Headers(sent.headers).get("if-none-match")).toBe('"abc"');
    expect(sent.redirect).toBe("manual");
  });

  it("returns an ordinary 200 untouched", async () => {
    answerWith(200, { "content-type": "application/json" });
    const response = await fetchClientMetadataResource(URL_OF_CLIENT);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("{}");
  });
});

describe("addresses it will not fetch", () => {
  it.each([
    "http://client.example/client.json",
    "https://user:secret@client.example/client.json",
    "https://client.example:8443/client.json",
    "https://localhost/client.json",
    "https://127.0.0.1/client.json",
    "https://10.1.2.3/client.json",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/client.json",
    "https://printer.local/client.json",
  ])("never sends a request to %s", async (address) => {
    const spy = answerWith(200);
    await expect(fetchClientMetadataResource(address)).rejects.toThrow(/public HTTPS/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("accepts a plain public HTTPS address, with or without the default port", () => {
    expect(isAllowedMetadataUrl(new URL("https://chatgpt.com/oauth/client.json"))).toBe(true);
    expect(isAllowedMetadataUrl(new URL("https://client.example:443/client.json"))).toBe(true);
  });
});
