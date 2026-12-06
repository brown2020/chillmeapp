async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = 8000,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function syncSessionCookie(idToken: string): Promise<void> {
  const response = await fetchWithTimeout("/api/auth/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idToken }),
    credentials: "same-origin",
  });

  if (!response.ok) {
    throw new Error("Failed to sync session cookie");
  }
}

/** uid of this browser's valid server session, or null if there is none. */
export async function getSessionUid(): Promise<string | null> {
  try {
    const response = await fetchWithTimeout("/api/auth/session", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { uid?: unknown };
    return typeof body.uid === "string" ? body.uid : null;
  } catch {
    return null;
  }
}

const pendingSessions = new Map<string, Promise<void>>();

/**
 * Makes sure the server session cookie belongs to `uid`. Identity Toolkit
 * rejects repeated session exchanges of one cached ID token with
 * TOKEN_EXPIRED, so this exchanges only when no valid session exists, shares
 * one exchange between concurrent callers, and retries once with a freshly
 * minted token.
 */
export function ensureSessionCookie(
  uid: string,
  getIdToken: (forceRefresh?: boolean) => Promise<string>,
): Promise<void> {
  const pending = pendingSessions.get(uid);
  if (pending) return pending;

  const session = (async () => {
    if ((await getSessionUid()) === uid) return;
    try {
      await syncSessionCookie(await getIdToken());
    } catch {
      await syncSessionCookie(await getIdToken(true));
    }
  })().finally(() => {
    pendingSessions.delete(uid);
  });
  pendingSessions.set(uid, session);
  return session;
}

export async function clearSessionCookie(): Promise<void> {
  try {
    await fetchWithTimeout("/api/auth/session", {
      method: "DELETE",
      credentials: "same-origin",
    });
  } catch (error) {
    console.warn(
      "[auth] session-clear:",
      error instanceof Error ? error.name : "unknown",
    );
  }
}
