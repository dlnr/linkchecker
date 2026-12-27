import { parseHarFile } from "./har.js";
import { bridge } from "./bridge.js";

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

function parseFragment(rawHash) {
  if (!rawHash || typeof rawHash !== "string") return null;
  const withoutHash = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  if (!withoutHash) return null;
  const directiveIdx = withoutHash.indexOf(":~:");
  const raw = directiveIdx === -1 ? withoutHash : withoutHash.slice(0, directiveIdx);
  if (!raw) return null;

  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  if (!decoded || decoded.toLowerCase() === "top") return null;
  return { raw, decoded };
}

function normalizeLinkUrl(raw, base) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("#")) {
    const fragment = parseFragment(trimmed);
    if (!fragment) return null;
    if (!base) return null;
    try {
      const u = new URL(base);
      if (IGNORED_PROTOCOLS.has(u.protocol)) return null;
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      if (!u.hostname) return null;
      u.hash = "";
      const baseUrl = u.href;
      return { url: `${baseUrl}#${fragment.raw}`, baseUrl, fragment };
    } catch {
      return null;
    }
  }

  try {
    const u = base ? new URL(trimmed, base) : new URL(trimmed);
    if (IGNORED_PROTOCOLS.has(u.protocol)) return null;
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!u.hostname) return null;
    const fragment = parseFragment(u.hash);
    u.hash = "";
    const baseUrl = u.href;
    return {
      url: fragment ? `${baseUrl}#${fragment.raw}` : baseUrl,
      baseUrl,
      fragment,
    };
  } catch {
    return null;
  }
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

function extractDocumentIds(doc) {
  const ids = new Set();
  for (const el of doc.querySelectorAll("[id]")) {
    const id = el.getAttribute("id");
    if (id) ids.add(id);
  }
  for (const el of doc.querySelectorAll("a[name]")) {
    const name = el.getAttribute("name");
    if (name) ids.add(name);
  }
  return ids;
}

function hasMatchingFragment(ids, fragment) {
  return Boolean(ids && fragment && (ids.has(fragment.raw) || ids.has(fragment.decoded)));
}

function classifyRedirectStatus(status) {
  if (status === 301 || status === 308) return "permanent";
  if (status === 302 || status === 303 || status === 307) return "temporary";
  if (status >= 300 && status < 400) return "other";
  if (status === null || status === undefined) return "opaque";
  return "final";
}

function isMixedContentDowngrade(fromUrl, toUrl) {
  try {
    return new URL(fromUrl).protocol === "https:" && new URL(toUrl).protocol === "http:";
  } catch {
    return false;
  }
}

function parseProxyRedirectChain(rawHeader) {
  if (!rawHeader || typeof rawHeader !== "string") return null;
  try {
    const parsed = JSON.parse(rawHeader);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    return parsed
      .filter((hop) => hop && typeof hop.url === "string")
      .map((hop) => ({
        url: hop.url,
        status: Number.isFinite(hop.status) ? hop.status : null,
        durationMs: Number.isFinite(hop.durationMs) ? hop.durationMs : null,
        loop: Boolean(hop.loop),
        truncated: Boolean(hop.truncated),
      }));
  } catch {
    return null;
  }
}

function buildRedirectInfo({
  initialUrl,
  finalUrl,
  rawHops = null,
  finalStatus = null,
  totalLatencyMs = 0,
  isLoop = false,
  chainIncomplete = false,
  limitationNote = "",
}) {
  if (Array.isArray(rawHops) && rawHops.length > 0) {
    let prevUrl = null;
    let mixedContentDowngrade = false;
    let hasPermanent = false;
    let hasTemporary = false;
    let primaryStatus = null;
    let loopDetected = Boolean(isLoop);
    let transitionCount = 0;

    const hops = rawHops.map((hop) => {
      const isTruncated = Boolean(hop.truncated);
      const isHopLoop = Boolean(hop.loop);
      if (isHopLoop) loopDetected = true;

      const downgrade =
        !isTruncated && prevUrl ? isMixedContentDowngrade(prevUrl, hop.url) : false;
      if (downgrade) mixedContentDowngrade = true;

      if (hop.status >= 300 && hop.status < 400) {
        transitionCount += 1;
        if (primaryStatus === null) primaryStatus = hop.status;
        if (hop.status === 301 || hop.status === 308) hasPermanent = true;
        else if (hop.status === 302 || hop.status === 303 || hop.status === 307) {
          hasTemporary = true;
        }
      }

      const classification = isHopLoop
        ? "loop"
        : isTruncated
          ? "truncated"
          : classifyRedirectStatus(hop.status);

      if (!isTruncated) prevUrl = hop.url;
      return {
        url: hop.url,
        status: hop.status,
        durationMs: Number.isFinite(hop.durationMs) ? hop.durationMs : null,
        classification,
        downgrade,
        loop: isHopLoop,
        truncated: isTruncated,
      };
    });

    const hopCount = transitionCount > 0 ? transitionCount : Math.max(1, hops.length - 1);
    const kind = loopDetected
      ? "loop"
      : hasPermanent && hasTemporary
        ? "mixed"
        : hasPermanent
          ? "permanent"
          : hasTemporary
            ? "temporary"
            : "redirect";

    return {
      initialUrl,
      finalUrl: finalUrl || hops[hops.length - 1]?.url || initialUrl,
      hops,
      hopCount,
      totalLatencyMs: Math.max(0, Math.round(totalLatencyMs)),
      primaryStatus,
      hasPermanent,
      hasTemporary,
      mixedContentDowngrade,
      isLoop: loopDetected,
      kind,
      chainIncomplete: Boolean(chainIncomplete),
      limitationNote,
    };
  }

  if (isLoop) {
    return {
      initialUrl,
      finalUrl: finalUrl || initialUrl,
      hops: [
        {
          url: initialUrl,
          status: null,
          durationMs: null,
          classification: "opaque",
          downgrade: false,
          loop: false,
          truncated: false,
        },
        {
          url: finalUrl || initialUrl,
          status: null,
          durationMs: totalLatencyMs || null,
          classification: "loop",
          downgrade: false,
          loop: true,
          truncated: false,
        },
      ],
      hopCount: 1,
      totalLatencyMs: Math.max(0, Math.round(totalLatencyMs)),
      primaryStatus: null,
      hasPermanent: false,
      hasTemporary: false,
      mixedContentDowngrade: false,
      isLoop: true,
      kind: "loop",
      chainIncomplete: true,
      limitationNote:
        limitationNote ||
        "Redirect loop (or broken cross-origin redirect chain) detected. Browser security hides intermediate hops.",
    };
  }

  const resolvedFinal = finalUrl || initialUrl;
  const downgrade = isMixedContentDowngrade(initialUrl, resolvedFinal);
  return {
    initialUrl,
    finalUrl: resolvedFinal,
    hops: [
      {
        url: initialUrl,
        status: null,
        durationMs: null,
        classification: "opaque",
        downgrade: false,
        loop: false,
        truncated: false,
      },
      {
        url: resolvedFinal,
        status: finalStatus || null,
        durationMs: Math.max(0, Math.round(totalLatencyMs)) || null,
        classification: "final",
        downgrade,
        loop: false,
        truncated: false,
      },
    ],
    hopCount: 1,
    totalLatencyMs: Math.max(0, Math.round(totalLatencyMs)),
    primaryStatus: null,
    hasPermanent: false,
    hasTemporary: false,
    mixedContentDowngrade: downgrade,
    isLoop: false,
    kind: "opaque",
    chainIncomplete: true,
    limitationNote:
      limitationNote ||
      "Browser fetch follows redirects opaquely — intermediate hop URLs, exact hop count, and 3xx status codes are hidden by browser/CORS restrictions.",
  };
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
  const ids = extractDocumentIds(doc);
  const baseEl = doc.querySelector("base[href]");
  const baseUrl = normalizeUrl(baseEl?.getAttribute("href"), pageUrl) || pageUrl;
  const refs = [];

  const pushResource = (raw, type, context = "") => {
    const resolved = normalizeUrl(raw, baseUrl);
    if (resolved) refs.push({ url: resolved, baseUrl: resolved, fragment: null, type, context });
  };

  for (const el of doc.querySelectorAll("a[href], area[href]")) {
    const text = (el.textContent || el.getAttribute("aria-label") || el.getAttribute("title") || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 48);
    const link = normalizeLinkUrl(el.getAttribute("href"), baseUrl);
    if (link) {
      refs.push({
        url: link.url,
        baseUrl: link.baseUrl,
        fragment: link.fragment,
        type: "Link",
        context: text ? `"${text}"` : "<a href>",
      });
    }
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
    pushResource(el.getAttribute("href"), type, `<link rel="${rel || "href"}">`);
  }

  for (const el of doc.querySelectorAll("script[src]")) {
    pushResource(el.getAttribute("src"), "Script", "<script src>");
  }

  for (const el of doc.querySelectorAll("img[src], img[srcset], source[src], source[srcset]")) {
    const fallbackType = el.tagName === "IMG" ? "Image" : "Media";
    const ctx = el.tagName === "IMG" ? "<img src>" : "<source>";
    if (el.hasAttribute("src")) pushResource(el.getAttribute("src"), fallbackType, ctx);
    if (el.hasAttribute("srcset")) {
      for (const candidate of parseSrcset(el.getAttribute("srcset"))) {
        pushResource(candidate, fallbackType, ctx);
      }
    }
  }

  for (const el of doc.querySelectorAll("video[src], video[poster], audio[src]")) {
    if (el.hasAttribute("src")) pushResource(el.getAttribute("src"), "Media", `<${el.tagName.toLowerCase()} src>`);
    if (el.hasAttribute("poster")) pushResource(el.getAttribute("poster"), "Image", "<video poster>");
  }

  for (const el of doc.querySelectorAll("iframe[src], embed[src], object[data]")) {
    pushResource(el.getAttribute("src") || el.getAttribute("data"), "Embed", `<${el.tagName.toLowerCase()}>`);
  }

  for (const el of doc.querySelectorAll("form[action]")) {
    pushResource(el.getAttribute("action"), "Form", "<form action>");
  }

  for (const styleEl of doc.querySelectorAll("style")) {
    for (const ref of extractCssUrls(styleEl.textContent || "", baseUrl)) {
      refs.push({ url: ref.url, baseUrl: ref.url, fragment: null, type: ref.type, context: ref.context });
    }
  }

  for (const el of doc.querySelectorAll("[style]")) {
    for (const ref of extractCssUrls(el.getAttribute("style") || "", baseUrl)) {
      refs.push({ url: ref.url, baseUrl: ref.url, fragment: null, type: ref.type, context: ref.context });
    }
  }

  return { refs, ids };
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
  } else if (counts.anchor > 0) {
    badgeText = `${counts.anchor} Anchor${counts.anchor === 1 ? "" : "s"}`;
    badgeCategory = "anchor";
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
    anchors: counts.anchor,
    redirects: counts.redirect,
    durationMs,
    badgeText,
    badgeCategory,
  };
}

