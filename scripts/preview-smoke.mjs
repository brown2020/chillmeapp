#!/usr/bin/env node
/* global process, console, URL, fetch, AbortSignal */
// Signed-in smoke test against a deployed Vercel preview (real Firebase, real
// server routes, real browser). This is the pre-main gate: it never skips.
// Missing E2E_* credentials, a failed sign-in, any 5xx, an unexpected status,
// a missing browser, or zero signed-in checks all fail the run. Secrets are
// never printed.
//
// Usage: PREVIEW_URL=https://... node scripts/preview-smoke.mjs
// Config: scripts/preview-smoke.config.json (routes and pages to exercise).
import { readFileSync, appendFileSync } from "node:fs";
import { createHmac } from "node:crypto";

const cfg = JSON.parse(
  readFileSync(new URL("./preview-smoke.config.json", import.meta.url), "utf8"),
);
const base = (
  process.env.PREVIEW_URL ||
  process.env.PLAYWRIGHT_BASE_URL ||
  ""
).replace(/\/$/, "");
const required = ["E2E_EMAIL", "E2E_PASSWORD", ...(cfg.requires || [])];
const missing = required.filter((k) => !process.env[k]?.trim());
const results = [];
let failed = false;

function fail(msg) {
  failed = true;
  console.error(`FAIL ${msg}`);
}
function record(kind, name, ok, detail) {
  results.push({ kind, name, ok, detail });
  if (!ok) fail(`${kind} ${name}: ${detail}`);
  return ok;
}
function finish() {
  const signedIn = results.filter((r) => r.kind === "signed-in" && r.ok).length;
  if (signedIn === 0) fail("no signed-in checks passed");
  const lines = results.map(
    (r) => `${r.ok ? "PASS" : "FAIL"} ${r.kind} ${r.name}: ${r.detail}`,
  );
  const summary = [
    `## Preview smoke (signed in)`,
    `Target: ${base || "(none)"}`,
    `Signed-in checks passed: ${signedIn}`,
    "",
    ...lines.map((l) => `- ${l}`),
  ].join("\n");
  console.log(summary);
  console.log(`SIGNED_IN_CHECKS_PASSED=${signedIn}`);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `signed_in=${signedIn}\nresult=${failed ? "failure" : "success"}\n`,
    );
  process.exit(failed ? 1 : 0);
}

if (!base) {
  fail("PREVIEW_URL is not set");
  finish();
}
if (missing.length) {
  fail(
    `missing required secrets: ${missing.join(", ")} (set them as GitHub Actions repo secrets)`,
  );
  finish();
}

// A well-formed but unsigned JWT: it must be rejected by verification itself.
const FORGED =
  "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJwcmV2aWV3LXNtb2tlIn0.forged-signature-preview-smoke";
const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET?.trim();
const jar = new Map();
const sessionCookieNames = new Set();
const setCookies = (res) => res.headers.getSetCookie?.() || [];
function keep(res, into = jar) {
  const names = [];
  for (const c of setCookies(res)) {
    const [pair] = c.split(";");
    const i = pair.indexOf("=");
    if (i > 0) {
      const name = pair.slice(0, i).trim();
      into.set(name, pair.slice(i + 1).trim());
      names.push(name);
    }
  }
  return names;
}
const fill = (v, vars) =>
  typeof v === "string"
    ? v.replace(/\{\{([\w:-]+)\}\}/g, (_, k) =>
        k.startsWith("COOKIE:")
          ? (jar.get(k.slice(7)) ?? "")
          : (vars[k] ?? process.env[k] ?? ""),
      )
    : Array.isArray(v)
      ? v.map((x) => fill(x, vars))
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v).map(([k, x]) => [k, fill(x, vars)]),
          )
        : v;

async function call(
  path,
  { method = "GET", body, token, cookies = jar, headers = {} } = {},
) {
  const h = {
    origin: base,
    referer: base + "/",
    "user-agent": "preview-smoke",
    ...headers,
  };
  if (bypass) h["x-vercel-protection-bypass"] = bypass;
  if (token) h.authorization = `Bearer ${token}`;
  const ck = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  if (ck) h.cookie = ck;
  let payload;
  if (body !== undefined) {
    h["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  return fetch(base + path, {
    method,
    headers: h,
    body: payload,
    redirect: "manual",
    signal: AbortSignal.timeout(60000),
  });
}

