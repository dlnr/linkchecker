const STORAGE_KEY = "link-checker:settings";
const RECENT_KEY = "link-checker:recent";
const MAX_RECENT = 8;

const DEFAULT_SETTINGS = Object.freeze({
  proxy: "",
  maxUrls: 150,
  maxDepth: 4,
  timeoutMs: 12_000,
  concurrency: 4,
});

const IGNORED_PROTOCOLS = new Set(["mailto:", "tel:", "javascript:", "data:", "blob:", "about:"]);

// --- Conditional Polyfills (modern-web-guidance) ----------------------------

if (!("commandForElement" in HTMLButtonElement.prototype)) {
  import("https://esm.run/invokers-polyfill").catch(() => {});
}

// --- Settings ---------------------------------------------------------------

function clampInt(val, min, max, fallback) {
  const n = Number.parseInt(val, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    return {
      proxy: typeof parsed.proxy === "string" ? parsed.proxy.trim() : "",
      maxUrls: clampInt(parsed.maxUrls, 10, 500, DEFAULT_SETTINGS.maxUrls),
      maxDepth: clampInt(parsed.maxDepth, 1, 8, DEFAULT_SETTINGS.maxDepth),
      timeoutMs: clampInt(parsed.timeoutMs, 1000, 30_000, DEFAULT_SETTINGS.timeoutMs),
      concurrency: clampInt(parsed.concurrency, 1, 12, DEFAULT_SETTINGS.concurrency),
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(next) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota / private mode failures
  }
}

let settings = loadSettings();

// --- HTML, URL & Formatting Helpers -----------------------------------------

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function normalizeUrl(raw, base) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  try {
    const u = base ? new URL(trimmed, base) : new URL(trimmed);
    if (IGNORED_PROTOCOLS.has(u.protocol)) return null;
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!u.hostname) return null;
    u.hash = "";
    return u.href;
  } catch {
    return null;
  }
}

function displayHostPath(url) {
  try {
    const u = new URL(url);
    const path = u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "");
    return `${u.host}${path}${u.search}`;
  } catch {
    return url;
  }
}

function formatSingleSource(sourceUrl, seedOrigin) {
  try {
    const u = new URL(sourceUrl);
    return u.origin === seedOrigin ? u.pathname + u.search || "/" : u.host + u.pathname;
  } catch {
    return sourceUrl;
  }
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "0.0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatRelativeTime(ts) {
  if (!ts) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return "Just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function inferTypeFromContentType(contentType, fallback) {
  const ct = (contentType || "").toLowerCase();
  if (ct.includes("text/html") || ct.includes("xhtml")) return "Page";
  if (ct.includes("text/css")) return "CSS";
  if (ct.includes("javascript") || ct.includes("ecmascript")) return "Script";
  if (ct.includes("image/")) return "Image";
  if (ct.includes("font/") || ct.includes("woff")) return "Font";
  if (ct.includes("audio/") || ct.includes("video/")) return "Media";
  if (ct.includes("json")) return "JSON";
  if (ct.includes("xml") || ct.includes("rss") || ct.includes("atom")) return "XML";
  if (ct.includes("pdf")) return "PDF";
  return fallback;
}

function parseSrcset(srcset) {
  const urls = [];
  for (const part of srcset.split(",")) {
    const candidate = part.trim().split(/\s+/)[0];
    if (candidate) urls.push(candidate);
  }
  return urls;
}

function extractCssUrls(cssText, baseUrl) {
  const found = [];
  const urlRe = /url\(\s*(['"]?)([^)'"\s]+)\1\s*\)/gi;
  for (const match of cssText.matchAll(urlRe)) {
    const resolved = normalizeUrl(match[2], baseUrl);
    if (resolved) found.push({ url: resolved, type: "Asset", context: "CSS url()" });
  }
  const importRe = /@import\s+(?:url\(\s*)?['"]([^'"]+)['"]\s*\)?/gi;
  for (const match of cssText.matchAll(importRe)) {
    const resolved = normalizeUrl(match[1], baseUrl);
    if (resolved) found.push({ url: resolved, type: "CSS", context: "CSS @import" });
  }
  return found;
}

function extractHtmlReferences(htmlText, pageUrl) {
  const doc = new DOMParser().parseFromString(htmlText, "text/html");
  const baseEl = doc.querySelector("base[href]");
  const baseUrl = normalizeUrl(baseEl?.getAttribute("href"), pageUrl) || pageUrl;
  const refs = [];

  const push = (raw, type, context = "") => {
    const resolved = normalizeUrl(raw, baseUrl);
    if (resolved) refs.push({ url: resolved, type, context });
  };

  for (const el of doc.querySelectorAll("a[href], area[href]")) {
    const text = (el.textContent || el.getAttribute("aria-label") || el.getAttribute("title") || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 48);
    push(el.getAttribute("href"), "Link", text ? `"${text}"` : "<a href>");
  }

  for (const el of doc.querySelectorAll("link[href]")) {
    const rel = (el.getAttribute("rel") || "").toLowerCase();
    const tokens = rel.split(/\s+/);
    if (tokens.includes("preconnect") || tokens.includes("dns-prefetch")) continue;
    let type = "Link";
    if (tokens.includes("stylesheet")) type = "CSS";
    else if (rel.includes("icon")) type = "Icon";
    else if (tokens.includes("manifest")) type = "Manifest";
    else if (tokens.includes("preload") || tokens.includes("prefetch") || tokens.includes("modulepreload")) {
      type = "Asset";
    }
    push(el.getAttribute("href"), type, `<link rel="${rel || "href"}">`);
  }

  for (const el of doc.querySelectorAll("script[src]")) {
    push(el.getAttribute("src"), "Script", "<script src>");
  }

  for (const el of doc.querySelectorAll("img[src], img[srcset], source[src], source[srcset]")) {
    const fallbackType = el.tagName === "IMG" ? "Image" : "Media";
    const ctx = el.tagName === "IMG" ? "<img src>" : "<source>";
    if (el.hasAttribute("src")) push(el.getAttribute("src"), fallbackType, ctx);
    if (el.hasAttribute("srcset")) {
      for (const candidate of parseSrcset(el.getAttribute("srcset"))) {
        push(candidate, fallbackType, ctx);
      }
    }
  }

  for (const el of doc.querySelectorAll("video[src], video[poster], audio[src]")) {
    if (el.hasAttribute("src")) push(el.getAttribute("src"), "Media", `<${el.tagName.toLowerCase()} src>`);
    if (el.hasAttribute("poster")) push(el.getAttribute("poster"), "Image", "<video poster>");
  }

  for (const el of doc.querySelectorAll("iframe[src], embed[src], object[data]")) {
    push(el.getAttribute("src") || el.getAttribute("data"), "Embed", `<${el.tagName.toLowerCase()}>`);
  }

  for (const el of doc.querySelectorAll("form[action]")) {
    push(el.getAttribute("action"), "Form", "<form action>");
  }

  for (const styleEl of doc.querySelectorAll("style")) {
    refs.push(...extractCssUrls(styleEl.textContent || "", baseUrl));
  }

  for (const el of doc.querySelectorAll("[style]")) {
    refs.push(...extractCssUrls(el.getAttribute("style") || "", baseUrl));
  }

  return refs;
}

function buildFetchUrl(targetUrl, proxyPrefix) {
  if (!proxyPrefix) return targetUrl;
  if (proxyPrefix.endsWith("=") || proxyPrefix.endsWith("?")) {
    return `${proxyPrefix}${encodeURIComponent(targetUrl)}`;
  }
  return `${proxyPrefix}${targetUrl}`;
}

function createTimedSignal(parentSignal, ms) {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (parentSignal.aborted) {
    controller.abort();
  } else {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), ms);
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      parentSignal.removeEventListener("abort", onParentAbort);
    },
  };
}

// --- Recent Audits Persistence ----------------------------------------------

function loadRecentAudits() {
  try {
    const parsed = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
    if (!Array.isArray(parsed)) return [];
    const normalized = [];
    for (const item of parsed) {
      if (typeof item === "string" && normalizeUrl(item)) {
        normalized.push({
          url: item,
          timestamp: Date.now(),
          total: null,
          broken: 0,
          redirects: 0,
          durationMs: null,
          badgeText: "Saved",
          badgeCategory: "ok",
        });
      } else if (item && typeof item.url === "string" && normalizeUrl(item.url)) {
        normalized.push(item);
      }
    }
    return normalized.slice(0, MAX_RECENT);
  } catch {
    return [];
  }
}

function saveRecentAudits(list) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, MAX_RECENT)));
  } catch {
    // Ignore storage quota / private mode failures
  }
}

function upsertRecentAudit(entry) {
  const list = loadRecentAudits().filter((item) => item.url !== entry.url);
  list.unshift(entry);
  saveRecentAudits(list);
}

function removeRecentAudit(url) {
  saveRecentAudits(loadRecentAudits().filter((item) => item.url !== url));
}

function summarizeAuditForHistory(session) {
  const counts = session.counts();
  const durationMs = session.elapsedMs;
  let badgeText = "200 OK";
  let badgeCategory = "ok";
  if (counts.error > 0) {
    badgeText = `${counts.error} Broken`;
    badgeCategory = "error";
  } else if (counts.redirect > 0) {
    badgeText = `${counts.redirect} Redirect${counts.redirect === 1 ? "" : "s"}`;
    badgeCategory = "redirect";
  } else if (counts.cors > 0 && counts.ok === 0) {
    badgeText = "CORS";
    badgeCategory = "cors";
  }

  return {
    url: session.seedUrl,
    timestamp: Date.now(),
    total: counts.all,
    broken: counts.error,
    redirects: counts.redirect,
    durationMs,
    badgeText,
    badgeCategory,
  };
}

// --- Crawler Session --------------------------------------------------------

class CrawlSession {
  constructor(seedUrl, config) {
    this.seedUrl = seedUrl;
    this.seedOrigin = new URL(seedUrl).origin;
    this.config = { ...config };
    this.controller = new AbortController();
    this.startedAt = performance.now();
    this.finishedAt = null;

    this.running = true;
    this.nextId = 1;
    this.queue = [];
    this.activeWorkers = 0;
    this.discovered = new Map();
    this.results = [];
    this.emitted = [];
    this.pendingEmit = [];
    this.waiters = [];
    this.useSameOriginProxy = !this.config.proxy;
    this.sameOriginProxyChecked = false;

    this.filter = "all";
    this.searchQuery = "";
    this.sortBy = null;
    this.sortDir = "asc";
    this.done = new Promise((resolve) => {
      this._resolveDone = resolve;
    });

    this.enqueue(seedUrl, "Page", 0, null, "Seed URL");
    this.pump();
  }

  enqueue(url, type, depth, sourceUrl, context = "") {
    const existing = this.discovered.get(url);
    if (existing) {
      if (sourceUrl && !existing.sources.includes(sourceUrl)) {
        existing.sources.push(sourceUrl);
      }
      return false;
    }

    const itemOrigin = new URL(url).origin;
    const isInternal = itemOrigin === this.seedOrigin;

    if (this.discovered.size >= this.config.maxUrls) return false;

    const entry = {
      url,
      type,
      depth,
      isInternal,
      context,
      sources: sourceUrl ? [sourceUrl] : [],
      record: null,
    };
    this.discovered.set(url, entry);
    this.queue.push(entry);
    return true;
  }