// --- Crawler Session --------------------------------------------------------

class CrawlSession {
  constructor(seedUrl, config, options = {}) {
    const seedLink = normalizeLinkUrl(seedUrl) || { url: seedUrl, baseUrl: seedUrl, fragment: null };
    this.seedUrl = seedLink.url;
    this.seedBaseUrl = seedLink.baseUrl;
    this.seedOrigin = new URL(seedLink.baseUrl).origin;
    this.mode = options.mode === "har" ? "har" : "live";
    this.harFileName = options.harFileName || null;
    this.config = { ...config };
    this.controller = new AbortController();
    this.startedAt = performance.now();
    this.finishedAt = null;

    this.running = !options.skipInitialEnqueue;
    this.nextId = 1;
    this.queue = [];
    this.activeWorkers = 0;
    this.discovered = new Map();
    this.baseFetchCache = new Map();
    this.idUpgradeCache = new Map();
    this.urlsNeedingIds = new Set();
    this.crawledBaseUrls = new Set();
    this.expandedIds = new Set();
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

    if (!options.skipInitialEnqueue) {
      this.enqueue(seedLink.url, "Page", 0, null, "Seed URL", seedLink.baseUrl, seedLink.fragment);
      this.pump();
    } else {
      this.finishedAt = this.startedAt;
      this._resolveDone?.();
    }
  }

  static fromHar(parsedHar, config) {
    const session = new CrawlSession(parsedHar.seedUrl, config, {
      mode: "har",
      harFileName: parsedHar.fileName,
      skipInitialEnqueue: true,
    });

    for (const r of parsedHar.records) {
      const record = { ...r, id: session.nextId++ };
      session.results.push(record);
      session.emitted.push(record);
      if (record.type !== "Anchor") {
        const baseUrl = record.baseUrl || record.url;
        const isInternal = record.scope === "Internal";
        session.discovered.set(record.url, {
          url: record.url,
          baseUrl,
          fragment: record.fragment || null,
          type: record.type,
          depth: 0,
          isInternal,
          context: record.context || "",
          sources: [...(record.sources || [])],
          record,
        });
      }
    }

    if (parsedHar.pageIdsByUrl instanceof Map) {
      for (const [pageUrl, ids] of parsedHar.pageIdsByUrl.entries()) {
        const matching = session.emitted.find((r) => r.harCaptured && r.url === pageUrl);
        if (!matching) continue;
        session.baseFetchCache.set(
          pageUrl,
          Promise.resolve({
            baseUrl: pageUrl,
            finalUrl: matching.finalUrl,
            finalFragment: null,
            status: matching.status,
            statusLabel: matching.statusLabel,
            category: matching.category,
            type: matching.type,
            isHtml: true,
            isReadable: true,
            ids,
            redirect: matching.redirect || null,
            time: matching.time,
            viaProxy: false,
          })
        );
      }
    }

    return session;
  }

  clearHarData() {
    this.stop();
    this.discovered.clear();
    this.baseFetchCache.clear();
    this.idUpgradeCache.clear();
    this.urlsNeedingIds.clear();
    this.crawledBaseUrls.clear();
    this.expandedIds.clear();
    this.results.length = 0;
    this.emitted.length = 0;
    this.pendingEmit.length = 0;
    this.queue.length = 0;
    this.harFileName = null;
  }

  startLiveCheckUncaptured(singleUrl = null) {
    const targets = this.emitted.filter(
      (r) => r.category === "uncaptured" && (!singleUrl || r.url === singleUrl)
    );
    if (!targets.length) return false;

    const targetUrls = new Set(targets.map((r) => r.url));
    this.emitted = this.emitted.filter((r) => !targetUrls.has(r.url));
    this.results = this.results.filter((r) => !targetUrls.has(r.url));

    for (const r of targets) {
      const baseUrl = r.baseUrl || r.url;
      this.discovered.delete(r.url);
      this.baseFetchCache.delete(baseUrl);
    }

    if (this.controller.signal.aborted) {
      this.controller = new AbortController();
    }
    this.startedAt = performance.now();
    this.finishedAt = null;
    this.running = true;

    for (const r of targets) {
      const baseUrl = r.baseUrl || r.url;
      const isInternal = r.scope === "Internal";
      const entry = {
        url: r.url,
        baseUrl,
        fragment: r.fragment || null,
        type: r.type,
        depth: isInternal ? 1 : this.config.maxDepth,
        isInternal,
        context: r.context || "",
        sources: [...(r.sources || [])],
        record: null,
      };
      this.discovered.set(r.url, entry);
      this.queue.push(entry);
    }

    this.pump();
    return true;
  }

