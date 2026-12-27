import dns from "node:dns/promises";
import net from "node:net";
import { onRequest } from "firebase-functions/v2/https";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 10;
const MAX_HEADER_BYTES = 3800;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const ALLOWED_ORIGINS = new Set([
  "https://link-checker-pwa-nr.web.app",
  "https://link-checker-pwa-nr.firebaseapp.com",
]);

function isAllowedCaller(req) {
  if (process.env.FUNCTIONS_EMULATOR === "true") return true;

  const secFetchSite = (req.get("sec-fetch-site") || "").toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin") return false;

  const origin = req.get("origin");
  if (origin) return ALLOWED_ORIGINS.has(origin);

  const referer = req.get("referer");
  if (referer) {
    try {
      return ALLOWED_ORIGINS.has(new URL(referer).origin);
    } catch {
      return false;
    }
  }

  return secFetchSite === "same-origin";
}

function isBlockedIpv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

function isBlockedIp(ip) {
  if (net.isIPv4(ip)) return isBlockedIpv4(ip);
  if (net.isIPv6(ip)) {
    const normalized = ip.toLowerCase();
    if (normalized === "::" || normalized === "::1") return true;
    if (normalized.startsWith("::ffff:")) {
      return isBlockedIpv4(normalized.slice(7));
    }
    return (
      normalized.startsWith("fc") ||
      normalized.startsWith("fd") ||
      normalized.startsWith("fe8") ||
      normalized.startsWith("fe9") ||
      normalized.startsWith("fea") ||
      normalized.startsWith("feb") ||
      normalized.startsWith("ff")
    );
  }
  return true;
}

async function assertPublicTarget(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return null;
  }

  if (net.isIP(host)) {
    return isBlockedIp(host) ? null : parsed;
  }

  try {
    const records = await dns.lookup(host, { all: true, verbatim: true });
    if (!records.length || records.some((r) => isBlockedIp(r.address))) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function stripHash(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.hash = "";
    return u.href;
  } catch {
    return rawUrl;
  }
}

function serializeHeaderJson(hops) {
  const encode = (list) =>
    JSON.stringify(list).replace(/[\u007f-\uffff]/g, (ch) =>
      `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
    );

  let encoded = encode(hops);
  if (encoded.length <= MAX_HEADER_BYTES) return encoded;

  // Preserve first and last hops, trimming middle hops if needed to stay within header limits.
  if (hops.length > 2) {
    const first = hops[0];
    const last = hops[hops.length - 1];
    const middle = hops.slice(1, -1);
    while (middle.length > 0) {
      middle.pop();
      const candidate = [
        first,
        ...middle,
        { url: "...", status: null, durationMs: 0, truncated: true },
        last,
      ];
      encoded = encode(candidate);
      if (encoded.length <= MAX_HEADER_BYTES) return encoded;
    }
    encoded = encode([first, { url: "...", status: null, durationMs: 0, truncated: true }, last]);
    if (encoded.length <= MAX_HEADER_BYTES) return encoded;
  }

  // Final fallback: truncate long URLs.
  const compact = hops.slice(0, 2).map((h) => ({
    ...h,
    url: typeof h.url === "string" && h.url.length > 512 ? `${h.url.slice(0, 509)}...` : h.url,
  }));
  return encode(compact).slice(0, MAX_HEADER_BYTES);
}

async function fetchWithSafeRedirects(initialUrl) {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let currentUrl = initialUrl;
  const hops = [];
  const visited = new Set([stripHash(initialUrl.href)]);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const hopStart = performance.now();
    const response = await fetch(currentUrl.href, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; LinkChecker/1.0)",
        Accept: "text/html,application/xhtml+xml,text/css,*/*;q=0.8",
      },
    });
    const durationMs = Math.max(1, Math.round(performance.now() - hopStart));

    if (!REDIRECT_STATUSES.has(response.status)) {
      hops.push({ url: currentUrl.href, status: response.status, durationMs });
      return { response, finalUrl: currentUrl.href, hops, isLoop: false };
    }

    const location = response.headers.get("location");
    response.body?.cancel?.().catch(() => {});

    let resolved = null;
    if (location) {
      try {
        resolved = new URL(location, currentUrl).href;
      } catch {
        hops.push({ url: currentUrl.href, status: response.status, durationMs });
        return { blocked: true, hops };
      }
    }

    hops.push({ url: currentUrl.href, status: response.status, durationMs });

    if (!location) {
      return { response, finalUrl: currentUrl.href, hops, isLoop: false };
    }

    const nextKey = stripHash(resolved);
    if (visited.has(nextKey) || hop === MAX_REDIRECTS) {
      hops.push({ url: resolved, status: null, durationMs: 0, loop: true });
      return { response, finalUrl: resolved, hops, isLoop: true };
    }

    const safeNext = await assertPublicTarget(resolved);
    if (!safeNext) {
      return { blocked: true, hops };
    }
    visited.add(nextKey);
    currentUrl = safeNext;
  }

  return { blocked: true, hops };
}

async function readLimitedBody(response, limitBytes) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = limitBytes - total;
      if (remaining <= 0) break;
      chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
      total += value.byteLength;
      if (total >= limitBytes) break;
    }
  } finally {
    reader.cancel().catch(() => {});
  }

  return Buffer.concat(chunks);
}

export const proxy = onRequest(
  {
    region: "europe-west4",
    memory: "256MiB",
    timeoutSeconds: 20,
    maxInstances: 3,
    invoker: "public",
  },
  async (req, res) => {
    res.set("Cache-Control", "no-store");

    if (req.method !== "GET") {
      res.status(405).send("Method Not Allowed");
      return;
    }

    if (!isAllowedCaller(req)) {
      res.status(403).send("Forbidden");
      return;
    }

    const rawTarget = typeof req.query.url === "string" ? req.query.url.trim() : "";
    const safeUrl = await assertPublicTarget(rawTarget);
    if (!safeUrl) {
      res.status(400).send("Invalid or disallowed URL");
      return;
    }

    try {
      const result = await fetchWithSafeRedirects(safeUrl);
      if (result.blocked) {
        res.status(400).send("Blocked redirect target");
        return;
      }

      const { response: upstream, finalUrl, hops, isLoop } = result;
      if (isLoop) {
        res.set("Content-Type", "text/plain; charset=utf-8");
        res.set("X-Proxy-Status", String(upstream.status));
        res.set("X-Proxy-Final-URL", finalUrl);
        res.set("X-Proxy-Redirect-Chain", serializeHeaderJson(hops));
        res.set("X-Proxy-Redirect-Loop", "true");
        res.status(200).send("");
        return;
      }

      const contentType = upstream.headers.get("content-type") || "application/octet-stream";
      const isParseableText = /text\/html|application\/xhtml\+xml|text\/css/i.test(contentType);

      let body = Buffer.alloc(0);
      if (isParseableText && upstream.status < 400) {
        body = await readLimitedBody(upstream, MAX_BODY_BYTES);
      } else {
        upstream.body?.cancel?.().catch(() => {});
      }

      res.set("Content-Type", contentType);
      res.set("X-Proxy-Status", String(upstream.status));
      res.set("X-Proxy-Final-URL", finalUrl);
      if (hops.length > 1) {
        res.set("X-Proxy-Redirect-Chain", serializeHeaderJson(hops));
      }
      res.status(200).send(body);
    } catch {
      res.set("Content-Type", "text/plain; charset=utf-8");
      res.set("X-Proxy-Status", "0");
      res.set("X-Proxy-Final-URL", safeUrl.href);
      res.status(200).send("");
    }
  }
);