  get isActive() {
    return this.running || this.pendingEmit.length > 0;
  }

  get elapsedMs() {
    return Math.max(1, Math.round((this.finishedAt ?? performance.now()) - this.startedAt));
  }

  stop() {
    this.running = false;
    if (!this.finishedAt) this.finishedAt = performance.now();
    this.queue.length = 0;
    this.pendingEmit.length = 0;
    this.controller.abort();
    this.notifyWaiters();
    this._resolveDone?.();
  }

  notifyWaiters() {
    while (this.waiters.length) {
      const resolve = this.waiters.shift();
      resolve();
    }
  }

  async nextBatch(maxItems = 2) {
    while (this.pendingEmit.length === 0 && this.running && (this.queue.length > 0 || this.activeWorkers > 0)) {
      await new Promise((resolve) => this.waiters.push(resolve));
    }
    const batch = this.pendingEmit.splice(0, maxItems);
    if (batch.length) this.emitted.push(...batch);
    const hasMore =
      this.pendingEmit.length > 0 ||
      (this.running && (this.queue.length > 0 || this.activeWorkers > 0));
    if (!hasMore) {
      this.running = false;
      if (!this.finishedAt) this.finishedAt = performance.now();
    }
    return { batch, hasMore };
  }

  pump() {
    const maxWorkers = clampInt(this.config.concurrency, 1, 12, DEFAULT_SETTINGS.concurrency);
    while (this.running && this.activeWorkers < maxWorkers && this.queue.length > 0) {
      const item = this.queue.shift();
      this.activeWorkers += 1;
      this.processItem(item).finally(() => {
        this.activeWorkers -= 1;
        if (this.running && this.queue.length > 0) {
          this.pump();
        } else if (this.activeWorkers === 0) {
          this.running = false;
          if (!this.finishedAt) this.finishedAt = performance.now();
          this.notifyWaiters();
          this._resolveDone?.();
        }
      });
    }
  }

  async processItem(item) {
    if (!this.running) return;
    const record = await this.checkUrl(item);
    if (!record) return;

    item.record = record;
    this.results.push(record);
    this.pendingEmit.push(record);
    this.notifyWaiters();
  }

  async parseResponseResult(item, res, start, viaProxy) {
    const elapsed = Math.max(1, Math.round(performance.now() - start));
    const proxyStatus = viaProxy ? Number.parseInt(res.headers.get("x-proxy-status") || "", 10) : NaN;
    const status = Number.isFinite(proxyStatus) ? proxyStatus : res.status;
    const proxyFinal = viaProxy ? res.headers.get("x-proxy-final-url") : null;
    const contentType = res.headers.get("content-type") || "";
    const type = inferTypeFromContentType(contentType, item.type);

    const finalUrl = viaProxy
      ? proxyFinal && proxyFinal !== item.url
        ? proxyFinal
        : null
      : res.redirected && res.url && res.url !== item.url
        ? res.url
        : null;
    const isRedirected = Boolean(finalUrl) || (!viaProxy && Boolean(res.redirected));

    let category = "ok";
    let statusLabel = status ? `${status} ${SHORT_STATUS_TEXT[status] || "OK"}` : "200 OK";
    if (status >= 400 || status === 0) {
      category = "error";
      statusLabel = status ? `${status} ${SHORT_STATUS_TEXT[status] || "Error"}` : "ERR Network";
    } else if (status >= 300 || isRedirected) {
      category = "redirect";
      statusLabel = status >= 300 ? `${status} ${SHORT_STATUS_TEXT[status] || "Redirect"}` : `3xx → ${status}`;
    }

    const shouldParseHtml =
      status > 0 &&
      status < 400 &&
      item.isInternal &&
      item.depth < this.config.maxDepth &&
      (contentType.toLowerCase().includes("text/html") ||
        contentType.toLowerCase().includes("application/xhtml+xml"));

    const shouldParseCss =
      status > 0 &&
      status < 400 &&
      item.isInternal &&
      item.depth < this.config.maxDepth &&
      contentType.toLowerCase().includes("text/css");

    if (shouldParseHtml) {
      const text = await res.text();
      const refs = extractHtmlReferences(text, finalUrl || item.url);
      for (const ref of refs) {
        if (!this.running) break;
        const refOrigin = new URL(ref.url).origin;
        const nextType =
          ref.type === "Link" && refOrigin === this.seedOrigin ? "Page" : ref.type;
        this.enqueue(ref.url, nextType, item.depth + 1, item.url, ref.context);
      }
      this.pump();
    } else if (shouldParseCss) {
      const text = await res.text();
      const refs = extractCssUrls(text, finalUrl || item.url);
      for (const ref of refs) {
        if (!this.running) break;
        this.enqueue(ref.url, ref.type, item.depth + 1, item.url, ref.context);
      }
      this.pump();
    } else {
      res.body?.cancel?.().catch(() => {});
    }

    return {
      id: this.nextId++,
      url: item.url,
      finalUrl,
      status,
      statusLabel,
      category,
      type,
      scope: item.isInternal ? "Internal" : "External",
      context: item.context || "",
      sources: item.sources,
      time: elapsed,
    };
  }

  async checkUrl(item) {
    const start = performance.now();
    const timeoutMs = clampInt(this.config.timeoutMs, 1000, 30_000, DEFAULT_SETTINGS.timeoutMs);
    const isSameAppOrigin = new URL(item.url).origin === location.origin;
    const useConfiguredProxy = Boolean(this.config.proxy) && !isSameAppOrigin;
    const useDirectSameOriginProxy =
      !useConfiguredProxy && this.useSameOriginProxy && this.sameOriginProxyChecked && !isSameAppOrigin;
    const fetchTarget = useConfiguredProxy
      ? buildFetchUrl(item.url, this.config.proxy)
      : useDirectSameOriginProxy
        ? new URL(`./__proxy?url=${encodeURIComponent(item.url)}`, document.baseURI).href
        : item.url;
    const timed = createTimedSignal(this.controller.signal, timeoutMs);

    try {
      const res = await fetch(fetchTarget, {
        method: "GET",
        mode: useDirectSameOriginProxy ? "same-origin" : "cors",
        redirect: "follow",
        credentials: useDirectSameOriginProxy ? "same-origin" : "omit",
        cache: "no-store",
        signal: timed.signal,
      });
      return await this.parseResponseResult(item, res, start, useConfiguredProxy || useDirectSameOriginProxy);
    } catch {
      if (this.controller.signal.aborted) return null;

      if (this.useSameOriginProxy && !isSameAppOrigin) {
        const proxyTimed = createTimedSignal(this.controller.signal, timeoutMs);
        try {
          const proxyUrl = new URL(`./__proxy?url=${encodeURIComponent(item.url)}`, document.baseURI);
          const proxyRes = await fetch(proxyUrl, {
            method: "GET",
            credentials: "same-origin",
            cache: "no-store",
            signal: proxyTimed.signal,
          });
          if (proxyRes.headers.has("x-proxy-status")) {
            this.sameOriginProxyChecked = true;
            return await this.parseResponseResult(item, proxyRes, start, true);
          }
          if (!this.sameOriginProxyChecked) this.useSameOriginProxy = false;
        } catch {
          if (this.controller.signal.aborted) return null;
          if (!this.sameOriginProxyChecked) this.useSameOriginProxy = false;
        } finally {
          proxyTimed.cleanup();
        }
      }

      if (!this.config.proxy) {
        const probeTimed = createTimedSignal(this.controller.signal, Math.min(6000, timeoutMs));
        try {
          const probeRes = await fetch(item.url, {
            method: "GET",
            mode: "no-cors",
            redirect: "follow",
            credentials: "omit",
            cache: "no-store",
            signal: probeTimed.signal,
          });
          const elapsed = Math.max(1, Math.round(performance.now() - start));
          if (probeRes.type === "opaque") {
            return {
              id: this.nextId++,
              url: item.url,
              finalUrl: null,
              status: 0,
              statusLabel: "CORS",
              category: "cors",
              type: item.type,
              scope: item.isInternal ? "Internal" : "External",
              context: item.context || "",
              sources: item.sources,
              time: elapsed,
            };
          }
        } catch {
          if (this.controller.signal.aborted) return null;
        } finally {
          probeTimed.cleanup();
        }
      }

      const elapsed = Math.max(1, Math.round(performance.now() - start));
      return {
        id: this.nextId++,
        url: item.url,
        finalUrl: null,
        status: 0,
        statusLabel: "ERR Network",
        category: "error",
        type: item.type,
        scope: item.isInternal ? "Internal" : "External",
        context: item.context || "",
        sources: item.sources,
        time: elapsed,
      };
    } finally {
      timed.cleanup();
    }
  }

  counts() {
    const c = { all: this.emitted.length, ok: 0, redirect: 0, error: 0, cors: 0 };
    for (const r of this.emitted) {
      if (r.category in c) c[r.category] += 1;
    }
    return c;
  }

  matchesRecord(record) {
    if (this.filter !== "all" && record.category !== this.filter) return false;
    if (!this.searchQuery) return true;
    const q = this.searchQuery.toLowerCase();
    return (
      record.url.toLowerCase().includes(q) ||
      record.statusLabel.toLowerCase().includes(q) ||
      record.type.toLowerCase().includes(q) ||
      record.scope.toLowerCase().includes(q) ||
      record.context.toLowerCase().includes(q) ||
      record.sources.some((s) => s.toLowerCase().includes(q))
    );
  }

  visibleResults() {
    const list = this.emitted.filter((r) => this.matchesRecord(r));

    if (this.sortBy) {
      const dir = this.sortDir === "asc" ? 1 : -1;
      const statusRank = (r) => {
        if (r.category === "cors") return 700;
        if (r.category === "error") return r.status >= 400 ? r.status : 600;
        if (r.category === "redirect") {
          return r.status >= 300 && r.status < 400 ? r.status : 300 + (r.status || 0) / 1000;
        }
        return r.status || 200;
      };

      list.sort((a, b) => {
        switch (this.sortBy) {
          case "status":
            return (statusRank(a) - statusRank(b)) * dir || a.id - b.id;
          case "url":
            return a.url.localeCompare(b.url) * dir;
          case "type":
            return `${a.scope} ${a.type}`.localeCompare(`${b.scope} ${b.type}`) * dir || a.id - b.id;
          case "time":
            return (a.time - b.time) * dir || a.id - b.id;
          default:
            return a.id - b.id;
        }
      });
    }
    return list;
  }
}

let activeSession = null;

// --- Status Labels & Descriptions -------------------------------------------

const SHORT_STATUS_TEXT = Object.freeze({
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No Content",
  206: "Partial",
  301: "Redirect",
  302: "Found",
  303: "See Other",
  304: "Not Mod",
  307: "Temp Redir",
  308: "Perm Redir",
  400: "Bad Req",
  401: "Unauth",
  403: "Forbidden",
  404: "Not Found",
  405: "Not Allowed",
  408: "Timeout",
  410: "Gone",
  429: "Rate Limit",
  500: "Server Err",
  502: "Bad Gw",
  503: "Unavail",
  504: "Gw Timeout",
});