// Relative Location of a redirect, so expectations do not depend on the host.
function locationOf(res) {
  const loc = res.headers.get("location");
  if (!loc) return null;
  const u = new URL(loc, base);
  return u.origin === new URL(base).origin ? u.pathname + u.search : loc;
}

// Verifies status, body text, redirect target and cleared cookies of one
// response against an expectation block from the config.
async function verify(res, exp) {
  const problems = [];
  if (res.status >= 500) problems.push("server error");
  if (!exp.status.includes(res.status))
    problems.push(`expected ${exp.status.join("/")}`);
  if (exp.location !== undefined && locationOf(res) !== exp.location)
    problems.push(`redirected to ${locationOf(res) ?? "(none)"}`);
  const text = await res.text();
  if (exp.contains && !text.includes(exp.contains))
    problems.push("expected content missing");
  if (exp.clearsSession) {
    const cleared = setCookies(res).some((c) =>
      [...sessionCookieNames].some(
        (n) => c.startsWith(`${n}=;`) && /max-age=0/i.test(c),
      ),
    );
    if (!cleared) problems.push("session cookie not cleared");
  }
  const loc = locationOf(res);
  const detail = `HTTP ${res.status}${loc ? ` -> ${loc}` : ""}${problems.length ? ` (${problems.join(", ")})` : ""}${process.env.PREVIEW_SMOKE_DEBUG ? " " + text.slice(0, 140).replace(/\s+/g, " ") : ""}`;
  return { ok: problems.length === 0, detail };
}