  enqueue(url, type, depth, sourceUrl, context = "", baseUrl = null, fragment = null) {
    const resolvedBase = baseUrl || normalizeUrl(url) || url;
    if (fragment) {
      this.urlsNeedingIds.add(resolvedBase);
    }

    const existing = this.discovered.get(url);
    if (existing) {
      if (sourceUrl && !existing.sources.includes(sourceUrl)) {
        existing.sources.push(sourceUrl);
      }
      return false;
    }

    const itemOrigin = new URL(resolvedBase).origin;
    const isInternal = itemOrigin === this.seedOrigin;

    if (this.discovered.size >= this.config.maxUrls) return false;

    const entry = {
      url,
      baseUrl: resolvedBase,
      fragment,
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

  async parseResponseResult(baseUrl, item, res, start, viaProxy) {
    const elapsed = Math.max(1, Math.round(performance.now() - start));
    const proxyStatus = viaProxy ? Number.parseInt(res.headers.get("x-proxy-status") || "", 10) : NaN;
    const status = Number.isFinite(proxyStatus) ? proxyStatus : res.status;
    const proxyFinal = viaProxy ? res.headers.get("x-proxy-final-url") : null;
    const proxyLoop = viaProxy && res.headers.get("x-proxy-redirect-loop") === "true";
    const proxyChain = viaProxy ? parseProxyRedirectChain(res.headers.get("x-proxy-redirect-chain")) : null;
    const contentType = res.headers.get("content-type") || "";
    const lowerCt = contentType.toLowerCase();
    const isHtml = lowerCt.includes("text/html") || lowerCt.includes("application/xhtml+xml");
    const isCss = lowerCt.includes("text/css");
    const type = inferTypeFromContentType(contentType, item.type);

    const rawFinalUrl = viaProxy
      ? proxyFinal && proxyFinal !== baseUrl
        ? proxyFinal
        : null
      : res.redirected && res.url && res.url !== baseUrl
        ? res.url
        : null;
    const finalUrl = rawFinalUrl ? normalizeUrl(rawFinalUrl) || rawFinalUrl : null;
    let finalFragment = null;
    if (rawFinalUrl) {
      try {
        finalFragment = parseFragment(new URL(rawFinalUrl).hash);
      } catch {
        finalFragment = null;
      }
    }

    const isRedirected =
      proxyLoop ||
      Boolean(finalUrl) ||
      Boolean(proxyChain && proxyChain.length > 1) ||
      (!viaProxy && Boolean(res.redirected));

    let redirect = null;
    if (proxyLoop) {
      redirect = buildRedirectInfo({
        initialUrl: baseUrl,
        finalUrl: rawFinalUrl || baseUrl,
        rawHops: proxyChain,
        finalStatus: status || null,
        totalLatencyMs: elapsed,
        isLoop: true,
        limitationNote: "Redirect loop detected (same URL revisited or max redirect limit exceeded).",
      });
    } else if (isRedirected || (status >= 300 && status < 400)) {
      const rawHops =
        proxyChain ||
        (status >= 300 && status < 400
          ? [
              { url: baseUrl, status, durationMs: elapsed },
              ...(rawFinalUrl ? [{ url: rawFinalUrl, status: null, durationMs: 0 }] : []),
            ]
          : null);
      redirect = buildRedirectInfo({
        initialUrl: baseUrl,
        finalUrl: rawFinalUrl || finalUrl || baseUrl,
        rawHops,
        finalStatus: status || null,
        totalLatencyMs: elapsed,
        isLoop: false,
      });
    }

    let category = "ok";
    let statusLabel = status ? `${status} ${SHORT_STATUS_TEXT[status] || "OK"}` : "200 OK";
    if (proxyLoop) {
      category = "error";
      statusLabel = "ERR Loop";
    } else if (status >= 400 || status === 0) {
      category = "error";
      statusLabel = status ? `${status} ${SHORT_STATUS_TEXT[status] || "Error"}` : "ERR Network";
    } else if (status >= 300 || isRedirected) {
      category = "redirect";
      if (status >= 300 && status < 400) {
        statusLabel = `${status} ${SHORT_STATUS_TEXT[status] || "Redirect"}`;
      } else if (redirect?.primaryStatus) {
        statusLabel = `${redirect.primaryStatus} → ${status || "OK"}`;
      } else {
        statusLabel = `3xx → ${status || "OK"}`;
      }
    }

    const canCrawl =
      !proxyLoop &&
      status > 0 &&
      status < 400 &&
      item.isInternal &&
      item.depth < this.config.maxDepth &&
      !this.crawledBaseUrls.has(baseUrl);
    const needIds =
      !proxyLoop &&
      status > 0 &&
      status < 400 &&
      isHtml &&
      (this.urlsNeedingIds.has(baseUrl) || Boolean(item.fragment));

    let ids = null;
    if (!proxyLoop && isHtml && (canCrawl || needIds)) {
      const text = await res.text();
      const extracted = extractHtmlReferences(text, finalUrl || baseUrl);
      ids = extracted.ids;
      if (canCrawl) {
        this.crawledBaseUrls.add(baseUrl);
        for (const ref of extracted.refs) {
          if (ref.fragment) this.urlsNeedingIds.add(ref.baseUrl);
        }
        for (const ref of extracted.refs) {
          if (!this.running) break;
          const refOrigin = new URL(ref.baseUrl).origin;
          const nextType =
            ref.type === "Link" && refOrigin === this.seedOrigin ? "Page" : ref.type;
          this.enqueue(
            ref.url,
            nextType,
            item.depth + 1,
            finalUrl || baseUrl,
            ref.context,
            ref.baseUrl,
            ref.fragment
          );
        }
        this.pump();
      }
    } else if (!proxyLoop && isCss && canCrawl) {
      this.crawledBaseUrls.add(baseUrl);
      const text = await res.text();
      const refs = extractCssUrls(text, finalUrl || baseUrl);
      for (const ref of refs) {
        if (!this.running) break;
        this.enqueue(ref.url, ref.type, item.depth + 1, finalUrl || baseUrl, ref.context, ref.url, null);
      }
      this.pump();
    } else {
      res.body?.cancel?.().catch(() => {});
    }

    const baseEntry = {
      baseUrl,
      finalUrl,
      finalFragment,
      status,
      statusLabel,
      category,
      type,
      isHtml,
      isReadable: true,
      ids,
      redirect,
      time: elapsed,
      viaProxy,
    };

    // Pre-populate finalUrl in baseFetchCache so same-page #anchors resolved after redirect skip re-fetching.
    if (
      !proxyLoop &&
      finalUrl &&
      finalUrl !== baseUrl &&
      status > 0 &&
      status < 400 &&
      !this.baseFetchCache.has(finalUrl)
    ) {
      this.baseFetchCache.set(
        finalUrl,
        Promise.resolve({
          ...baseEntry,
          baseUrl: finalUrl,
          finalUrl: null,
          finalFragment: null,
          statusLabel: status ? `${status} ${SHORT_STATUS_TEXT[status] || "OK"}` : "200 OK",
          category: "ok",
          redirect: null,
        })
      );
    }

    return baseEntry;
  }

  parseBridgeResult(baseUrl, item, data, start) {
    const elapsed = Math.max(1, Math.round(performance.now() - start));
    const status = Number.isFinite(Number(data?.status)) ? Number(data.status) : 0;
    const headers = data?.headers && typeof data.headers === "object" ? data.headers : {};
    const contentType = headers["content-type"] || "";
    const lowerCt = contentType.toLowerCase();
    const isHtml = lowerCt.includes("text/html") || lowerCt.includes("application/xhtml+xml");
    const isCss = lowerCt.includes("text/css");
    const type = inferTypeFromContentType(contentType, item.type);

    const rawFinalUrl =
      data?.redirectUrl && data.redirectUrl !== baseUrl
        ? data.redirectUrl
        : data?.finalUrl && data.finalUrl !== baseUrl
          ? data.finalUrl
          : null;
    const finalUrl = rawFinalUrl ? normalizeUrl(rawFinalUrl) || rawFinalUrl : null;
    let finalFragment = null;
    if (rawFinalUrl) {
      try {
        finalFragment = parseFragment(new URL(rawFinalUrl).hash);
      } catch {
        finalFragment = null;
      }
    }

    const isRedirected = Boolean(data?.redirected) || Boolean(finalUrl);
    let redirect = null;
    if (isRedirected || (status >= 300 && status < 400)) {
      const rawHops = [
        { url: baseUrl, status: status >= 300 && status < 400 ? status : null, durationMs: elapsed },
        ...(rawFinalUrl ? [{ url: rawFinalUrl, status: data?.finalStatus ?? null, durationMs: 0 }] : []),
      ];
      redirect = buildRedirectInfo({
        initialUrl: baseUrl,
        finalUrl: rawFinalUrl || finalUrl || baseUrl,
        rawHops,
        finalStatus: data?.finalStatus ?? (status >= 300 && status < 400 ? null : status),
        totalLatencyMs: elapsed,
        isLoop: false,
      });
    }

    let category = "ok";
    let statusLabel = status ? `${status} ${SHORT_STATUS_TEXT[status] || data?.statusText || "OK"}` : "200 OK";
    if (status >= 400 || status === 0) {
      category = "error";
      statusLabel = status ? `${status} ${SHORT_STATUS_TEXT[status] || data?.statusText || "Error"}` : "ERR Network";
    } else if (status >= 300 || isRedirected) {
      category = "redirect";
      if (status >= 300 && status < 400) {
        statusLabel = `${status} ${SHORT_STATUS_TEXT[status] || data?.statusText || "Redirect"}`;
      } else if (redirect?.primaryStatus) {
        statusLabel = `${redirect.primaryStatus} → ${data?.finalStatus || status || "OK"}`;
      } else {
        statusLabel = `3xx → ${data?.finalStatus || status || "OK"}`;
      }
    }

    const effectiveStatus = data?.finalStatus ?? status;
    const bodyText = typeof data?.bodyText === "string" ? data.bodyText : null;
    const canCrawl =
      effectiveStatus > 0 &&
      effectiveStatus < 400 &&
      item.isInternal &&
      item.depth < this.config.maxDepth &&
      !this.crawledBaseUrls.has(baseUrl);
    const needIds =
      effectiveStatus > 0 &&
      effectiveStatus < 400 &&
      isHtml &&
      (this.urlsNeedingIds.has(baseUrl) || Boolean(item.fragment));

    let ids = null;
    if (bodyText && isHtml && (canCrawl || needIds)) {
      const extracted = extractHtmlReferences(bodyText, finalUrl || baseUrl);
      ids = extracted.ids;
      if (canCrawl) {
        this.crawledBaseUrls.add(baseUrl);
        for (const ref of extracted.refs) {
          if (ref.fragment) this.urlsNeedingIds.add(ref.baseUrl);
        }
        for (const ref of extracted.refs) {
          if (!this.running) break;
          const refOrigin = new URL(ref.baseUrl).origin;
          const nextType =
            ref.type === "Link" && refOrigin === this.seedOrigin ? "Page" : ref.type;
          this.enqueue(
            ref.url,
            nextType,
            item.depth + 1,
            finalUrl || baseUrl,
            ref.context,
            ref.baseUrl,
            ref.fragment
          );
        }
        this.pump();
      }
    } else if (bodyText && isCss && canCrawl) {
      this.crawledBaseUrls.add(baseUrl);
      const refs = extractCssUrls(bodyText, finalUrl || baseUrl);
      for (const ref of refs) {
        if (!this.running) break;
        this.enqueue(ref.url, ref.type, item.depth + 1, finalUrl || baseUrl, ref.context, ref.url, null);
      }
      this.pump();
    }

    const baseEntry = {
      baseUrl,
      finalUrl,
      finalFragment,
      status,
      statusLabel,
      category,
      type,
      isHtml,
      isReadable: true,
      ids,
      redirect,
      time: elapsed,
      viaProxy: false,
      viaBridge: true,
    };

    if (
      finalUrl &&
      finalUrl !== baseUrl &&
      effectiveStatus > 0 &&
      effectiveStatus < 400 &&
      !this.baseFetchCache.has(finalUrl)
    ) {
      this.baseFetchCache.set(
        finalUrl,
        Promise.resolve({
          ...baseEntry,
          baseUrl: finalUrl,
          finalUrl: null,
          finalFragment: null,
          status: effectiveStatus,
          statusLabel: `${effectiveStatus} ${SHORT_STATUS_TEXT[effectiveStatus] || "OK"}`,
          category: "ok",
          redirect: null,
        })
      );
    }

    return baseEntry;
  }

  async fetchBasePage(baseUrl, item) {
    const start = performance.now();
    const timeoutMs = clampInt(this.config.timeoutMs, 1000, 30_000, DEFAULT_SETTINGS.timeoutMs);

    if (bridge.isActive()) {
      const res = await bridge.fetchUrl(baseUrl, {
        timeoutMs,
        signal: this.controller.signal,
      });
      if (this.controller.signal.aborted || res.errorCode === "ABORTED") return null;

      if (res.ok && res.data) {
        return this.parseBridgeResult(baseUrl, item, res.data, start);
      }

      if (res.errorCode === "PERMISSION_REQUIRED") {
        const elapsed = Math.max(1, Math.round(performance.now() - start));
        return {
          baseUrl,
          finalUrl: null,
          finalFragment: null,
          status: 0,
          statusLabel: "Auth Needed",
          category: "cors",
          type: item.type,
          isHtml: false,
          isReadable: false,
          ids: null,
          redirect: null,
          time: elapsed,
          viaProxy: false,
          viaBridge: true,
          permissionOrigin: res.targetOrigin || new URL(baseUrl).origin,
        };
      }

      if (res.errorCode === "BRIDGE_DISCONNECTED") {
        await bridge.probe();
      } else {
        const elapsed = Math.max(1, Math.round(performance.now() - start));
        return {
          baseUrl,
          finalUrl: null,
          finalFragment: null,
          status: 0,
          statusLabel: "ERR Network",
          category: "error",
          type: item.type,
          isHtml: false,
          isReadable: false,
          ids: null,
          redirect: null,
          time: elapsed,
          viaProxy: false,
          viaBridge: true,
        };
      }
    }

    const isSameAppOrigin = new URL(baseUrl).origin === location.origin;
    const useConfiguredProxy = Boolean(this.config.proxy) && !isSameAppOrigin;
    const useDirectSameOriginProxy =
      !useConfiguredProxy && this.useSameOriginProxy && this.sameOriginProxyChecked && !isSameAppOrigin;
    const fetchTarget = useConfiguredProxy
      ? buildFetchUrl(baseUrl, this.config.proxy)
      : useDirectSameOriginProxy
        ? new URL(`./__proxy?url=${encodeURIComponent(baseUrl)}`, document.baseURI).href
        : baseUrl;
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
      if (useDirectSameOriginProxy && !res.headers.has("x-proxy-status")) {
        throw new Error("Same-origin proxy did not return target status");
      }
      return await this.parseResponseResult(
        baseUrl,
        item,
        res,
        start,
        useConfiguredProxy || useDirectSameOriginProxy
      );
    } catch {
      if (this.controller.signal.aborted) return null;

      if (this.useSameOriginProxy && !useDirectSameOriginProxy && !isSameAppOrigin) {
        const proxyTimed = createTimedSignal(this.controller.signal, timeoutMs);
        try {
          const proxyUrl = new URL(`./__proxy?url=${encodeURIComponent(baseUrl)}`, document.baseURI);
          const proxyRes = await fetch(proxyUrl, {
            method: "GET",
            credentials: "same-origin",
            cache: "no-store",
            signal: proxyTimed.signal,
          });
          if (proxyRes.headers.has("x-proxy-status")) {
            this.sameOriginProxyChecked = true;
            return await this.parseResponseResult(baseUrl, item, proxyRes, start, true);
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
          const probeRes = await fetch(baseUrl, {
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
              baseUrl,
              finalUrl: null,
              finalFragment: null,
              status: 0,
              statusLabel: "CORS",
              category: "cors",
              type: item.type,
              isHtml: false,
              isReadable: false,
              ids: null,
              redirect: null,
              time: elapsed,
              viaProxy: false,
            };
          }
        } catch {
          if (this.controller.signal.aborted) return null;

          // Check whether a redirect loop or broken redirect chain caused the follow failure.
          const manualTimed = createTimedSignal(this.controller.signal, Math.min(4000, timeoutMs));
          try {
            const manualRes = await fetch(baseUrl, {
              method: "GET",
              mode: "no-cors",
              redirect: "manual",
              credentials: "omit",
              cache: "no-store",
              signal: manualTimed.signal,
            });
            const elapsed = Math.max(1, Math.round(performance.now() - start));
            if (manualRes.type === "opaqueredirect") {
              return {
                baseUrl,
                finalUrl: null,
                finalFragment: null,
                status: 0,
                statusLabel: "ERR Loop",
                category: "error",
                type: item.type,
                isHtml: false,
                isReadable: false,
                ids: null,
                redirect: buildRedirectInfo({
                  initialUrl: baseUrl,
                  finalUrl: baseUrl,
                  totalLatencyMs: elapsed,
                  isLoop: true,
                  chainIncomplete: true,
                }),
                time: elapsed,
                viaProxy: false,
              };
            }
          } catch {
            if (this.controller.signal.aborted) return null;
          } finally {
            manualTimed.cleanup();
          }
        } finally {
          probeTimed.cleanup();
        }
      }

      const elapsed = Math.max(1, Math.round(performance.now() - start));
      return {
        baseUrl,
        finalUrl: null,
        finalFragment: null,
        status: 0,
        statusLabel: "ERR Network",
        category: "error",
        type: item.type,
        isHtml: false,
        isReadable: false,
        ids: null,
        redirect: null,
        time: elapsed,
        viaProxy: false,
      };
    } finally {
      timed.cleanup();
    }
  }

  getOrFetchBasePage(baseUrl, item) {
    let promise = this.baseFetchCache.get(baseUrl);
    if (!promise) {
      promise = this.fetchBasePage(baseUrl, item);
      this.baseFetchCache.set(baseUrl, promise);
    }
    return promise;
  }

  ensureIdsForBasePage(baseEntry) {
    if (
      baseEntry.ids !== null ||
      !baseEntry.isHtml ||
      !baseEntry.isReadable ||
      baseEntry.status === 0 ||
      baseEntry.status >= 400
    ) {
      return Promise.resolve(baseEntry.ids);
    }

    const cacheKey = baseEntry.finalUrl || baseEntry.baseUrl;
    let promise = this.idUpgradeCache.get(cacheKey);
    if (promise) return promise;

    promise = (async () => {
      const timeoutMs = clampInt(this.config.timeoutMs, 1000, 30_000, DEFAULT_SETTINGS.timeoutMs);

      if (baseEntry.viaBridge && bridge.isActive()) {
        try {
          const res = await bridge.fetchUrl(cacheKey, {
            timeoutMs,
            signal: this.controller.signal,
          });
          if (res.ok && typeof res.data?.bodyText === "string") {
            const doc = new DOMParser().parseFromString(res.data.bodyText, "text/html");
            const ids = extractDocumentIds(doc);
            baseEntry.ids = ids;
            return ids;
          }
          return null;
        } catch {
          return null;
        }
      }

      const isSameAppOrigin = new URL(cacheKey).origin === location.origin;
      const useConfiguredProxy = Boolean(this.config.proxy) && !isSameAppOrigin;
      const useDirectSameOriginProxy =
        !useConfiguredProxy &&
        this.useSameOriginProxy &&
        this.sameOriginProxyChecked &&
        !isSameAppOrigin;
      const fetchTarget = useConfiguredProxy
        ? buildFetchUrl(cacheKey, this.config.proxy)
        : useDirectSameOriginProxy
          ? new URL(`./__proxy?url=${encodeURIComponent(cacheKey)}`, document.baseURI).href
          : cacheKey;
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
        const text = await res.text();
        const doc = new DOMParser().parseFromString(text, "text/html");
        const ids = extractDocumentIds(doc);
        baseEntry.ids = ids;
        return ids;
      } catch {
        return null;
      } finally {
        timed.cleanup();
      }
    })();

    this.idUpgradeCache.set(cacheKey, promise);
    return promise;
  }

  async checkUrl(item) {
    const baseEntry = await this.getOrFetchBasePage(item.baseUrl, item);
    if (!baseEntry) return null;

    let category = baseEntry.category;
    let statusLabel = baseEntry.statusLabel;
    let fragmentResult = null;

    if (item.fragment) {
      const frag = baseEntry.finalFragment || item.fragment;
      if (!baseEntry.isReadable) {
        fragmentResult = {
          ...frag,
          status: "unverified",
          note: "Cross-origin response is opaque (CORS) — fragment cannot be verified.",
        };
      } else if (baseEntry.status >= 200 && baseEntry.status < 300 && baseEntry.isHtml) {
        const ids = await this.ensureIdsForBasePage(baseEntry);
        if (hasMatchingFragment(ids, frag)) {
          fragmentResult = { ...frag, status: "valid" };
        } else if (ids) {
          fragmentResult = { ...frag, status: "missing" };
          category = "anchor";
          statusLabel = "Broken Fragment";
        } else {
          fragmentResult = {
            ...frag,
            status: "unverified",
            note: "Could not read HTML document to verify fragment.",
          };
        }
      } else if (baseEntry.status >= 200 && baseEntry.status < 300 && !baseEntry.isHtml) {
        fragmentResult = { ...frag, status: "non-html" };
      } else {
        fragmentResult = { ...frag, status: "page-error" };
      }
    }

    return {
      id: this.nextId++,
      url: item.url,
      baseUrl: item.baseUrl,
      finalUrl: baseEntry.finalUrl,
      status: baseEntry.status,
      statusLabel,
      category,
      type: baseEntry.type,
      scope: item.isInternal ? "Internal" : "External",
      context: item.context || "",
      sources: item.sources,
      time: baseEntry.time,
      redirect: baseEntry.redirect,
      fragment: fragmentResult,
      permissionOrigin: baseEntry.permissionOrigin || null,
    };
  }

  counts() {
    const c = { all: this.emitted.length, ok: 0, redirect: 0, anchor: 0, error: 0, cors: 0, uncaptured: 0 };
    for (const r of this.emitted) {
      if (r.category === "ok") c.ok += 1;
      else if (r.category === "error") c.error += 1;
      else if (r.category === "cors") c.cors += 1;
      else if (r.category === "uncaptured") c.uncaptured += 1;
      if (r.category === "redirect" || r.redirect) c.redirect += 1;
      if (r.fragment?.status === "missing") c.anchor += 1;
    }
    return c;
  }

  matchesRecord(record) {
    if (this.filter === "redirect") {
      if (record.category !== "redirect" && !record.redirect) return false;
    } else if (this.filter === "anchor") {
      if (record.fragment?.status !== "missing") return false;
    } else if (this.filter !== "all" && record.category !== this.filter) {
      return false;
    }

    if (!this.searchQuery) return true;
    const q = this.searchQuery.toLowerCase();
    return (
      record.url.toLowerCase().includes(q) ||
      Boolean(record.finalUrl && record.finalUrl.toLowerCase().includes(q)) ||
      record.statusLabel.toLowerCase().includes(q) ||
      record.type.toLowerCase().includes(q) ||
      record.scope.toLowerCase().includes(q) ||
      record.context.toLowerCase().includes(q) ||
      Boolean(record.fragment && record.fragment.decoded.toLowerCase().includes(q)) ||
      Boolean(record.redirect?.kind && record.redirect.kind.toLowerCase().includes(q)) ||
      Boolean(record.redirect?.mixedContentDowngrade && ("downgrade".includes(q) || "mixed".includes(q))) ||
      Boolean(record.redirect?.isLoop && "loop".includes(q)) ||
      Boolean(
        record.redirect?.hops?.some(
          (h) => h.url.toLowerCase().includes(q) || (h.status && String(h.status).includes(q))
        )
      ) ||
      record.sources.some((s) => s.toLowerCase().includes(q))
    );
  }

  visibleResults() {
    const list = this.emitted.filter((r) => this.matchesRecord(r));

    if (this.sortBy) {
      const dir = this.sortDir === "asc" ? 1 : -1;
      const statusRank = (r) => {
        if (r.category === "uncaptured") return 800;
        if (r.redirect?.isLoop) return 650;
        if (r.category === "cors") return 700;
        if (r.category === "error") return r.status >= 400 ? r.status : 600;
        if (r.category === "anchor") return 390;
        if (r.category === "redirect") {
          return r.redirect?.primaryStatus
            ? r.redirect.primaryStatus
            : r.status >= 300 && r.status < 400
              ? r.status
              : 300 + (r.status || 0) / 1000;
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
  if (record.category === "uncaptured") {
    return "Not captured in HAR — Click Live-check to verify this URL now.";
  }
  if (record.permissionOrigin) {
    return `Permission Required — Authorize ${record.permissionOrigin} in the Companion Extension popup.`;
  }
  if (record.redirect?.isLoop) {
    return "Redirect Loop — The server redirected back to a previously visited URL or exceeded the redirect limit.";
  }
  if (record.category === "anchor" && record.fragment?.status === "missing") {
    return `Broken Fragment (#${record.fragment.decoded}) — Base page returned HTTP ${record.status}, but no element with id="${record.fragment.decoded}" or <a name="${record.fragment.decoded}"> was found.`;
  }
  if (record.category === "cors") {
    if (record.fragment?.status === "unverified") {
      return `CORS Restricted — Host responded, but blocks cross-origin reading, so #${record.fragment.decoded} could not be verified.`;
    }
    return "CORS Restricted — Host responded, but blocks cross-origin reading.";
  }
  if (record.category === "error" && !record.status) {
    return "Network Error — Connection failed, timed out, or DNS/TLS error.";
  }
  if (record.category === "redirect" && record.redirect) {
    const r = record.redirect;
    const notes = [];
    if (r.kind === "permanent") notes.push(`Permanent redirect (${r.primaryStatus})`);
    else if (r.kind === "temporary") notes.push(`Temporary redirect (${r.primaryStatus})`);
    else if (r.kind === "mixed") notes.push("Mixed permanent/temporary redirect chain");
    else if (r.chainIncomplete) notes.push("Redirected (browser fetch hid intermediate 3xx hops)");
    else if (STATUS_DESCRIPTIONS[record.status]) notes.push(STATUS_DESCRIPTIONS[record.status]);
    else notes.push(`Redirected to HTTP ${record.status}`);

    if (r.mixedContentDowngrade) notes.push("Mixed-content downgrade detected (https:// → http://).");
    if (r.hopCount > 1) notes.push(`${r.hopCount} hops in ${r.totalLatencyMs}ms.`);
    return notes.join(" · ");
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

      <section class="har-intake" aria-label="HAR file audit">
        <label for="har-file-input" id="har-dropzone" class="har-dropzone">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
            <polyline points="17 8 12 3 7 8"/>
            <line x1="12" y1="3" x2="12" y2="15"/>
          </svg>
          <strong>Audit from HAR file</strong>
          <small>Drop a .har file or click to browse · DevTools → Network → Export HAR</small>
          <input type="file" id="har-file-input" accept=".har,application/json">
        </label>
        <p id="har-error" data-error-msg role="alert"></p>
      </section>
    </article>
  </search>
  ${renderRecentAuditsSection()}`;
}

function renderHeaderStatus(session) {
  const counts = session.counts();
  const discovered = session.discovered.size;
  if (session.mode === "har") {
    const fileLabel = session.harFileName ? `HAR: ${session.harFileName}` : "HAR session";
    if (session.isActive) {
      return `${fileLabel} · Checking ${counts.all} / ${discovered}`;
    }
    return `${fileLabel} · ${counts.all} link${counts.all === 1 ? "" : "s"} (${counts.uncaptured} uncaptured)`;
  }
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
  if (counts.anchor > 0) {
    return `<span id="results-status-badge" data-badge="anchor" role="status">${counts.anchor} Broken Anchor${counts.anchor === 1 ? "" : "s"}</span>`;
  }
  if (counts.redirect > 0) {
    return `<span id="results-status-badge" data-badge="redirect" role="status">${counts.redirect} Redirect${counts.redirect === 1 ? "" : "s"}</span>`;
  }
  return `<span id="results-status-badge" data-badge="ok" role="status">All Healthy</span>`;
}

function renderResultsActions(session) {
  const encodedUrl = escapeHtml(session.seedUrl);
  const counts = session.counts();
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

  const liveCheckUncapturedItem =
    session.mode === "har" && !session.isActive && counts.uncaptured > 0
      ? `<li>
          <button type="button" id="live-check-uncaptured-btn" data-variant="secondary" data-check-uncaptured>
            ${ICONS.radar}<span>Live-check uncaptured (${counts.uncaptured})</span>
          </button>
        </li>`
      : "";

  const clearHarItem =
    session.mode === "har"
      ? `<li>
          <button type="button" id="clear-har-btn" data-variant="danger" data-clear-har>
            <span>Clear HAR Session</span>
          </button>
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

  const rescanItem =
    session.mode === "har"
      ? ""
      : `<li>
          <button
            type="button"
            id="rescan-btn"
            data-variant="primary"
            data-rescan-url="${encodedUrl}"
          >${ICONS.refresh}<span>Re-scan</span></button>
        </li>`;

  return `<menu id="results-actions">
    ${stopItem}
    ${liveCheckUncapturedItem}
    ${graphItem}
    <li>
      <button type="button" id="copy-report-btn" data-variant="secondary" data-copy-report>
        ${ICONS.copy}<span>Copy Report</span>
      </button>
    </li>
    ${rescanItem}
    ${clearHarItem}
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
    <article data-metric="anchor">
      <p>Broken anchors</p>
      <output>${counts.anchor}</output>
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
    { key: "anchor", label: "Broken Anchors", count: counts.anchor, show: true },
    { key: "ok", label: "Healthy", count: counts.ok, show: true },
    { key: "uncaptured", label: "Uncaptured", count: counts.uncaptured, show: counts.uncaptured > 0 },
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

function formatHopBadgeLabel(redirect) {
  if (!redirect) return "";
  if (redirect.isLoop) return "Loop";
  if (redirect.chainIncomplete) return "→ 1+ hop";
  if (redirect.hopCount > 1) return `${redirect.hopCount} hops`;
  if (redirect.primaryStatus) return `→ ${redirect.primaryStatus}`;
  return "→ 3xx";
}

function formatRedirectKindLabel(redirect) {
  if (redirect.isLoop) return "Redirect loop";
  if (redirect.kind === "permanent") return "Permanent";
  if (redirect.kind === "temporary") return "Temporary";
  if (redirect.kind === "mixed") return "Mixed (perm/temp)";
  if (redirect.chainIncomplete) return "Opaque redirect";
  return "Redirect";
}

function renderHopStatusChip(hop) {
  if (hop.loop) return `<span data-hop-status="loop">Loop</span>`;
  if (hop.truncated) return `<span data-hop-status="opaque">…</span>`;
  if (hop.classification === "permanent") {
    return `<span data-hop-status="permanent">${hop.status} Perm</span>`;
  }
  if (hop.classification === "temporary") {
    return `<span data-hop-status="temporary">${hop.status} Temp</span>`;
  }
  if (hop.classification === "other") {
    return `<span data-hop-status="redirect">${hop.status} 3xx</span>`;
  }
  if (hop.classification === "opaque") {
    return `<span data-hop-status="opaque">Hidden</span>`;
  }
  if (hop.status >= 400) {
    return `<span data-hop-status="error">${hop.status}</span>`;
  }
  if (hop.status >= 200 && hop.status < 300) {
    return `<span data-hop-status="ok">${hop.status} OK</span>`;
  }
  return `<span data-hop-status="opaque">${hop.status ?? "—"}</span>`;
}

function renderRedirectDisclosure(record) {
  const r = record.redirect;
  if (!r) return "";

  const isOpen = Boolean(activeSession?.expandedIds?.has(record.id));
  const hopUnit = r.chainIncomplete ? "1+ hop" : `${r.hopCount} hop${r.hopCount === 1 ? "" : "s"}`;
  const summaryParts = [formatRedirectKindLabel(r), hopUnit];
  if (r.totalLatencyMs > 0) summaryParts.push(`${r.totalLatencyMs}ms`);
  const downgradeTag = r.mixedContentDowngrade
    ? ` <span data-downgrade-badge>HTTPS → HTTP</span>`
    : "";

  const hopItems = r.hops
    .map((hop) => {
      const urlHtml = hop.truncated
        ? `<code>Intermediate hops omitted</code>`
        : `<a href="${escapeHtml(hop.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(hop.url)}</a>`;
      const downgradeHtml = hop.downgrade
        ? `<span data-downgrade-badge>HTTPS → HTTP</span>`
        : "";
      const timeHtml =
        !hop.truncated && hop.durationMs > 0 ? `<time>${hop.durationMs}ms</time>` : "";
      return `<li data-hop-kind="${escapeHtml(hop.classification)}">
        ${renderHopStatusChip(hop)}
        <span data-hop-url>${urlHtml}${downgradeHtml}</span>
        ${timeHtml}
      </li>`;
    })
    .join("");

  const notes = [];
  if (r.isLoop && !r.limitationNote) {
    notes.push("Redirect loop detected — this URL redirects back onto itself or exceeds the hop limit.");
  }
  if (r.mixedContentDowngrade) {
    notes.push("Security warning: redirect chain downgrades from HTTPS to insecure HTTP.");
  }
  if (r.limitationNote) {
    notes.push(r.limitationNote);
  }
  const noteHtml = notes.length
    ? `<p data-redirect-note>${notes.map((n) => escapeHtml(n)).join(" ")}</p>`
    : "";

  return `<details id="redirect-details-${record.id}" class="redirect-chain" data-record-id="${record.id}"${isOpen ? " open" : ""}>
    <summary><span>${escapeHtml(summaryParts.join(" · "))}</span>${downgradeTag}</summary>
    <div data-hop-panel>
      <ol>${hopItems}</ol>
      ${noteHtml}
    </div>
  </details>`;
}

function renderRowSubline(record, seedOrigin) {
  const parts = [];

  if (record.fragment?.status === "missing") {
    parts.push(`<strong data-fragment-error>Broken Fragment (<code>#${escapeHtml(record.fragment.decoded)}</code>)</strong>`);
  } else if (record.fragment?.status === "valid") {
    parts.push(`<span data-fragment-ok>Anchor <code>#${escapeHtml(record.fragment.decoded)}</code> verified</span>`);
  } else if (record.fragment?.status === "unverified") {
    parts.push(`<span data-fragment-cors>Fragment <code>#${escapeHtml(record.fragment.decoded)}</code> unreadable (CORS)</span>`);
  }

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

  if (record.permissionOrigin) {
    parts.push(`Authorize <code>${escapeHtml(record.permissionOrigin)}</code> in Companion Extension`);
  } else if (record.category === "cors" && record.sources.length === 0) {
    parts.push(`<button type="button" data-open-settings>Set CORS proxy</button>`);
  }

  if (record.category === "uncaptured") {
    parts.push(`<button type="button" data-check-url="${escapeHtml(record.url)}">Live-check</button>`);
  }

  return parts.join(" · ");
}

function renderRow(record, seedOrigin, withTransitionName = true) {
  const tipId = `status-tip-${record.id}`;
  const tipText = describeStatus(record);
  const vtStyle = withTransitionName ? ` style="--vt: url-row-${record.id}"` : "";
  const latencyText = `${record.time}ms`;
  const hasRedirectAttr = record.redirect ? " data-has-redirect" : "";
  const hopBadgeHtml = record.redirect
    ? `<span data-hop-badge="${escapeHtml(record.redirect.kind)}">${escapeHtml(formatHopBadgeLabel(record.redirect))}</span>`
    : "";
  const downgradeBadgeHtml = record.redirect?.mixedContentDowngrade
    ? `<span data-downgrade-badge>HTTPS → HTTP</span>`
    : "";

  return `<tr id="url-row-${record.id}"${vtStyle} data-status="${record.category}"${hasRedirectAttr}>
    <td>
      <div data-status-stack>
        <button
          type="button"
          data-badge="${record.category}"
          interestfor="${tipId}"
          popovertarget="${tipId}"
          popovertargetaction="show"
          aria-expanded="false"
        >${escapeHtml(record.statusLabel)}</button>
        ${hopBadgeHtml}
        ${downgradeBadgeHtml}
      </div>
      <p id="${tipId}" popover="hint" role="tooltip">${escapeHtml(tipText)}</p>
    </td>
    <th scope="row">
      <a href="${escapeHtml(record.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(record.url)}</a>
      <small>${renderRowSubline(record, seedOrigin)}</small>
      ${renderRedirectDisclosure(record)}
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
    const previousUrl = activeSession?.mode === "har" ? "" : activeSession?.seedUrl || "";
    if (activeSession) {
      const wasActive = activeSession.isActive;
      if (activeSession.mode === "har") {
        activeSession.clearHarData();
      } else {
        activeSession.stop();
        if (wasActive && activeSession.emitted.length > 0) {
          upsertRecentAudit(summarizeAuditForHistory(activeSession));
        }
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
    const seedLink = normalizeLinkUrl(rawUrl);
    const seedUrl = seedLink?.url || null;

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

    if (!hasMore && session.mode !== "har") {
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
      if (activeSession.mode !== "har") {
        upsertRecentAudit(summarizeAuditForHistory(activeSession));
      }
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

    // Clear HAR session
    if (e.target.closest?.("button[data-clear-har]")) {
      clearHarSession();
      return;
    }

    // Live-check all uncaptured HAR URLs
    if (e.target.closest?.("button[data-check-uncaptured]")) {
      runLiveCheckForUncaptured();
      return;
    }

    // Live-check single uncaptured HAR URL
    const checkOneBtn = e.target.closest?.("button[data-check-url]");
    if (checkOneBtn) {
      runLiveCheckForUncaptured(checkOneBtn.dataset.checkUrl);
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
      return;
    }

    // Clicking non-interactive area of a redirected row toggles its hop disclosure
    const redirectRow = e.target.closest?.("tr[data-has-redirect]");
    if (redirectRow && !e.target.closest?.("a, button, summary, details.redirect-chain")) {
      const details = redirectRow.querySelector("details.redirect-chain");
      if (details) details.open = !details.open;
    }
  });

  // Track open <details> disclosures across HTMX morphs (toggle does not bubble)
  document.addEventListener(
    "toggle",
    (e) => {
      const details = e.target;
      if (!(details instanceof HTMLDetailsElement) || !details.matches("details.redirect-chain")) return;
      if (!activeSession) return;
      const id = Number.parseInt(details.dataset.recordId || "", 10);
      if (!Number.isFinite(id)) return;
      if (details.open) activeSession.expandedIds.add(id);
      else activeSession.expandedIds.delete(id);
    },
    true
  );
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
  const anchors = activeSession.emitted.filter((r) => r.fragment?.status === "missing");
  const redirects = activeSession.emitted.filter((r) => r.category === "redirect" || r.redirect);

  const lines = [
    `Link Checker Audit: ${activeSession.seedUrl}`,
    `Total: ${counts.all} | Healthy: ${counts.ok} | Redirects: ${counts.redirect} | Broken Anchors: ${counts.anchor} | Broken: ${counts.error} | Duration: ${formatDuration(activeSession.elapsedMs)}`,
  ];

  if (broken.length) {
    lines.push("", "Broken links:");
    for (const r of broken) {
      const src = r.sources[0] ? ` (from ${formatSingleSource(r.sources[0], activeSession.seedOrigin)})` : "";
      lines.push(`- [${r.statusLabel}] ${r.url}${src}`);
    }
  }

  if (anchors.length) {
    lines.push("", "Broken anchors:");
    for (const r of anchors) {
      const src = r.sources[0] ? ` (from ${formatSingleSource(r.sources[0], activeSession.seedOrigin)})` : "";
      lines.push(`- [Broken Fragment #${r.fragment.decoded}] ${r.url}${src}`);
    }
  }

  if (redirects.length) {
    lines.push("", "Redirects:");
    for (const r of redirects) {
      const target = r.finalUrl ? ` -> ${r.finalUrl}` : "";
      const hopInfo = r.redirect ? ` (${formatHopBadgeLabel(r.redirect)}${r.redirect.mixedContentDowngrade ? ", HTTPS->HTTP" : ""})` : "";
      lines.push(`- [${r.statusLabel}]${hopInfo} ${r.url}${target}`);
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
    const header = [
      "url",
      "final_url",
      "status",
      "category",
      "hop_count",
      "redirect_kind",
      "mixed_content_downgrade",
      "redirect_loop",
      "fragment",
      "fragment_status",
      "scope",
      "type",
      "sources",
      "time_ms",
    ];
    const lines = [
      header.join(","),
      ...rows.map((r) =>
        [
          r.url,
          r.finalUrl || "",
          r.statusLabel,
          r.category,
          r.redirect?.hopCount ?? 0,
          r.redirect?.kind || "",
          r.redirect?.mixedContentDowngrade ? "true" : "false",
          r.redirect?.isLoop ? "true" : "false",
          r.fragment?.decoded || "",
          r.fragment?.status || "",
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
        redirect: r.redirect,
        fragment: r.fragment,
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
  const summary = {
    total: session.results.length,
    healthy: 0,
    redirects: 0,
    brokenAnchors: 0,
    broken: 0,
    cors: 0,
    uncaptured: 0,
  };
  const brokenLinks = [];
  const brokenAnchors = [];
  const redirects = [];
  const corsLinks = [];

  for (const r of session.results) {
    if (r.category === "ok") {
      summary.healthy += 1;
    } else if (r.category === "error") {
      summary.broken += 1;
      brokenLinks.push({
        url: r.url,
        status: r.status,
        statusLabel: r.statusLabel,
        sources: r.sources,
        ...(r.redirect ? { redirect: r.redirect } : {}),
      });
    } else if (r.category === "cors") {
      summary.cors += 1;
      corsLinks.push({ url: r.url, sources: r.sources, ...(r.fragment ? { fragment: r.fragment } : {}) });
    } else if (r.category === "uncaptured") {
      summary.uncaptured += 1;
    }

    if (r.fragment?.status === "missing") {
      summary.brokenAnchors += 1;
      brokenAnchors.push({
        url: r.url,
        fragment: r.fragment.decoded,
        status: r.status,
        sources: r.sources,
      });
    }

    if (r.category === "redirect" || r.redirect) {
      summary.redirects += 1;
      redirects.push({
        url: r.url,
        finalUrl: r.finalUrl,
        status: r.status,
        statusLabel: r.statusLabel,
        ...(r.redirect ? { hopCount: r.redirect.hopCount, kind: r.redirect.kind, mixedContentDowngrade: r.redirect.mixedContentDowngrade, isLoop: r.redirect.isLoop, hops: r.redirect.hops } : {}),
      });
    }
  }

  return {
    seedUrl: session.seedUrl,
    durationMs: session.elapsedMs,
    summary,
    brokenLinks,
    ...(brokenAnchors.length ? { brokenAnchors } : {}),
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
  const rank = { error: 4, anchor: 3, redirect: 2, cors: 1, ok: 0, more: -1, template: -1 };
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

  const seenBaseUrls = new Set();
  for (const r of pool) {
    const baseKey = r.baseUrl || normalizeUrl(r.url) || r.url;
    if (r.url === session.seedUrl || baseKey === session.seedBaseUrl) {
      root.category = worstCategory(root.category, r.category);
      if (r.category !== "ok") root.statusLabel = r.statusLabel;
      continue;
    }

    let parsed;
    try {
      parsed = new URL(baseKey);
    } catch {
      continue;
    }

    if (r.scope === "External") {
      const entry = externalHosts.get(parsed.host) || { count: 0, category: "ok", url: baseKey };
      if (!seenBaseUrls.has(baseKey)) {
        seenBaseUrls.add(baseKey);
        entry.count += 1;
      }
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
        curr.url = baseKey;
        const prevCat = curr.category;
        curr.category = worstCategory(curr.category, r.category);
        if (r.category !== "ok" && r.statusLabel && curr.category === r.category && (prevCat !== r.category || !curr.statusLabel)) {
          curr.statusLabel = r.statusLabel;
        }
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
        category:
          cat === "error" || cat === "anchor" || cat === "redirect" ? cat : "template",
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
      "  classDef anchor fill:#431407,stroke:#fb923c,stroke-width:1px,color:#ffedd5",
      "  classDef error fill:#3f151d,stroke:#f87171,stroke-width:1px,color:#fef2f2",
      "  classDef cors fill:#1e293b,stroke:#94a3b8,stroke-width:1px,color:#f1f5f9",
      "  classDef template fill:#1e1b4b,stroke:#818cf8,stroke-width:1px,stroke-dasharray:4 2,color:#e0e7ff",
      "  classDef more fill:transparent,stroke:#94a3b8,stroke-width:1px,stroke-dasharray:4 4,color:#94a3b8"
    );
  } else {
    lines.push(
      "  classDef ok fill:#d1fae5,stroke:#047857,stroke-width:1px,color:#065f46",
      "  classDef redirect fill:#fef3c7,stroke:#b45309,stroke-width:1px,color:#78350f",
      "  classDef anchor fill:#ffedd5,stroke:#c2410c,stroke-width:1px,color:#9a3412",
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
    anchor: { stroke: "#d9480f", bg: "#fff4e6" },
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

// --- HAR File Dropzone & Session Management ---------------------------------

function renderCurrentSessionIntoWorkspace(session) {
  const workspace = document.getElementById("workspace");
  if (!workspace) return;
  workspace.dataset.view = "results";
  workspace.innerHTML = renderResultsView(session);
  const tbody = document.getElementById("results-body");
  if (tbody) {
    const visible = session.visibleResults();
    tbody.innerHTML = visible.length
      ? visible.map((r) => renderRow(r, session.seedOrigin, false)).join("")
      : renderEmptyRowsMessage(session);
  }
  if (window.htmx?.process) {
    window.htmx.process(workspace);
  }
}

function showHarError(message) {
  const errEl = document.getElementById("har-error");
  if (!errEl) return;
  if (message) {
    errEl.innerHTML = `<span role="img" aria-label="Error">✕</span> ${escapeHtml(message)}`;
    errEl.setAttribute("data-visible", "true");
  } else {
    errEl.textContent = "";
    errEl.removeAttribute("data-visible");
  }
}

async function handleHarFile(file) {
  if (!file) return;
  showHarError("");
  try {
    const text = await file.text();
    const parsed = parseHarFile(text, file.name || "session.har");
    if (activeSession) {
      if (activeSession.mode === "har") activeSession.clearHarData();
      else activeSession.stop();
    }
    activeSession = CrawlSession.fromHar(parsed, settings);
    renderCurrentSessionIntoWorkspace(activeSession);
  } catch (err) {
    showHarError(err?.message || "Could not parse the selected HAR file.");
  } finally {
    const input = document.getElementById("har-file-input");
    if (input) input.value = "";
  }
}

function clearHarSession() {
  if (activeSession) {
    if (activeSession.mode === "har") activeSession.clearHarData();
    else activeSession.stop();
    activeSession = null;
  }
  const workspace = document.getElementById("workspace");
  if (workspace) {
    workspace.dataset.view = "home";
    workspace.innerHTML = renderHomeView("");
    if (window.htmx?.process) window.htmx.process(workspace);
  }
  const input = document.getElementById("har-file-input");
  if (input) input.value = "";
  document.getElementById("target-url")?.focus();
}

function runLiveCheckForUncaptured(singleUrl = null) {
  if (!activeSession || activeSession.mode !== "har") return;
  const started = activeSession.startLiveCheckUncaptured(singleUrl);
  if (!started) return;
  renderCurrentSessionIntoWorkspace(activeSession);
}

function initHarDropzone() {
  let dragDepth = 0;

  const setDragActive = (active) => {
    const zone = document.getElementById("har-dropzone");
    if (zone) zone.toggleAttribute("data-drag-active", active);
  };

  document.addEventListener("change", (e) => {
    if (e.target?.id !== "har-file-input") return;
    const file = e.target.files?.[0];
    if (file) handleHarFile(file);
  });

  document.addEventListener("dragenter", (e) => {
    if (!e.target?.closest?.("#har-dropzone")) return;
    e.preventDefault();
    dragDepth += 1;
    setDragActive(true);
  });

  document.addEventListener("dragover", (e) => {
    if (!e.target?.closest?.("#har-dropzone")) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    setDragActive(true);
  });

  document.addEventListener("dragleave", (e) => {
    if (!e.target?.closest?.("#har-dropzone")) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setDragActive(false);
  });

  document.addEventListener("drop", (e) => {
    if (!e.target?.closest?.("#har-dropzone")) return;
    e.preventDefault();
    dragDepth = 0;
    setDragActive(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) handleHarFile(file);
  });
}

// --- Companion Extension Bridge UI ------------------------------------------

function initBridgeUi() {
  const trigger = document.getElementById("session-mode-trigger");
  const modeLabel = document.getElementById("session-mode-label");
  const dialog = document.getElementById("bridge-dialog");
  const statusCard = dialog?.querySelector(".bridge-status-card");
  const statusText = document.getElementById("bridge-status-text");
  const statusDetail = document.getElementById("bridge-status-detail");
  const enableRow = document.getElementById("bridge-enable-row");
  const enableToggle = document.getElementById("bridge-enable-toggle");
  const grantedSection = document.getElementById("bridge-granted-section");
  const grantedList = document.getElementById("bridge-granted-list");
  const recheckBtn = document.getElementById("bridge-recheck-btn");

  const syncBridgeUi = (state) => {
    const isConnected = state.connected && state.allowed;
    const mode = isConnected ? (state.enabled ? "connected" : "paused") : "direct";
    const pillText = isConnected
      ? state.enabled
        ? "Extension Bridge Connected"
        : "Bridge Paused"
      : "Direct Browser";

    if (trigger) {
      trigger.dataset.sessionMode = mode;
      trigger.setAttribute(
        "aria-label",
        `Session mode: ${pillText}. Open companion bridge settings.`
      );
    }
    if (modeLabel) modeLabel.textContent = pillText;
    if (statusCard) statusCard.dataset.bridgeState = mode;
    if (statusText) statusText.textContent = pillText;

    if (statusDetail) {
      if (isConnected && state.enabled) {
        statusDetail.textContent = `Requests route through Companion Extension v${state.version || "1.0.0"} using your browser session cookies.`;
      } else if (isConnected && !state.enabled) {
        statusDetail.textContent = "Companion Extension is detected, but routing is paused. Checks run directly from this tab.";
      } else if (state.installed && !state.allowed) {
        statusDetail.textContent = "Companion Extension is installed, but this origin is not allowed. Enable it in the extension popup.";
      } else {
        statusDetail.textContent = "Requests run directly from this tab without session cookies on cross-origin sites.";
      }
    }

    if (enableRow) enableRow.hidden = !isConnected;
    if (enableToggle) enableToggle.checked = Boolean(state.enabled);

    if (grantedSection && grantedList) {
      const origins = Array.isArray(state.grantedOrigins) ? state.grantedOrigins : [];
      grantedSection.hidden = !isConnected || origins.length === 0;
      grantedList.innerHTML = "";
      for (const origin of origins) {
        const li = document.createElement("li");
        li.textContent = origin;
        grantedList.append(li);
      }
    }
  };

  if (trigger && dialog) {
    trigger.addEventListener("click", () => {
      queueMicrotask(() => {
        if (!dialog.open) dialog.showModal();
      });
    });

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
  }

  document.addEventListener("click", (e) => {
    if (e.target.closest?.("[data-close-bridge]") && dialog?.open) {
      dialog.close();
    }
  });

  enableToggle?.addEventListener("change", () => {
    bridge.setEnabled(enableToggle.checked);
  });

  recheckBtn?.addEventListener("click", async () => {
    const prev = recheckBtn.textContent;
    recheckBtn.textContent = "Checking…";
    recheckBtn.disabled = true;
    await bridge.probe();
    recheckBtn.textContent = prev;
    recheckBtn.disabled = false;
  });

  bridge.init(syncBridgeUi);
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
initHarDropzone();
initBridgeUi();
initWebMcp();
initSettingsDialog();
initGraphDialog();
initStatusTooltips();
registerServiceWorker();