const STATUS_DESCRIPTIONS = Object.freeze({
  200: "OK — Resource loaded successfully.",
  201: "Created — New resource created.",
  202: "Accepted — Request accepted for processing.",
  204: "No Content — Succeeded with an empty body.",
  206: "Partial Content — Partial resource range returned.",
  301: "Moved Permanently — Resource permanently relocated.",
  302: "Found — Temporary redirect to another URL.",
  303: "See Other — Redirects to another resource via GET.",
  304: "Not Modified — Cached version is still valid.",
  307: "Temporary Redirect — Redirect preserving HTTP method.",
  308: "Permanent Redirect — Permanent redirect preserving method.",
  400: "Bad Request — Server rejected a malformed request.",
  401: "Unauthorized — Authentication is required.",
  403: "Forbidden — Server refused access to this resource.",
  404: "Not Found — No resource exists at this URL.",
  405: "Method Not Allowed — HTTP GET is not permitted here.",
  408: "Request Timeout — Server timed out waiting for the request.",
  410: "Gone — Resource was permanently removed.",
  429: "Too Many Requests — Rate limit exceeded.",
  500: "Internal Server Error — Unexpected server failure.",
  502: "Bad Gateway — Upstream server sent an invalid response.",
  503: "Service Unavailable — Server temporarily overloaded or down.",
  504: "Gateway Timeout — Upstream server timed out.",
});

function describeStatus(record) {
  if (record.category === "cors") {
    return "CORS Restricted — Host responded, but blocks cross-origin reading.";
  }
  if (record.category === "error" && !record.status) {
    return "Network Error — Connection failed, timed out, or DNS/TLS error.";
  }
  if (record.category === "redirect") {
    if (record.status >= 300 && record.status < 400 && STATUS_DESCRIPTIONS[record.status]) {
      return STATUS_DESCRIPTIONS[record.status];
    }
    return `Redirected — Followed a 3xx redirect to HTTP ${record.status}.`;
  }
  if (STATUS_DESCRIPTIONS[record.status]) return STATUS_DESCRIPTIONS[record.status];
  if (record.status >= 200 && record.status < 300) return `Success — Request succeeded (HTTP ${record.status}).`;
  if (record.status >= 400 && record.status < 500) return `Client Error — Request failed (HTTP ${record.status}).`;
  if (record.status >= 500) return `Server Error — Upstream server failed (HTTP ${record.status}).`;
  return `HTTP ${record.statusLabel}`;
}

// --- Semantic HTML Renderers ------------------------------------------------

const ICONS = Object.freeze({
  link: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`,
  radar: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/><line x1="12" y1="12" x2="18.5" y2="5.5"/></svg>`,
  arrowBack: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>`,
  copy: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
  refresh: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>`,
  stop: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true" focusable="false"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>`,
  search: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>`,
  graph: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="12" cy="5" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M10.8 7.2 7.2 15.8M13.2 7.2l3.6 8.6"/></svg>`,
});

function renderRecentAuditsSection() {
  const list = loadRecentAudits();
  const countLabel = `${list.length} local run${list.length === 1 ? "" : "s"}`;

  if (!list.length) {
    return `<section id="recent-audits" aria-labelledby="recent-audits-heading">
      <header>
        <h2 id="recent-audits-heading">Recent audits</h2>
        <small id="recent-audits-count">${countLabel}</small>
      </header>
      <p data-empty-state>No recent audits yet. Enter a full URL including https:// above to begin an audit.</p>
    </section>`;
  }

  const items = list
    .map((item, idx) => {
      const shortUrl = escapeHtml(displayHostPath(item.url));
      const fullUrl = escapeHtml(item.url);
      const metrics =
        item.total !== null
          ? `${item.total} link${item.total === 1 ? "" : "s"} · ${item.broken} broken · ${formatDuration(item.durationMs)}`
          : "Saved target URL";
      const relTime = escapeHtml(formatRelativeTime(item.timestamp));
      return `<li id="recent-${idx}">
        <button type="button" data-recent-url="${fullUrl}" title="${fullUrl}">
          <strong>${shortUrl}</strong>
          <small>${escapeHtml(metrics)}</small>
          <span data-recent-meta>
            <span data-badge="${escapeHtml(item.badgeCategory || "ok")}" role="status">${escapeHtml(item.badgeText || "200 OK")}</span>
            <time>${relTime}</time>
          </span>
        </button>
        <button type="button" data-remove-recent="${fullUrl}" aria-label="Remove ${shortUrl}">✕</button>
      </li>`;
    })
    .join("");

  return `<section id="recent-audits" aria-labelledby="recent-audits-heading">
    <header>
      <h2 id="recent-audits-heading">Recent audits</h2>
      <small id="recent-audits-count">${countLabel}</small>
    </header>
    <ul>${items}</ul>
  </section>`;
}

function renderHomeView(prefillUrl = "") {
  return `<search>
    <article class="scan-console">
      <form
        id="scan-form"
        hx-post="./api/crawl/start"
        hx-target="#workspace"
        hx-swap="innerHTML transition:true"
        hx-status:422="target:#url-error swap:innerHTML"
        hx-sync="this:replace"
        toolname="scan_site"
        tooldescription="Audit a website URL for broken links, redirects, and link health."
        toolautosubmit
      >
        <fieldset>
          <label for="target-url">
            <span>Target URL</span>
            <span data-input-wrap>
              ${ICONS.link}
              <input
                type="url"
                id="target-url"
                name="url"
                required
                inputmode="url"
                autocomplete="url"
                value="${escapeHtml(prefillUrl)}"
                placeholder="https://example.com"
                data-error="url-error"
                aria-invalid="false"
                toolparamtitle="Target URL"
                toolparamdescription="Full http:// or https:// URL of the website to audit"
              >
              <kbd aria-hidden="true">⌘ Enter</kbd>
            </span>
          </label>

          <button id="scan-submit-btn" type="submit" data-variant="primary">
            ${ICONS.radar}
            <span>Scan Site</span>
          </button>
        </fieldset>

        <p id="url-error" data-error-msg>
          <span role="img" aria-label="Error">✕</span> Enter a full URL including https:// or http:// to begin an audit.
        </p>
      </form>
    </article>
  </search>
  ${renderRecentAuditsSection()}`;
}

function renderHeaderStatus(session) {
  const counts = session.counts();
  const discovered = session.discovered.size;
  if (session.isActive) {
    return counts.all === 0
      ? "Scanning…"
      : `Scanning ${counts.all} / ${discovered} · ${formatDuration(session.elapsedMs)}`;
  }
  return `Completed in ${formatDuration(session.elapsedMs)} · ${counts.all} link${counts.all === 1 ? "" : "s"}`;
}

function renderHeaderBadge(session) {
  const counts = session.counts();
  if (session.isActive) {
    return `<span id="results-status-badge" data-badge="cors" role="status">Scanning…</span>`;
  }
  if (counts.error > 0) {
    return `<span id="results-status-badge" data-badge="error" role="status">${counts.error} Broken</span>`;
  }
  if (counts.redirect > 0) {
    return `<span id="results-status-badge" data-badge="redirect" role="status">${counts.redirect} Redirect${counts.redirect === 1 ? "" : "s"}</span>`;
  }
  return `<span id="results-status-badge" data-badge="ok" role="status">All Healthy</span>`;
}

function renderResultsActions(session) {
  const encodedUrl = escapeHtml(session.seedUrl);
  const stopItem = session.isActive
    ? `<li>
        <button
          id="scan-stop-btn"
          type="button"
          data-variant="danger"
          hx-post="./api/crawl/stop"
          hx-target="#crawl-driver"
          hx-swap="outerHTML"
        >${ICONS.stop}<span>Stop</span></button>
      </li>`
    : "";

  const graphItem =
    !session.isActive && session.emitted.length > 0
      ? `<li>
          <button
            type="button"
            id="open-graph-btn"
            data-variant="secondary"
            data-open-graph
            commandfor="graph-dialog"
            command="show-modal"
          >${ICONS.graph}<span>Graph</span></button>
        </li>`
      : "";

  return `<menu id="results-actions">
    ${stopItem}
    ${graphItem}
    <li>
      <button type="button" id="copy-report-btn" data-variant="secondary" data-copy-report>
        ${ICONS.copy}<span>Copy Report</span>
      </button>
    </li>
    <li>
      <button
        type="button"
        id="rescan-btn"
        data-variant="primary"
        data-rescan-url="${encodedUrl}"
      >${ICONS.refresh}<span>Re-scan</span></button>
    </li>
  </menu>`;
}

function renderSummaryStrip(session) {
  const counts = session.counts();
  return `<section id="audit-summary" aria-label="Audit summary">
    <article data-metric="total">
      <p>Total links</p>
      <output>${counts.all}</output>
    </article>
    <article data-metric="broken">
      <p>Broken (4xx/5xx)</p>
      <output>${counts.error}</output>
    </article>
    <article data-metric="redirect">
      <p>Redirects (3xx)</p>
      <output>${counts.redirect}</output>
    </article>
    <article data-metric="ok">
      <p>Healthy (200 OK)</p>
      <output>${counts.ok}</output>
    </article>
  </section>`;
}

function renderFilterBarContent(session) {
  const counts = session.counts();
  const tabs = [
    { key: "all", label: "All", count: counts.all, show: true },
    { key: "error", label: "Broken", count: counts.error, show: true },
    { key: "redirect", label: "Redirects", count: counts.redirect, show: true },
    { key: "ok", label: "Healthy", count: counts.ok, show: true },
    { key: "cors", label: "CORS", count: counts.cors, show: counts.cors > 0 },
  ];

  return tabs
    .filter((t) => t.show)
    .map(
      (t) => `<button
        id="filter-btn-${t.key}"
        type="button"
        role="tab"
        aria-selected="${session.filter === t.key ? "true" : "false"}"
        hx-get="./api/crawl/filter?status=${t.key}"
        hx-target="#results-body"
        hx-swap="innerMorph transition:true"
      >${t.label} (${t.count})</button>`
    )
    .join("");
}

function renderExportMenu(session) {
  if (session.isActive || session.emitted.length === 0) {
    return `<menu id="export-menu" aria-label="Export results" hidden></menu>`;
  }
  return `<menu id="export-menu" aria-label="Export results">
    <li><button type="button" data-export="csv" aria-label="Export CSV">CSV</button></li>
    <li><button type="button" data-export="json" aria-label="Export JSON">JSON</button></li>
    <li><button type="button" data-export="curl" aria-label="Export cURL script">cURL</button></li>
  </menu>`;
}

function renderTableHead(session) {
  const cols = [
    { key: "status", label: "Status" },
    { key: "url", label: "Target URL & Source" },
    { key: "type", label: "Type" },
    { key: "time", label: "Latency" },
  ];

  const cells = cols
    .map((col) => {
      const isActive = session.sortBy === col.key;
      const ariaSort = isActive
        ? ` aria-sort="${session.sortDir === "asc" ? "ascending" : "descending"}"`
        : "";
      const arrow = isActive ? (session.sortDir === "asc" ? " ↑" : " ↓") : "";
      return `<th scope="col"${ariaSort}>
        <button
          type="button"
          hx-get="./api/crawl/sort?by=${col.key}"
          hx-target="#results-body"
          hx-swap="innerMorph transition:true"
        >${col.label}${arrow}</button>
      </th>`;
    })
    .join("");

  return `<thead><tr>${cells}</tr></thead>`;
}

