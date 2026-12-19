import dns from "node:dns/promises";
import net from "node:net";
import { onRequest } from "firebase-functions/v2/https";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 6;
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

async function fetchWithSafeRedirects(initialUrl) {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetch(currentUrl.href, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; LinkChecker/1.0)",
        Accept: "text/html,application/xhtml+xml,text/css,*/*;q=0.8",
      },
    });

    if (!REDIRECT_STATUSES.has(response.status)) {
      return { response, finalUrl: currentUrl.href };
    }

    const location = response.headers.get("location");
    response.body?.cancel?.().catch(() => {});
    if (!location || hop === MAX_REDIRECTS) {
      return { response, finalUrl: currentUrl.href };
    }

    let resolved;
    try {
      resolved = new URL(location, currentUrl).href;
    } catch {
      return { blocked: true };
    }

    const safeNext = await assertPublicTarget(resolved);
    if (!safeNext) {
      return { blocked: true };
    }
    currentUrl = safeNext;
  }

  return { blocked: true };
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

      const { response: upstream, finalUrl } = result;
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
      res.status(200).send(body);
    } catch {
      res.set("Content-Type", "text/plain; charset=utf-8");
      res.set("X-Proxy-Status", "0");
      res.set("X-Proxy-Final-URL", safeUrl.href);
      res.status(200).send("");
    }
  }
);
