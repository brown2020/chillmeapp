import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSessionCookie } from "./session-client";

type Call = { method: string; body?: string };

let calls: Call[];
let sessionUid: string | null;
let postStatuses: number[];

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  calls = [];
  sessionUid = null;
  postStatuses = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      calls.push({ method, body: init.body as string | undefined });
      if (method === "GET") {
        return sessionUid
          ? json(200, { uid: sessionUid })
          : json(401, { error: "Unauthorized" });
      }
      const status = postStatuses.shift() ?? 200;
      return json(status, status === 200 ? { status: "ok" } : {});
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const tokens = () =>
  vi.fn(async (forceRefresh?: boolean) =>
    forceRefresh ? "fresh-token" : "cached-token",
  );

describe("ensureSessionCookie", () => {
  it("keeps a valid session for the same user without a new exchange", async () => {
    sessionUid = "user-1";
    const getIdToken = tokens();

    await ensureSessionCookie("user-1", getIdToken);

    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    expect(getIdToken).not.toHaveBeenCalled();
  });

  it("exchanges a token when the session belongs to someone else", async () => {
    sessionUid = "user-2";

    await ensureSessionCookie("user-1", tokens());

    expect(calls.map((c) => c.method)).toEqual(["GET", "POST"]);
    expect(calls[1].body).toContain("cached-token");
  });

  it("shares one exchange between concurrent callers", async () => {
    const getIdToken = tokens();

    await Promise.all([
      ensureSessionCookie("user-1", getIdToken),
      ensureSessionCookie("user-1", getIdToken),
    ]);

    expect(calls.map((c) => c.method)).toEqual(["GET", "POST"]);
    expect(getIdToken).toHaveBeenCalledTimes(1);
  });

  it("retries once with a refreshed token when the exchange is rejected", async () => {
    postStatuses = [401, 200];

    await ensureSessionCookie("user-1", tokens());

    expect(calls.map((c) => c.method)).toEqual(["GET", "POST", "POST"]);
    expect(calls[2].body).toContain("fresh-token");
  });

  it("fails when the refreshed token is rejected too", async () => {
    postStatuses = [401, 401];

    await expect(ensureSessionCookie("user-1", tokens())).rejects.toThrow(
      "Failed to sync session cookie",
    );
    sessionUid = "user-1";
    await ensureSessionCookie("user-1", tokens());
    expect(calls.map((c) => c.method)).toEqual(["GET", "POST", "POST", "GET"]);
  });
});