function renderRowSubline(record, seedOrigin) {
  const parts = [];
  if (record.finalUrl) {
    const dest = escapeHtml(formatSingleSource(record.finalUrl, seedOrigin));
    parts.push(`Redirects to <code>${dest}</code>`);
  }

  if (record.sources.length) {
    const primary = record.sources[0];
    const label = escapeHtml(formatSingleSource(primary, seedOrigin));
    const extra = record.sources.length > 1 ? ` (+${record.sources.length - 1})` : "";
    parts.push(
      `Found on <a href="${escapeHtml(primary)}" target="_blank" rel="noopener noreferrer">${label}</a>${extra}`
    );
  } else {
    parts.push("Seed URL");
  }

  if (record.context && record.context !== "Seed URL") {
    parts.push(escapeHtml(record.context));
  } else if (record.type) {
    parts.push(escapeHtml(record.type));
  }

  if (record.category === "cors" && record.sources.length === 0) {
    parts.push(`<button type="button" data-open-settings>Set CORS proxy</button>`);
  }

  return parts.join(" · ");
}

function renderRow(record, seedOrigin, withTransitionName = true) {
  const tipId = `status-tip-${record.id}`;
  const tipText = describeStatus(record);
  const vtStyle = withTransitionName ? ` style="--vt: url-row-${record.id}"` : "";
  const latencyText = `${record.time}ms`;

  return `<tr id="url-row-${record.id}"${vtStyle} data-status="${record.category}">
    <td>
      <button
        type="button"
        data-badge="${record.category}"
        interestfor="${tipId}"
        popovertarget="${tipId}"
        popovertargetaction="show"
        aria-expanded="false"
      >${escapeHtml(record.statusLabel)}</button>
      <p id="${tipId}" popover="hint" role="tooltip">${escapeHtml(tipText)}</p>
    </td>
    <th scope="row">
      <a href="${escapeHtml(record.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(record.url)}</a>
      <small>${renderRowSubline(record, seedOrigin)}</small>
    </th>
    <td data-latency="${latencyText}">${escapeHtml(record.scope)}</td>
    <td>${latencyText}</td>
  </tr>`;
}

function renderEmptyRowsMessage(session) {
  const text = session.isActive
    ? "Waiting for matching links…"
    : session.searchQuery
      ? `No links match "${escapeHtml(session.searchQuery)}".`
      : "No links in this category.";
  return `<tr data-empty-row><td colspan="4">${text}</td></tr>`;
}

function renderProgress(session) {
  if (!session.isActive) {
    return `<progress id="crawl-progress" aria-label="Crawl progress" hidden></progress>`;
  }
  const done = session.emitted.length;
  const total = Math.max(done, session.discovered.size);
  if (done === 0) {
    return `<progress id="crawl-progress" aria-label="Crawl progress"></progress>`;
  }
  return `<progress id="crawl-progress" aria-label="Crawl progress" value="${done}" max="${total}"></progress>`;
}

function renderDriver(hasMore) {
  if (!hasMore) {
    return `<output id="crawl-driver" hidden></output>`;
  }
  return `<output
    id="crawl-driver"
    hidden
    hx-get="./api/crawl/next"
    hx-trigger="load"
    hx-target="#results-body"
    hx-swap="beforeend"
    hx-sync="this:queue"
  ></output>`;
}

function renderResultsView(session) {
  return `<section class="results-header">
    <div>
      <nav aria-label="Breadcrumb">
        <button
          type="button"
          id="new-scan-btn"
          hx-get="./api/crawl/home"
          hx-target="#workspace"
          hx-swap="innerHTML transition:true"
        >${ICONS.arrowBack}<span>New scan</span></button>
        <span aria-hidden="true">/</span>
        <output id="results-header-status" aria-live="polite">${escapeHtml(renderHeaderStatus(session))}</output>
      </nav>
      <hgroup>
        <h1 title="${escapeHtml(session.seedUrl)}">${escapeHtml(session.seedUrl)}</h1>
        ${renderHeaderBadge(session)}
      </hgroup>
    </div>
    ${renderResultsActions(session)}
  </section>

  ${renderProgress(session)}
  ${renderSummaryStrip(session)}

  <section class="results-controls">
    <nav id="filter-bar" role="tablist" aria-label="Filter results by status">
      ${renderFilterBarContent(session)}
    </nav>

    <div data-search-export>
      <label>
        ${ICONS.search}
        <input
          id="results-search"
          type="search"
          name="q"
          value="${escapeHtml(session.searchQuery)}"
          placeholder="Filter URLs or status..."
          aria-label="Filter URLs or status"
          hx-get="./api/crawl/search"
          hx-trigger="input changed delay:150ms, search"
          hx-target="#results-body"
          hx-swap="innerMorph"
        >
      </label>
      ${renderExportMenu(session)}
    </div>
  </section>

  <section id="results-region" tabindex="0" role="region" aria-labelledby="results-caption">
    <table>
      <caption id="results-caption" data-sr-only>Audited links for ${escapeHtml(session.seedUrl)}</caption>
      ${renderTableHead(session)}
      <tbody id="results-body"></tbody>
    </table>
  </section>
  ${renderDriver(session.isActive)}`;
}

function htmlResponse(body, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      Vary: "HX-Request, HX-Request-Type",
      ...extraHeaders,
    },
  });
}

// --- Scroll & View Transition Guards ----------------------------------------

let lastScrollTime = 0;
let transitionInFlight = false;
const markScrolling = () => {
  lastScrollTime = performance.now();
};
window.addEventListener("scroll", markScrolling, { passive: true });
document.addEventListener(
  "scroll",
  (e) => {
    if (e.target?.id === "results-region") markScrolling();
  },
  { passive: true, capture: true }
);

function isRecentlyScrolling() {
  return performance.now() - lastScrollTime < 220;
}

function isBottomVisibleInResults() {
  const region = document.getElementById("results-region");
  if (!region) return false;
  const distFromBottom = region.scrollHeight - region.scrollTop - region.clientHeight;
  return distFromBottom <= 140;
}

function clearRowTransitions() {
  for (const row of document.querySelectorAll("#results-body tr[data-vt]")) {
    row.removeAttribute("data-vt");
  }
}

function markVisibleRowTransitions(onlyRows = null) {
  const region = document.getElementById("results-region");
  if (!region) return;
  const regionRect = region.getBoundingClientRect();
  const thead = region.querySelector("thead");
  const topBound = thead ? Math.max(regionRect.top, thead.getBoundingClientRect().bottom) : regionRect.top;
  const bottomBound = regionRect.bottom;
  const candidates = onlyRows || region.querySelectorAll("#results-body tr:not([data-empty-row])");

  for (const row of candidates) {
    const r = row.getBoundingClientRect();
    const visible = r.height > 0 && r.top >= topBound - 2 && r.bottom <= bottomBound + 2;
    row.toggleAttribute("data-vt", visible);
  }
}

document.addEventListener("htmx:before:viewTransition", (event) => {
  const detail = event.detail;
  if (!detail?.task) return;
  transitionInFlight = true;
  const swapSpec = String(detail.ctx?.swap || "");
  const targetId = detail.ctx?.target?.id || "";
  if (targetId !== "results-body") return;

  const isAppend = swapSpec.startsWith("beforeend") || swapSpec.startsWith("append");
  const origTask = detail.task;

  if (isAppend) {
    clearRowTransitions();
    const existing = new Set(document.querySelectorAll("#results-body tr"));
    detail.task = async () => {
      await origTask();
      const added = [...document.querySelectorAll("#results-body tr")].filter((row) => !existing.has(row));
      markVisibleRowTransitions(added);
    };
  } else {
    markVisibleRowTransitions();
    detail.task = async () => {
      await origTask();
      markVisibleRowTransitions();
    };
  }
});

document.addEventListener("htmx:after:viewTransition", () => {
  transitionInFlight = false;
  clearRowTransitions();
});

// --- HTMX v4 Virtual Hypermedia Router --------------------------------------