async function apiKey() {
  if (process.env.E2E_FIREBASE_API_KEY) return process.env.E2E_FIREBASE_API_KEY;
  if (cfg.firebaseApiKey) return cfg.firebaseApiKey;
  // Read the public web key from the preview's own bundle, so the test uses
  // exactly the Firebase project this deployment is built against.
  for (const p of cfg.keyPages || ["/", "/login", "/signin", "/auth"]) {
    const res = await call(p);
    if (res.status >= 400) continue;
    const html = await res.text();
    const m = html.match(/AIza[0-9A-Za-z_-]{35}/);
    if (m) return m[0];
    for (const src of [
      ...new Set(html.match(/\/_next\/static\/[^"']+\.js/g) || []),
    ]) {
      const js = await (await call(src)).text();
      const k = js.match(/AIza[0-9A-Za-z_-]{35}/);
      if (k) return k[0];
    }
  }
  return null;
}

// Signs in through the real UI in Chromium and checks signed-in-only content
// that is rendered from session-verified server actions.
async function runUi(ui, gateJar) {
  let chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    record(
      "setup",
      "browser",
      false,
      "playwright is not installed (npm ci, then npx playwright install chromium)",
    );
    return;
  }
  const browser = await chromium.launch();
  const origin = new URL(base).origin;
  const timeout = ui.timeoutMs || 45000;
  async function newContext() {
    const ctx = await browser.newContext();
    ctx.setDefaultTimeout(timeout);
    ctx.setDefaultNavigationTimeout(timeout);
    const gate = [...gateJar].map(([name, value]) => ({
      name,
      value,
      url: origin,
    }));
    if (gate.length) await ctx.addCookies(gate);
    // The bypass header only goes to the preview, never to Firebase or others.
    if (bypass)
      await ctx.route(
        (u) => u.origin === origin,
        (route) =>
          route.continue({
            headers: {
              ...route.request().headers(),
              "x-vercel-protection-bypass": bypass,
            },
          }),
      );
    return ctx;
  }
  const at = (page) => {
    const u = new URL(page.url());
    return u.pathname + u.search;
  };
  const alerts = (page) =>
    page.locator('[role="alert"]:not(#__next-route-announcer__)');

  try {
    const ctx = await newContext();
    const page = await ctx.newPage();
    const serverErrors = [];
    // Failure context only: app auth log codes and session-route traffic.
    const trace = [];
    const started = Date.now();
    const stamp = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
    const sessionPath = cfg.session?.path;
    page.on("console", (m) => {
      const t = m.text();
      if (t.startsWith("[auth]")) trace.push(`${stamp()} ${t.slice(0, 80)}`);
    });
    page.on("response", (r) => {
      const u = new URL(r.url());
      if (r.status() >= 500 && u.origin === origin)
        serverErrors.push(`${r.status()} ${u.pathname}`);
      if (u.origin === origin && u.pathname === sessionPath)
        trace.push(`${stamp()} ${r.request().method()} session ${r.status()}`);
    });
    page.on("requestfailed", (r) => {
      const u = new URL(r.url());
      if (u.origin === origin && u.pathname === sessionPath)
        trace.push(
          `${stamp()} ${r.method()} session failed ${r.failure()?.errorText ?? ""}`,
        );
    });
    page.on("framenavigated", (f) => {
      if (f === page.mainFrame()) trace.push(`${stamp()} at ${at(page)}`);
    });
    const withTrace = (detail) =>
      `${detail}; trace: ${trace.join(" | ") || "(empty)"}`;

    const si = ui.signIn;
    let signedIn = false;
    try {
      await page.goto(base + si.path);
      await page.locator(si.email).fill(process.env.E2E_EMAIL);
      await page.locator(si.password).fill(process.env.E2E_PASSWORD);
      await page.locator(si.submit).click();
      await page.waitForURL((u) => u.pathname === si.landing);
      const names = (await ctx.cookies(origin)).map((c) => c.name);
      signedIn = [...sessionCookieNames].some((n) => names.includes(n));
      record(
        "setup",
        "UI sign-in",
        signedIn,
        signedIn
          ? `landed on ${at(page)} with the session cookie`
          : withTrace("no session cookie after sign-in"),
      );
    } catch {
      record(
        "setup",
        "UI sign-in",
        false,
        withTrace(`did not reach ${si.landing} (at ${at(page)})`),
      );
    }

    for (const p of signedIn ? ui.pages : []) {
      const name = `UI ${p.path} (${p.note})`;
      const errorsBefore = serverErrors.length;
      try {
        await page.goto(base + p.path);
        if (at(page) !== p.path) {
          record(
            "signed-in",
            name,
            false,
            withTrace(`redirected to ${at(page)}`),
          );
          continue;
        }
        if (p.waitGone)
          await page
            .getByText(p.waitGone, { exact: true })
            .waitFor({ state: "hidden" });
        const missingItems = [];
        for (const item of p.visible || []) {
          try {
            await page
              .locator(fill(item.selector, {}))
              .first()
              .waitFor({ state: "visible" });
          } catch {
            missingItems.push(item.label);
          }
        }
        if (p.anyVisible) {
          // Selector engines like text= cannot be joined with commas.
          const any = p.anyVisible
            .map((i) => page.locator(i.selector))
            .reduce((a, b) => a.or(b));
          try {
            await any.first().waitFor({ state: "visible" });
          } catch {
            missingItems.push(p.anyVisible.map((i) => i.label).join(" or "));
          }
        }
        const alertCount = await alerts(page).count();
        const newErrors = serverErrors.slice(errorsBefore);
        const problems = [
          ...missingItems.map((m) => `missing ${m}`),
          ...(alertCount ? [`${alertCount} error alert(s) shown`] : []),
          ...newErrors.map((e) => `server error ${e}`),
        ];
        record(
          "signed-in",
          name,
          problems.length === 0,
          problems.length
            ? withTrace(`${problems.join(", ")}, ended at ${at(page)}`)
            : `shows ${[...(p.visible || []), ...(p.anyVisible ? [{ label: p.anyVisible.map((i) => i.label).join(" or ") }] : [])].map((i) => i.label).join(", ")}`,
        );
      } catch {
        record(
          "signed-in",
          name,
          false,
          withTrace(`page did not load (at ${at(page)})`),
        );
      }
    }
    await ctx.close();

    for (const p of ui.signedOut || []) {
      const name = `UI ${p.path} (${p.note})`;
      const out = await newContext();
      const outPage = await out.newPage();
      try {
        await outPage.goto(base + p.path);
        await outPage.waitForURL((u) => u.pathname + u.search === p.landing);
        await outPage.locator(p.visible.selector).waitFor({ state: "visible" });
        record("signed-out", name, true, `redirected to ${at(outPage)}`);
      } catch {
        record(
          "signed-out",
          name,
          false,
          `expected ${p.landing} with ${p.visible.label}, at ${at(outPage)}`,
        );
      }
      await out.close();
    }
  } finally {
    await browser.close();
  }
}

try {
  if (cfg.gate) {
    const res = await call(cfg.gate.path, {
      method: cfg.gate.method || "POST",
      body: fill(cfg.gate.body, {}),
    });
    keep(res);
    const ok = (cfg.gate.expect || [200, 204, 302, 303, 307]).includes(
      res.status,
    );
    record("setup", "site gate", ok, `HTTP ${res.status}`);
    if (!ok) finish();
  }
  if (cfg.gateCookie) {
    // Apps whose site gate cookie is an HMAC of a constant keyed by the password.
    const v = createHmac("sha256", process.env[cfg.gateCookie.secretEnv])
      .update(cfg.gateCookie.message)
      .digest("base64url");
    jar.set(cfg.gateCookie.name, v);
    record("setup", "site gate cookie", true, "derived from E2E_SITE_PASSWORD");
  }
  for (const p of cfg.prime || []) keep(await call(p));
  const gateJar = new Map(jar);

  const key = await apiKey();
  if (!key) {
    fail("could not find the Firebase web API key in the preview");
    finish();
  }
  const si = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${key}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", referer: base + "/" },
      body: JSON.stringify({
        email: process.env.E2E_EMAIL,
        password: process.env.E2E_PASSWORD,
        returnSecureToken: true,
      }),
    },
  );
  const sj = await si.json();
  const token = sj.idToken;
  record(
    "setup",
    "Firebase sign-in",
    Boolean(token),
    token ? "ID token issued" : sj.error?.message || `HTTP ${si.status}`,
  );
  if (!token) finish();
  const vars = { ID_TOKEN: token, UID: sj.localId };

  if (cfg.session) {
    const s = cfg.session;
    const method = s.method || "POST";
    const res = await call(s.path, {
      method,
      body: fill(s.body, vars),
      token: s.bearer ? token : undefined,
      headers: fill(s.headers, vars),
    });
    for (const n of keep(res)) sessionCookieNames.add(n);
    const ok =
      res.status < 300 &&
      !(s.requireCookie !== false && sessionCookieNames.size === 0);
    record(
      "signed-in",
      `${method} ${s.path} (session)`,
      ok,
      `HTTP ${res.status}`,
    );
    if (!ok) finish();
    if (s.forgedCheck !== false) {
      const bad = await call(s.path, {
        method,
        body: fill(s.body, { ...vars, ID_TOKEN: FORGED }),
        cookies: gateJar,
        headers: fill(s.headers, vars),
      });
      const v = await verify(bad, { status: s.signedOut || [400, 401, 403] });
      record("signed-out", `${s.path} with forged token`, v.ok, v.detail);
    }
  }

  for (const c of cfg.checks || []) {
    const method = c.method || "GET";
    const name = `${method} ${c.path}${c.note ? ` (${c.note})` : ""}`;
    const req = {
      method,
      body: fill(c.body, vars),
      headers: fill(c.headers, vars),
    };
    const useToken = c.auth === "bearer";
    const res = await call(fill(c.path, vars), {
      ...req,
      token: useToken ? token : undefined,
      cookies: jar,
    });
    const v = await verify(res, {
      status: c.expect,
      location: c.location,
      contains: fill(c.contains, vars),
    });
    record("signed-in", name, v.ok, v.detail);

    const out = await call(fill(c.path, vars), { ...req, cookies: gateJar });
    const vo = await verify(out, {
      status: c.signedOut,
      location: c.signedOutLocation,
      contains: c.signedOutContains,
    });
    record("signed-out", `${method} ${c.path}`, vo.ok, vo.detail);

    if (c.forged) {
      const forgedJar = new Map(gateJar);
      for (const n of sessionCookieNames) forgedJar.set(n, FORGED);
      const fr = await call(fill(c.path, vars), {
        ...req,
        cookies: forgedJar,
      });
      const vf = await verify(fr, {
        status: c.forged.status,
        location: c.forged.location,
        clearsSession: c.forged.clearsSession,
      });
      record(
        "signed-out",
        `${method} ${c.path} with forged session cookie`,
        vf.ok,
        vf.detail,
      );
    }
  }

  if (cfg.ui) await runUi(cfg.ui, gateJar);
} catch (e) {
  fail(`error: ${e?.message || e}`);
}
finish();
