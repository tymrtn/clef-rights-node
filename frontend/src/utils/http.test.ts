import { afterEach, describe, expect, it, vi } from "vitest";

import { checkedJson, RequestError, sessionRequest } from "./http";

afterEach(() => { vi.unstubAllGlobals(); });

describe("sessionRequest", () => {
  it("sends the session with a JSON body and keeps a structured refusal", async () => {
    const detail = { message: "Your choices changed since this page loaded", currentVersion: 3 };
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ detail }), { status: 409 }));
    vi.stubGlobal("fetch", fetcher);
    const error = await sessionRequest<never>("https://node.example.test/", "session-1", "/v1/example", { method: "PUT", body: { value: 1 } })
      .catch((caught: RequestError) => caught);
    expect(fetcher).toHaveBeenCalledWith("https://node.example.test/v1/example", {
      method: "PUT", headers: { "X-Session-Id": "session-1", "Content-Type": "application/json" }, body: '{"value":1}' });
    expect(error).toBeInstanceOf(RequestError);
    expect(error.message).toBe(detail.message);
    expect(error.status).toBe(409);
    expect(error.detail).toEqual(detail);
  });

  it("reads JSON on success and names the status when the error has no detail", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"ok":true}', { status: 201 })));
    await expect(sessionRequest("", "session-1", "/v1/example")).resolves.toEqual({ ok: true });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<h1>Bad gateway</h1>", { status: 502 })));
    await expect(sessionRequest("", "session-1", "/v1/example")).rejects.toThrow("Request failed (502)");
  });
});

describe("checkedJson", () => {
  it("returns successful JSON", async () => {
    await expect(checkedJson(new Response('{"ok":true}', { status: 200 }), "Request")).resolves.toEqual({ ok: true });
  });

  it("preserves JSON error details", async () => {
    await expect(checkedJson(new Response('{"detail":"unavailable"}', { status: 503 }), "Request")).rejects.toThrow(
      "Request failed (503): unavailable",
    );
  });

  it("reports HTML and empty error responses by status", async () => {
    await expect(checkedJson(new Response("<h1>Bad gateway</h1>", { status: 502 }), "Request")).rejects.toThrow(
      "Request failed (502)",
    );
    await expect(checkedJson(new Response(null, { status: 504 }), "Request")).rejects.toThrow("Request failed (504)");
  });
});