async function handleVirtualRequest(action, requestInit) {
  const url = new URL(action, document.baseURI);
  const route = url.pathname.slice(url.pathname.indexOf("/api/crawl/"));

  if (route === "/api/crawl/home") {
    const previousUrl = activeSession?.seedUrl || "";
    if (activeSession) {
      const wasActive = activeSession.isActive;
      activeSession.stop();
      if (wasActive && activeSession.emitted.length > 0) {
        upsertRecentAudit(summarizeAuditForHistory(activeSession));
      }
      activeSession = null;
    }

    const workspace = document.getElementById("workspace");
    if (workspace) workspace.dataset.view = "home";

    return htmlResponse(renderHomeView(previousUrl));
  }

  if (route === "/api/crawl/start") {
    const params =
      requestInit.body instanceof URLSearchParams
        ? requestInit.body
        : new URLSearchParams(requestInit.body || "");
    const rawUrl = (params.get("url") || "").trim();
    const seedUrl = normalizeUrl(rawUrl);

    if (!seedUrl) {
      return htmlResponse(
        `<span role="img" aria-label="Error">✕</span> Enter a full URL including https:// or http:// to begin an audit.`,
        422
      );
    }

    if (activeSession) activeSession.stop();
    activeSession = new CrawlSession(seedUrl, settings);
    if (onNextCrawlStart) {
      const notify = onNextCrawlStart;
      onNextCrawlStart = null;
      notify(activeSession);
    }
    upsertRecentAudit({
      url: seedUrl,
      timestamp: Date.now(),
      total: 0,
      broken: 0,
      redirects: 0,
      durationMs: 0,
      badgeText: "Running",
      badgeCategory: "cors",
    });

    const workspace = document.getElementById("workspace");
    if (workspace) workspace.dataset.view = "results";

    return htmlResponse(renderResultsView(activeSession));
  }

  if (route === "/api/crawl/next") {
    if (!activeSession) {
      return htmlResponse(
        `<hx-partial hx-target="#crawl-driver" hx-swap="outerHTML">${renderDriver(false)}</hx-partial>`,
        200,
        { "HX-Reswap": "none" }
      );
    }

    const session = activeSession;
    const { batch, hasMore } = await session.nextBatch(2);
    if (session !== activeSession) {
      return htmlResponse("", 204);
    }

    if (!hasMore) {
      upsertRecentAudit(summarizeAuditForHistory(session));
    }

    const matching = batch.filter((r) => session.matchesRecord(r));
    const rowsHtml = matching.map((r) => renderRow(r, session.seedOrigin, true)).join("");
    const partials = `
      <hx-partial hx-target="#results-header-status" hx-swap="innerHTML">${escapeHtml(renderHeaderStatus(session))}</hx-partial>
      <hx-partial hx-target="#results-status-badge" hx-swap="outerMorph">${renderHeaderBadge(session)}</hx-partial>
      <hx-partial hx-target="#results-actions" hx-swap="outerMorph">${renderResultsActions(session)}</hx-partial>
      <hx-partial hx-target="#crawl-progress" hx-swap="outerMorph">${renderProgress(session)}</hx-partial>
      <hx-partial hx-target="#audit-summary" hx-swap="outerMorph">${renderSummaryStrip(session)}</hx-partial>
      <hx-partial hx-target="#filter-bar" hx-swap="innerMorph">${renderFilterBarContent(session)}</hx-partial>
      <hx-partial hx-target="#export-menu" hx-swap="outerMorph">${renderExportMenu(session)}</hx-partial>
      <hx-partial hx-target="#crawl-driver" hx-swap="outerHTML">${renderDriver(hasMore)}</hx-partial>
    `;

    let headers = {};
    if (!rowsHtml) {
      headers = { "HX-Reswap": "none" };
    } else if (isRecentlyScrolling() || !isBottomVisibleInResults() || transitionInFlight) {
      headers = { "HX-Reswap": "beforeend" };
    }
    return htmlResponse(`${rowsHtml}${partials}`, 200, headers);
  }

  if (route === "/api/crawl/stop") {
    if (activeSession) {
      activeSession.stop();
      upsertRecentAudit(summarizeAuditForHistory(activeSession));
    }
    const partials = activeSession
      ? `
        <hx-partial hx-target="#results-header-status" hx-swap="innerHTML">${escapeHtml(renderHeaderStatus(activeSession))}</hx-partial>
        <hx-partial hx-target="#results-status-badge" hx-swap="outerMorph">${renderHeaderBadge(activeSession)}</hx-partial>
        <hx-partial hx-target="#results-actions" hx-swap="outerMorph">${renderResultsActions(activeSession)}</hx-partial>
        <hx-partial hx-target="#crawl-progress" hx-swap="outerMorph">${renderProgress(activeSession)}</hx-partial>
        <hx-partial hx-target="#export-menu" hx-swap="outerMorph">${renderExportMenu(activeSession)}</hx-partial>
      `
      : "";
    return htmlResponse(`${renderDriver(false)}${partials}`);
  }

  if (route === "/api/crawl/filter") {
    if (!activeSession) return htmlResponse("", 204);
    activeSession.filter = url.searchParams.get("status") || "all";

    const visible = activeSession.visibleResults();
    const rowsHtml = visible.length
      ? visible.map((r) => renderRow(r, activeSession.seedOrigin, true)).join("")
      : renderEmptyRowsMessage(activeSession);

    return htmlResponse(`
      ${rowsHtml}
      <hx-partial hx-target="#filter-bar" hx-swap="innerMorph">${renderFilterBarContent(activeSession)}</hx-partial>
    `);
  }

  if (route === "/api/crawl/search") {
    if (!activeSession) return htmlResponse("", 204);
    activeSession.searchQuery = (url.searchParams.get("q") || "").trim();

    const visible = activeSession.visibleResults();
    const rowsHtml = visible.length
      ? visible.map((r) => renderRow(r, activeSession.seedOrigin, false)).join("")
      : renderEmptyRowsMessage(activeSession);

    return htmlResponse(rowsHtml);
  }

  if (route === "/api/crawl/sort") {
    if (!activeSession) return htmlResponse("", 204);
    const by = url.searchParams.get("by");
    if (activeSession.sortBy === by) {
      activeSession.sortDir = activeSession.sortDir === "asc" ? "desc" : "asc";
    } else {
      activeSession.sortBy = by;
      activeSession.sortDir = "asc";
    }

    const visible = activeSession.visibleResults();
    const rowsHtml = visible.length
      ? visible.map((r) => renderRow(r, activeSession.seedOrigin, true)).join("")
      : renderEmptyRowsMessage(activeSession);

    const region = document.getElementById("results-region");
    if (region) region.scrollTop = 0;

    return htmlResponse(`
      ${rowsHtml}
      <hx-partial hx-target="#results-region thead" hx-swap="outerHTML">${renderTableHead(activeSession)}</hx-partial>
    `);
  }

  return htmlResponse("", 404);
}

// Intercept HTMX v4 requests targeting ./api/crawl/*
document.addEventListener("htmx:before:request", (event) => {
  const ctx = event.detail?.ctx;
  if (!ctx?.request?.action) return;
  const resolved = new URL(ctx.request.action, document.baseURI);
  if (resolved.origin === location.origin && resolved.pathname.includes("/api/crawl/")) {
    ctx.fetch = handleVirtualRequest;
  }
});

// Reveal server 422 error state when returned via hx-status:422
document.addEventListener("htmx:after:swap", (event) => {
  const ctx = event.detail?.ctx;
  if (ctx?.response?.status === 422) {
    const errEl = document.getElementById("url-error");
    const input = document.getElementById("target-url");
    if (errEl) errEl.setAttribute("data-visible", "true");
    if (input) {
      input.setAttribute("aria-invalid", "true");
      input.setAttribute("aria-describedby", "url-error");
      input.focus();
    }
  }
});

// --- Accessible Validation Sync (validate-input-after-interaction) ----------

function initValidationSync() {
  const supportsUserInvalid = CSS.supports("selector(:user-invalid)");
  const dirtyState = new WeakMap();
  const flagged = new WeakSet();
  const announced = new WeakSet();

  const announcer = document.createElement("output");
  announcer.setAttribute("aria-live", "polite");
  announcer.setAttribute("data-sr-only", "");
  document.body.append(announcer);

  let announceTimer;
  let announcedField;

  const linkError = (el, shown) => {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const ids = (el.getAttribute("aria-describedby") || "")
      .split(/\s+/)
      .filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute("aria-describedby", ids.join(" "));
    else el.removeAttribute("aria-describedby");
  };

  const spokenText = (node) => {
    const copy = node.cloneNode(true);
    copy.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
    copy.querySelectorAll('[role="img"][aria-label]').forEach((n) => {
      n.replaceWith(`${n.getAttribute("aria-label")}: `);
    });
    return copy.textContent.replace(/\s+/g, " ").trim();
  };

  const announceError = (el) => {
    const errorEl = document.getElementById(el.dataset.error);
    if (!errorEl) return;
    const label = el.labels?.[0] ? `${spokenText(el.labels[0])}: ` : "";
    clearTimeout(announceTimer);
    announcer.textContent = "";
    announcedField = el;
    announceTimer = setTimeout(() => {
      announcer.textContent = label + spokenText(errorEl);
    }, 500);
  };

  const isFieldUserInvalid = (el) => {
    if (supportsUserInvalid) return el.matches(":user-invalid");
    const state = dirtyState.get(el);
    const invalid = Boolean(state?.hasBlurred && state?.hasInteracted && !el.validity.valid);
    el.toggleAttribute("data-user-invalid", invalid);
    return invalid;
  };

  const syncAria = (el, announce = false) => {
    if (!el?.matches?.("input[data-error]")) return;
    const invalid = isFieldUserInvalid(el);
    if (invalid) {
      if (announce && !announced.has(el)) {
        announceError(el);
        announced.add(el);
      }
      el.setAttribute("aria-invalid", "true");
      linkError(el, true);
      flagged.add(el);
    } else if (flagged.has(el) || el.getAttribute("aria-invalid") !== "true") {
      el.setAttribute("aria-invalid", "false");
      linkError(el, false);
      flagged.delete(el);
      announced.delete(el);
      document.getElementById(el.dataset.error)?.removeAttribute("data-visible");
      if (announcedField === el) {
        clearTimeout(announceTimer);
        announcer.textContent = "";
      }
    }
  };

  document.querySelectorAll("input[data-error]").forEach((el) => syncAria(el));

  document.addEventListener(
    "blur",
    (e) => {
      if (!supportsUserInvalid && e.target?.matches?.("input[data-error]")) {
        const state = dirtyState.get(e.target) || { hasInteracted: false, hasBlurred: false };
        state.hasBlurred = true;
        dirtyState.set(e.target, state);
      }
      syncAria(e.target, true);
    },
    true
  );

  document.addEventListener("input", (e) => {
    if (!supportsUserInvalid && e.target?.matches?.("input[data-error]")) {
      const state = dirtyState.get(e.target) || { hasInteracted: false, hasBlurred: false };
      state.hasInteracted = true;
      dirtyState.set(e.target, state);
    }
    if (e.target?.hasAttribute?.("aria-invalid")) syncAria(e.target);
  });

  document.addEventListener(
    "invalid",
    (e) => {
      if (!supportsUserInvalid && e.target?.matches?.("input[data-error]")) {
        dirtyState.set(e.target, { hasInteracted: true, hasBlurred: true });
      }
      announced.add(e.target);
      syncAria(e.target);
    },
    true
  );
}

// --- Scope Chips, Recent Audits, Re-scan & Keyboard Shortcut ----------------

function refreshRecentAudits() {
  const recentEl = document.getElementById("recent-audits");
  if (recentEl) recentEl.outerHTML = renderRecentAuditsSection();
}

function triggerScan(targetUrl) {
  if (typeof window.htmx?.ajax === "function") {
    window.htmx.ajax("POST", "./api/crawl/start", {
      target: "#workspace",
      swap: "innerHTML transition:true",
      values: { url: targetUrl },
    });
    return;
  }
  const form = document.getElementById("scan-form");
  const input = document.getElementById("target-url");
  if (form && input) {
    input.value = targetUrl;
    form.requestSubmit();
  }
}

function initInteractions() {
  refreshRecentAudits();

  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && e.target?.id === "target-url") {
      e.preventDefault();
      document.getElementById("scan-form")?.requestSubmit();
    }
  });

  document.addEventListener("click", (e) => {
    // Remove recent audit entry
    const removeBtn = e.target.closest?.("button[data-remove-recent]");
    if (removeBtn) {
      removeRecentAudit(removeBtn.dataset.removeRecent);
      refreshRecentAudits();
      document.getElementById("target-url")?.focus();
      return;
    }

    // Re-run recent audit
    const repeatBtn = e.target.closest?.("button[data-recent-url]");
    if (repeatBtn) {
      triggerScan(repeatBtn.dataset.recentUrl);
      return;
    }

    // Re-scan button on results header
    const rescanBtn = e.target.closest?.("button[data-rescan-url]");
    if (rescanBtn) {
      triggerScan(rescanBtn.dataset.rescanUrl);
      return;
    }

    // Copy report button
    const copyBtn = e.target.closest?.("button[data-copy-report]");
    if (copyBtn) {
      copyReportToClipboard(copyBtn);
      return;
    }

    // Export buttons
    const exportBtn = e.target.closest?.("button[data-export]");
    if (exportBtn) {
      exportResults(exportBtn.dataset.export);
    }
  });
}

// --- Settings Dialog (declarative commandfor + fallback) --------------------

function initSettingsDialog() {
  const trigger = document.getElementById("settings-trigger");
  const dialog = document.getElementById("settings-dialog");
  const form = document.getElementById("settings-form");
  if (!trigger || !dialog || !form) return;

  const populate = () => {
    form.elements.timeoutMs.value = String(settings.timeoutMs);
    form.elements.maxDepth.value = String(settings.maxDepth);
    form.elements.concurrency.value = String(settings.concurrency);
    form.elements.maxUrls.value = String(settings.maxUrls);
    form.elements.proxy.value = settings.proxy;
  };

  // Populate fields before declarative command="show-modal" opens the dialog
  trigger.addEventListener("click", () => {
    populate();
    // Fallback if neither native Invoker Commands nor polyfill opened it
    queueMicrotask(() => {
      if (!dialog.open) dialog.showModal();
    });
  });

  document.addEventListener("click", (e) => {
    if (e.target.closest?.("[data-open-settings]")) {
      populate();
      if (!dialog.open) dialog.showModal();
    }
  });

  // Fallback light-dismiss for browsers without closedby="any"
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) dialog.close("cancel");
  });

  dialog.addEventListener("close", () => {
    if (dialog.returnValue === "save") {
      settings = {
        ...settings,
        timeoutMs: clampInt(form.elements.timeoutMs.value, 1000, 30_000, DEFAULT_SETTINGS.timeoutMs),
        maxDepth: clampInt(form.elements.maxDepth.value, 1, 8, DEFAULT_SETTINGS.maxDepth),
        concurrency: clampInt(form.elements.concurrency.value, 1, 12, DEFAULT_SETTINGS.concurrency),
        maxUrls: clampInt(form.elements.maxUrls.value, 10, 500, DEFAULT_SETTINGS.maxUrls),
        proxy: form.elements.proxy.value.trim(),
      };
      saveSettings(settings);
    } else if (dialog.returnValue === "reset") {
      settings = { ...DEFAULT_SETTINGS };
      saveSettings(settings);
    }
  });
}

// --- Copy Report & Export Handlers (CSV, JSON, cURL) ------------------------

async function copyReportToClipboard(button) {
  if (!activeSession) return;
  const counts = activeSession.counts();
  const broken = activeSession.emitted.filter((r) => r.category === "error");
  const redirects = activeSession.emitted.filter((r) => r.category === "redirect");

  const lines = [
    `Link Checker Audit: ${activeSession.seedUrl}`,
    `Total: ${counts.all} | Healthy: ${counts.ok} | Redirects: ${counts.redirect} | Broken: ${counts.error} | Duration: ${formatDuration(activeSession.elapsedMs)}`,
  ];

  if (broken.length) {
    lines.push("", "Broken links:");
    for (const r of broken) {
      const src = r.sources[0] ? ` (from ${formatSingleSource(r.sources[0], activeSession.seedOrigin)})` : "";
      lines.push(`- [${r.statusLabel}] ${r.url}${src}`);
    }
  }

  if (redirects.length) {
    lines.push("", "Redirects:");
    for (const r of redirects) {
      const target = r.finalUrl ? ` -> ${r.finalUrl}` : "";
      lines.push(`- [${r.statusLabel}] ${r.url}${target}`);
    }
  }

  try {
    await navigator.clipboard.writeText(lines.join("\n"));
    const label = button.querySelector("span");
    if (label) {
      const prev = label.textContent;
      label.textContent = "Copied";
      setTimeout(() => {
        label.textContent = prev;
      }, 1500);
    }
  } catch {
    // Ignore clipboard permission errors
  }
}

function escapeCsvCell(value) {
  const str = String(value ?? "");
  return /[",\r\n]/.test(str) ? `"${str.replaceAll('"', '""')}"` : str;
}

function escapeShellSingleQuote(str) {
  return `'${String(str).replaceAll("'", "'\\''")}'`;
}

function exportSlug(seedUrl) {
  try {
    return new URL(seedUrl).hostname.replace(/[^a-z0-9.-]+/gi, "-");
  } catch {
    return "links";
  }
}

function triggerDownload(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

function exportResults(format) {
  if (!activeSession || activeSession.emitted.length === 0) return;
  const rows = activeSession.visibleResults();
  const slug = exportSlug(activeSession.seedUrl);

  if (format === "csv") {
    const header = ["url", "final_url", "status", "category", "scope", "type", "sources", "time_ms"];
    const lines = [
      header.join(","),
      ...rows.map((r) =>
        [
          r.url,
          r.finalUrl || "",
          r.statusLabel,
          r.category,
          r.scope,
          r.type,
          r.sources.join(" "),
          r.time,
        ]
          .map(escapeCsvCell)
          .join(",")
      ),
    ];
    triggerDownload(`${slug}-links.csv`, `${lines.join("\r\n")}\r\n`, "text/csv;charset=utf-8");
    return;
  }

  if (format === "json") {
    const payload = {
      seedUrl: activeSession.seedUrl,
      exportedAt: new Date().toISOString(),
      filter: activeSession.filter,
      query: activeSession.searchQuery,
      total: rows.length,
      results: rows.map((r) => ({
        url: r.url,
        finalUrl: r.finalUrl,
        status: r.status,
        statusLabel: r.statusLabel,
        category: r.category,
        scope: r.scope,
        type: r.type,
        context: r.context,
        sources: r.sources,
        timeMs: r.time,
      })),
    };
    triggerDownload(
      `${slug}-links.json`,
      `${JSON.stringify(payload, null, 2)}\n`,
      "application/json;charset=utf-8"
    );
    return;
  }

  if (format === "curl") {
    const lines = [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "",
      ...rows.map(
        (r) =>
          `curl -sS -o /dev/null -w "%{http_code}\\t%{time_total}s\\t%{url_effective}\\n" -L ${escapeShellSingleQuote(r.url)}`
      ),
    ];
    triggerDownload(`${slug}-curl.sh`, `${lines.join("\n")}\n`, "text/x-shellscript;charset=utf-8");
  }
}

// --- Status Popover Tooltips (modern-web-guidance: tooltip) -----------------

function initStatusTooltips() {
  document.addEventListener(
    "toggle",
    (event) => {
      const popover = event.target;
      if (!(popover instanceof HTMLElement) || !popover.id || !popover.hasAttribute("popover")) return;
      const open = event.newState === "open";
      const selector = `[interestfor="${CSS.escape(popover.id)}"]`;
      for (const trigger of document.querySelectorAll(selector)) {
        trigger.setAttribute("aria-expanded", String(open));
      }
    },
    true
  );

  if (Object.hasOwn(HTMLElement.prototype, "popover")) {
    const probe = document.createElement("p");
    probe.popover = "hint";
    if (probe.popover !== "hint") {
      document.addEventListener(
        "beforetoggle",
        (event) => {
          const target = event.target;
          if (!(target instanceof HTMLElement) || event.newState !== "open") return;
          if (
            target.getAttribute("popover") === "hint" &&
            target.id &&
            document.querySelector(`[popovertarget="${CSS.escape(target.id)}"]`)
          ) {
            target.popover = "auto";
          }
        },
        true
      );
    }
  }

  if (!("interestForElement" in HTMLButtonElement.prototype) && Object.hasOwn(HTMLElement.prototype, "popover")) {
    let openTip = null;
    let openTrigger = null;
    let showTimer;
    let hideTimer;

    const getTip = (trigger) => {
      const id = trigger?.getAttribute?.("interestfor");
      return id ? document.getElementById(id) : null;
    };

    const showTip = (trigger, immediate = false) => {
      const tip = getTip(trigger);
      if (!tip) return;
      clearTimeout(hideTimer);
      if (openTip === tip && tip.matches(":popover-open")) return;
      clearTimeout(showTimer);
      const delay = immediate || openTip ? 0 : 150;
      showTimer = setTimeout(() => {
        if (openTip && openTip !== tip && openTip.matches(":popover-open")) {
          try {
            openTip.hidePopover();
          } catch {
            // ignore
          }
        }
        try {
          tip.showPopover({ source: trigger });
          openTip = tip;
          openTrigger = trigger;
        } catch {
          // ignore if disconnected
        }
      }, delay);
    };

    const scheduleHide = (tip) => {
      clearTimeout(showTimer);
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        if (tip?.matches?.(":popover-open")) {
          try {
            tip.hidePopover();
          } catch {
            // ignore
          }
        }
        if (openTip === tip) {
          openTip = null;
          openTrigger = null;
        }
      }, 120);
    };

    document.addEventListener("pointerover", (e) => {
      const trigger = e.target.closest?.("button[interestfor]");
      if (trigger) {
        showTip(trigger);
        return;
      }
      if (openTip && e.target.closest?.(`[popover]#${CSS.escape(openTip.id)}`)) {
        clearTimeout(hideTimer);
      }
    });

    document.addEventListener("pointerout", (e) => {
      const trigger = e.target.closest?.("button[interestfor]");
      const tip = trigger ? getTip(trigger) : openTip && e.target.closest?.(`[popover]#${CSS.escape(openTip.id)}`);
      if (!tip) return;
      const related = e.relatedTarget;
      if (related && (tip.contains(related) || openTrigger?.contains(related))) return;
      scheduleHide(tip);
    });

    document.addEventListener("focusin", (e) => {
      const trigger = e.target.closest?.("button[interestfor]");
      if (trigger) showTip(trigger, true);
    });

    document.addEventListener("focusout", (e) => {
      const trigger = e.target.closest?.("button[interestfor]");
      if (!trigger) return;
      const tip = getTip(trigger);
      if (tip) scheduleHide(tip);
    });
  }
}

// --- WebMCP Declarative Form Response ---------------------------------------

let onNextCrawlStart = null;

function summarizeAuditForAgent(session) {
  const summary = { total: session.results.length, healthy: 0, redirects: 0, broken: 0, cors: 0 };
  const brokenLinks = [];
  const redirects = [];
  const corsLinks = [];

  for (const r of session.results) {
    if (r.category === "ok") {
      summary.healthy += 1;
    } else if (r.category === "redirect") {
      summary.redirects += 1;
      redirects.push({
        url: r.url,
        finalUrl: r.finalUrl,
        status: r.status,
        statusLabel: r.statusLabel,
      });
    } else if (r.category === "error") {
      summary.broken += 1;
      brokenLinks.push({
        url: r.url,
        status: r.status,
        statusLabel: r.statusLabel,
        sources: r.sources,
      });
    } else if (r.category === "cors") {
      summary.cors += 1;
      corsLinks.push({ url: r.url, sources: r.sources });
    }
  }

  return {
    seedUrl: session.seedUrl,
    durationMs: session.elapsedMs,
    summary,
    brokenLinks,
    redirects,
    ...(corsLinks.length ? { corsLinks } : {}),
  };
}

function initWebMcp() {
  document.addEventListener(
    "submit",
    (event) => {
      if (event.target?.id !== "scan-form") return;
      if (!event.agentInvoked || typeof event.respondWith !== "function") return;

      const rawUrl = String(new FormData(event.target).get("url") || "").trim();
      const seedUrl = normalizeUrl(rawUrl);
      if (!seedUrl) {
        event.respondWith(
          Promise.resolve({
            error: "Enter a full URL including https:// or http:// to begin an audit.",
          })
        );
        return;
      }

      const resultPromise = new Promise((resolve) => {
        onNextCrawlStart = (session) => {
          session.done.then(() => resolve(summarizeAuditForAgent(session)));
        };
      });
      event.respondWith(resultPromise);
    },
    true
  );
}

// --- Sitemap Graph (Mermaid + Excalidraw) -----------------------------------

const MAX_GRAPH_LEVELS = 3; // Level 0 (root) -> Level 1 (section) -> Level 2 (sub-section / template)
const MAX_CHILDREN_PER_NODE = 6;
const MERMAID_CDN = "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";

let mermaidPromise = null;
let graphRenderSeq = 0;

function loadMermaid() {
  if (!mermaidPromise) {
    mermaidPromise = import(MERMAID_CDN)
      .then((mod) => mod.default || mod)
      .catch((err) => {
        mermaidPromise = null;
        throw err;
      });
  }
  return mermaidPromise;
}

const TEMPLATE_BY_SEGMENT = Object.freeze({
  blog: "article",
  blogs: "article",
  post: "article",
  posts: "article",
  article: "article",
  articles: "article",
  artikel: "article",
  artikelen: "article",
  news: "article",
  nieuws: "article",
  story: "article",
  stories: "article",
  verhalen: "article",
  guide: "article",
  guides: "article",
  gids: "article",
  gidsen: "article",
  kennisbank: "article",
  tips: "article",
  docs: "doc",
  doc: "doc",
  help: "doc",
  faq: "doc",
  product: "product",
  products: "product",
  producten: "product",
  shop: "product",
  item: "item",
  items: "item",
  category: "category",
  categories: "category",
  categorie: "category",
  tag: "tag",
  tags: "tag",
  author: "author",
  authors: "author",
  team: "profile",
});

function inferTemplateName(parentSegment, ancestorSegments = []) {
  const seg = (parentSegment || "").toLowerCase();
  if (TEMPLATE_BY_SEGMENT[seg]) return `[${TEMPLATE_BY_SEGMENT[seg]}]`;
  for (let i = ancestorSegments.length - 1; i >= 0; i -= 1) {
    const anc = ancestorSegments[i].toLowerCase();
    if (TEMPLATE_BY_SEGMENT[anc]) return `[${TEMPLATE_BY_SEGMENT[anc]}]`;
  }
  if (seg && seg !== "/") {
    const clean = seg.replace(/\.[^.]+$/, "");
    return `[${clean}-article]`;
  }
  return "[article]";
}

function looksLikeArticleSlug(segment) {
  if (!segment) return false;
  if (/^\d{4}$/.test(segment) || /^\d+$/.test(segment)) return true;
  if (segment.includes("-") && segment.length >= 10) return true;
  return false;
}

function worstCategory(a, b) {
  const rank = { error: 3, redirect: 2, cors: 1, ok: 0, more: -1, template: -1 };
  return (rank[b] ?? 0) > (rank[a] ?? 0) ? b : a;
}

function shortLabel(text, max = 30) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function selectGraphData(session, scope = "pages") {
  const pool =
    scope === "all"
      ? session.emitted
      : session.emitted.filter(
          (r) => r.url === session.seedUrl || (r.scope === "Internal" && r.type === "Page")
        );

  const seedHost = new URL(session.seedUrl).host;
  const root = {
    segment: "/",
    path: "/",
    url: session.seedUrl,
    category: session.emitted.find((r) => r.url === session.seedUrl)?.category || "ok",
    statusLabel: "",
    children: new Map(),
    descendantCount: 0,
  };

  const ensureChild = (parent, segment, fullPath) => {
    let child = parent.children.get(segment);
    if (!child) {
      child = {
        segment,
        path: fullPath,
        url: null,
        category: "ok",
        statusLabel: "",
        children: new Map(),
        descendantCount: 0,
      };
      parent.children.set(segment, child);
    }
    return child;
  };

  const externalHosts = new Map();
  const assetGroups = new Map();

  for (const r of pool) {
    if (r.url === session.seedUrl) {
      root.category = r.category;
      root.statusLabel = r.category !== "ok" ? r.statusLabel : "";
      continue;
    }

    let parsed;
    try {
      parsed = new URL(r.url);
    } catch {
      continue;
    }

    if (r.scope === "External") {
      const entry = externalHosts.get(parsed.host) || { count: 0, category: "ok", url: r.url };
      entry.count += 1;
      entry.category = worstCategory(entry.category, r.category);
      externalHosts.set(parsed.host, entry);
      continue;
    }

    if (scope === "all" && r.type !== "Page") {
      const entry = assetGroups.get(r.type) || { count: 0, category: "ok" };
      entry.count += 1;
      entry.category = worstCategory(entry.category, r.category);
      assetGroups.set(r.type, entry);
      continue;
    }

    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length === 0) {
      root.category = worstCategory(root.category, r.category);
      continue;
    }

    let curr = root;
    let builtPath = "";
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      builtPath += `/${seg}`;
      curr = ensureChild(curr, seg, builtPath);
      if (i === segments.length - 1) {
        curr.url = r.url;
        curr.category = worstCategory(curr.category, r.category);
        if (r.category !== "ok" && r.statusLabel) curr.statusLabel = r.statusLabel;
      }
    }
  }

  // Count total leaf/url descendants for template summaries
  const countLeaves = (node) => {
    if (node.children.size === 0) return node.url ? 1 : 0;
    let total = node.url ? 1 : 0;
    for (const child of node.children.values()) {
      total += countLeaves(child);
    }
    node.descendantCount = total - (node.url ? 1 : 0);
    return total;
  };
  countLeaves(root);

  // Convert trie into a clean 3-level tree (depths 0, 1, 2) with template detection & ellipsis
  const nodes = [];
  const edges = [];
  let seq = 0;

  const pushNode = (label, depth, category, url = null) => {
    const id = `n${seq++}`;
    nodes.push({ id, label, depth, category, url });
    return id;
  };

  const rootLabel = root.statusLabel ? `${seedHost} (${root.statusLabel})` : seedHost;
  const rootId = pushNode(shortLabel(rootLabel, 34), 0, root.category, root.url);

  const expand = (trieNode, parentId, depth, ancestors) => {
    if (depth >= MAX_GRAPH_LEVELS) return;

    const entries = [...trieNode.children.values()];
    if (!entries.length) return;

    // Separate leaf children that look like articles/collection items from sub-sections
    const leaves = entries.filter((c) => c.children.size === 0);
    const branches = entries.filter((c) => c.children.size > 0);
    const slugLeaves = leaves.filter((c) => looksLikeArticleSlug(c.segment));
    const collapseLeavesAsTemplate =
      depth >= 1 && (slugLeaves.length >= 2 || (leaves.length >= 3 && depth === MAX_GRAPH_LEVELS - 1));

    const items = [];

    for (const child of branches) {
      const isLastLevel = depth === MAX_GRAPH_LEVELS - 1;
      let label = `/${child.segment}`;
      if (isLastLevel && child.descendantCount > 0) {
        const tpl = inferTemplateName(child.segment, [...ancestors, child.segment]);
        label = `/${child.segment}/${tpl} (${child.descendantCount})`;
      } else if (child.statusLabel) {
        label = `${label} (${child.statusLabel})`;
      }
      items.push({
        label: shortLabel(label, 34),
        category: child.category,
        url: child.url,
        trieNode: isLastLevel ? null : child,
        nextAncestors: [...ancestors, child.segment],
      });
    }

    if (collapseLeavesAsTemplate) {
      const tpl = inferTemplateName(trieNode.segment, ancestors);
      let cat = "ok";
      for (const l of leaves) cat = worstCategory(cat, l.category);
      items.push({
        label: `${tpl} (${leaves.length})`,
        category: cat === "error" || cat === "redirect" ? cat : "template",
        url: null,
        trieNode: null,
      });
    } else {
      for (const leaf of leaves) {
        let label = `/${leaf.segment}`;
        if (leaf.statusLabel) label = `${label} (${leaf.statusLabel})`;
        items.push({
          label: shortLabel(label, 34),
          category: leaf.category,
          url: leaf.url,
          trieNode: null,
        });
      }
    }

    // Abbreviate wide levels with a single ellipsis node
    const visible =
      items.length > MAX_CHILDREN_PER_NODE + 1 ? items.slice(0, MAX_CHILDREN_PER_NODE) : items;
    const hiddenCount = items.length - visible.length;

    for (const item of visible) {
      const childId = pushNode(item.label, depth, item.category, item.url);
      edges.push([parentId, childId]);
      if (item.trieNode) {
        expand(item.trieNode, childId, depth + 1, item.nextAncestors);
      }
    }

    if (hiddenCount > 0) {
      const moreId = pushNode(`… (+${hiddenCount} more)`, depth, "more", null);
      edges.push([parentId, moreId]);
    }
  };

  expand(root, rootId, 1, []);

  // In "all" scope, add compact grouped branches at Level 1 for Assets and External hosts
  if (scope === "all") {
    if (assetGroups.size > 0) {
      const totalAssets = [...assetGroups.values()].reduce((s, v) => s + v.count, 0);
      const assetsId = pushNode(`Assets (${totalAssets})`, 1, "cors", null);
      edges.push([rootId, assetsId]);
      const sortedAssets = [...assetGroups.entries()].sort((a, b) => b[1].count - a[1].count);
      const vis = sortedAssets.slice(0, MAX_CHILDREN_PER_NODE);
      for (const [type, info] of vis) {
        const id = pushNode(`${type} (${info.count})`, 2, info.category, null);
        edges.push([assetsId, id]);
      }
      if (sortedAssets.length > vis.length) {
        const moreId = pushNode(`… (+${sortedAssets.length - vis.length} more)`, 2, "more", null);
        edges.push([assetsId, moreId]);
      }
    }

    if (externalHosts.size > 0) {
      const totalExt = [...externalHosts.values()].reduce((s, v) => s + v.count, 0);
      const extId = pushNode(`External (${totalExt})`, 1, "cors", null);
      edges.push([rootId, extId]);
      const sortedExt = [...externalHosts.entries()].sort((a, b) => b[1].count - a[1].count);
      const vis = sortedExt.slice(0, MAX_CHILDREN_PER_NODE);
      for (const [host, info] of vis) {
        const id = pushNode(shortLabel(`${host} (${info.count})`, 30), 2, info.category, info.url);
        edges.push([extId, id]);
      }
      if (sortedExt.length > vis.length) {
        const moreId = pushNode(`… (+${sortedExt.length - vis.length} more)`, 2, "more", null);
        edges.push([extId, moreId]);
      }
    }
  }

  return {
    seedUrl: session.seedUrl,
    nodes,
    edges,
    totalInScope: pool.length,
    truncated: pool.length > nodes.length,
  };
}

function sanitizeMermaidLabel(text) {
  return String(text)
    .replaceAll('"', "'")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\n", " ");
}

function buildMermaidSitemap(graphData, isDark = true) {
  const lines = ["flowchart TD"];

  for (const node of graphData.nodes) {
    lines.push(`  ${node.id}["${sanitizeMermaidLabel(node.label)}"]:::${node.category}`);
  }
  for (const [from, to] of graphData.edges) {
    lines.push(`  ${from} --> ${to}`);
  }

  lines.push("  linkStyle default stroke-width:1px");
  if (isDark) {
    lines.push(
      "  classDef ok fill:#123828,stroke:#34d399,stroke-width:1px,color:#ecfdf5",
      "  classDef redirect fill:#3b2b10,stroke:#fbbf24,stroke-width:1px,color:#fffbeb",
      "  classDef error fill:#3f151d,stroke:#f87171,stroke-width:1px,color:#fef2f2",
      "  classDef cors fill:#1e293b,stroke:#94a3b8,stroke-width:1px,color:#f1f5f9",
      "  classDef template fill:#1e1b4b,stroke:#818cf8,stroke-width:1px,stroke-dasharray:4 2,color:#e0e7ff",
      "  classDef more fill:transparent,stroke:#94a3b8,stroke-width:1px,stroke-dasharray:4 4,color:#94a3b8"
    );
  } else {
    lines.push(
      "  classDef ok fill:#d1fae5,stroke:#047857,stroke-width:1px,color:#065f46",
      "  classDef redirect fill:#fef3c7,stroke:#b45309,stroke-width:1px,color:#78350f",
      "  classDef error fill:#ffdad6,stroke:#ba1a1a,stroke-width:1px,color:#93000a",
      "  classDef cors fill:#efeeeb,stroke:#707974,stroke-width:1px,color:#1a1c1a",
      "  classDef template fill:#e8eaf6,stroke:#5c6bc0,stroke-width:1px,stroke-dasharray:4 2,color:#1a237e",
      "  classDef more fill:transparent,stroke:#707974,stroke-width:1px,stroke-dasharray:4 4,color:#404945"
    );
  }
  return `${lines.join("\n")}\n`;
}

function buildExcalidrawScene(graphData) {
  const palette = {
    ok: { stroke: "#2f9e44", bg: "#ebfbee" },
    redirect: { stroke: "#e67700", bg: "#fff9db" },
    error: { stroke: "#e03131", bg: "#fff5f5" },
    cors: { stroke: "#495057", bg: "#f1f3f5" },
    template: { stroke: "#5c7cfa", bg: "#edf2ff" },
    more: { stroke: "#868e96", bg: "transparent" },
  };

  const BOX_W = 220;
  const BOX_H = 52;
  const GAP_X = 36;
  const GAP_Y = 92;

  const nodeById = new Map(graphData.nodes.map((n) => [n.id, n]));
  const childrenById = new Map(graphData.nodes.map((n) => [n.id, []]));
  for (const [from, to] of graphData.edges) {
    childrenById.get(from)?.push(to);
  }

  // Recursive subtree layout: each parent sits centered above its own children so arrows never cross boxes
  const spanWidth = new Map();
  const measure = (id) => {
    const kids = childrenById.get(id) || [];
    if (!kids.length) {
      spanWidth.set(id, BOX_W);
      return BOX_W;
    }
    const total = kids.reduce((sum, cid) => sum + measure(cid), 0) + (kids.length - 1) * GAP_X;
    const width = Math.max(BOX_W, total);
    spanWidth.set(id, width);
    return width;
  };

  const positions = new Map();
  const place = (id, leftX, depth) => {
    const width = spanWidth.get(id) || BOX_W;
    const x = leftX + (width - BOX_W) / 2;
    const y = depth * (BOX_H + GAP_Y);
    positions.set(id, { x, y });

    const kids = childrenById.get(id) || [];
    if (!kids.length) return;
    const kidsTotal = kids.reduce((s, cid) => s + (spanWidth.get(cid) || BOX_W), 0) + (kids.length - 1) * GAP_X;
    let cursor = leftX + (width - kidsTotal) / 2;
    for (const cid of kids) {
      place(cid, cursor, depth + 1);
      cursor += (spanWidth.get(cid) || BOX_W) + GAP_X;
    }
  };

  if (graphData.nodes.length) {
    const rootId = graphData.nodes[0].id;
    const rootSpan = measure(rootId);
    place(rootId, -rootSpan / 2, 0);
  }

  const elements = [];
  const rectById = new Map();
  let seed = 1001;
  const now = Date.now();

  const baseProps = (id, type, x, y, width, height) => ({
    id,
    type,
    x,
    y,
    width,
    height,
    angle: 0,
    strokeWidth: 1,
    strokeStyle: "solid",
    roughness: 0,
    opacity: 100,
    groupIds: [],
    frameId: null,
    seed: seed++,
    version: 1,
    versionNonce: seed++,
    isDeleted: false,
    updated: now,
    link: null,
    locked: false,
  });

  for (const node of graphData.nodes) {
    const pos = positions.get(node.id);
    if (!pos) continue;
    const colors = palette[node.category] || palette.cors;
    const rectId = `rect-${node.id}`;
    const textId = `text-${node.id}`;
    const isDashed = node.category === "more" || node.category === "template";

    const rect = {
      ...baseProps(rectId, "rectangle", pos.x, pos.y, BOX_W, BOX_H),
      strokeColor: colors.stroke,
      backgroundColor: colors.bg,
      strokeStyle: isDashed ? "dashed" : "solid",
      fillStyle: "solid",
      roundness: { type: 3 },
      boundElements: [{ id: textId, type: "text" }],
      link: node.url,
    };
    const text = {
      ...baseProps(textId, "text", pos.x + 10, pos.y + 16, BOX_W - 20, 22),
      strokeColor: "#1e1e1e",
      backgroundColor: "transparent",
      fillStyle: "solid",
      roundness: null,
      boundElements: null,
      text: node.label,
      fontSize: 15,
      fontFamily: 2,
      textAlign: "center",
      verticalAlign: "middle",
      containerId: rectId,
      originalText: node.label,
      autoResize: true,
      lineHeight: 1.25,
    };

    elements.push(rect, text);
    rectById.set(node.id, rect);
  }

  graphData.edges.forEach(([fromId, toId], idx) => {
    const src = rectById.get(fromId);
    const dst = rectById.get(toId);
    if (!src || !dst) return;

    const arrowId = `arrow-${idx}`;
    const startX = src.x + src.width / 2;
    const startY = src.y + src.height;
    const endX = dst.x + dst.width / 2;
    const endY = dst.y;
    const dx = endX - startX;
    const dy = endY - startY;

    elements.push({
      ...baseProps(arrowId, "arrow", startX, startY, Math.abs(dx), Math.abs(dy)),
      strokeColor: "#64748b",
      backgroundColor: "transparent",
      fillStyle: "solid",
      roundness: { type: 2 },
      boundElements: null,
      points: [
        [0, 0],
        [dx, dy],
      ],
      lastCommittedPoint: null,
      startBinding: { elementId: src.id, focus: 0, gap: 4 },
      endBinding: { elementId: dst.id, focus: 0, gap: 4 },
      startArrowhead: null,
      endArrowhead: "arrow",
      elbowed: false,
    });
    src.boundElements.push({ id: arrowId, type: "arrow" });
    dst.boundElements.push({ id: arrowId, type: "arrow" });
  });

  return {
    type: "excalidraw",
    version: 2,
    source: location.origin,
    elements,
    appState: {
      gridSize: null,
      viewBackgroundColor: "#ffffff",
    },
    files: {},
  };
}

function initGraphDialog() {
  const dialog = document.getElementById("graph-dialog");
  const metaEl = document.getElementById("graph-meta");
  const stageEl = document.getElementById("graph-stage");
  const sourceEl = document.getElementById("graph-source");
  const sourceCodeEl = sourceEl?.querySelector("code");
  const copyBtn = document.getElementById("graph-copy-mmd");
  const downloadMmdBtn = document.getElementById("graph-download-mmd");
  const downloadExcalidrawBtn = document.getElementById("graph-download-excalidraw");
  if (!dialog || !stageEl || !sourceEl || !sourceCodeEl) return;

  const state = {
    scope: "pages",
    view: "diagram",
    lastData: null,
    lastMermaid: "",
  };

  const syncPressed = () => {
    for (const btn of dialog.querySelectorAll("[data-graph-scope]")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.graphScope === state.scope));
    }
    for (const btn of dialog.querySelectorAll("[data-graph-view]")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.graphView === state.view));
    }
  };

  const darkSchemeQuery = window.matchMedia?.("(prefers-color-scheme: dark)");

  const renderGraph = async () => {
    if (!activeSession || activeSession.emitted.length === 0) return;

    const isDark = Boolean(darkSchemeQuery?.matches);
    const data = selectGraphData(activeSession, state.scope);
    const mmd = buildMermaidSitemap(data, isDark);
    state.lastData = data;
    state.lastMermaid = mmd;

    if (metaEl) {
      metaEl.textContent = `${data.nodes.length} node${data.nodes.length === 1 ? "" : "s"} · ${data.totalInScope} URL${data.totalInScope === 1 ? "" : "s"} in scope · 3 levels`;
    }

    sourceCodeEl.textContent = mmd;
    const showSource = state.view === "source";
    stageEl.hidden = showSource;
    sourceEl.hidden = !showSource;
    if (showSource) return;

    if (data.nodes.length === 0) {
      stageEl.innerHTML = `<p>No matching URLs for this scope. Switch to All links &amp; assets.</p>`;
      return;
    }

    const seq = ++graphRenderSeq;
    stageEl.innerHTML = `<p>Rendering sitemap graph…</p>`;

    try {
      const mermaid = await loadMermaid();
      if (seq !== graphRenderSeq) return;
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: isDark ? "dark" : "neutral",
        look: "classic",
        flowchart: { htmlLabels: false, curve: "basis" },
      });
      const { svg } = await mermaid.render(`sitemap-graph-${seq}`, mmd);
      if (seq !== graphRenderSeq) return;
      stageEl.innerHTML = svg;
    } catch {
      if (seq !== graphRenderSeq) return;
      stageEl.innerHTML = `<p>Could not load Mermaid renderer (offline or blocked). Switch to Mermaid source or download .excalidraw below.</p>`;
    }
  };

  darkSchemeQuery?.addEventListener?.("change", () => {
    if (dialog.open) renderGraph();
  });

  document.addEventListener("click", (e) => {
    if (e.target.closest?.("[data-open-graph]")) {
      syncPressed();
      renderGraph();
      queueMicrotask(() => {
        if (!dialog.open) dialog.showModal();
      });
      return;
    }

    if (e.target.closest?.("[data-close-graph]")) {
      if (dialog.open) dialog.close();
    }
  });

  dialog.addEventListener("click", (e) => {
    const scopeBtn = e.target.closest?.("[data-graph-scope]");
    if (scopeBtn) {
      state.scope = scopeBtn.dataset.graphScope;
      syncPressed();
      renderGraph();
      return;
    }

    const viewBtn = e.target.closest?.("[data-graph-view]");
    if (viewBtn) {
      state.view = viewBtn.dataset.graphView;
      syncPressed();
      renderGraph();
    }
  });

  // Fallback light-dismiss for browsers without closedby="any" (modern-web-guidance: dialog)
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const outside = (e) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", (e) => {
      pressedOutside = outside(e);
    });
    dialog.addEventListener("pointerup", (e) => {
      if (pressedOutside && outside(e)) dialog.close();
    });
  }

  copyBtn?.addEventListener("click", async () => {
    if (!state.lastMermaid) return;
    const prev = copyBtn.textContent;
    try {
      await navigator.clipboard.writeText(state.lastMermaid);
      copyBtn.textContent = "Copied!";
    } catch {
      copyBtn.textContent = "Copy failed";
    }
    setTimeout(() => {
      copyBtn.textContent = prev;
    }, 1800);
  });

  downloadMmdBtn?.addEventListener("click", () => {
    if (!activeSession || !state.lastMermaid) return;
    const slug = exportSlug(activeSession.seedUrl);
    triggerDownload(`${slug}-sitemap.mmd`, state.lastMermaid, "text/plain;charset=utf-8");
  });

  downloadExcalidrawBtn?.addEventListener("click", () => {
    if (!activeSession || !state.lastData) return;
    const slug = exportSlug(activeSession.seedUrl);
    const scene = buildExcalidrawScene(state.lastData);
    triggerDownload(
      `${slug}-sitemap.excalidraw`,
      `${JSON.stringify(scene, null, 2)}\n`,
      "application/json;charset=utf-8"
    );
  });
}

// --- PWA Service Worker -----------------------------------------------------

function registerServiceWorker() {
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    });
  }
}

initValidationSync();
initInteractions();
initWebMcp();
initSettingsDialog();
initGraphDialog();
initStatusTooltips();
registerServiceWorker();
