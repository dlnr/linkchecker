const STORAGE_KEY = "link-checker:settings";
const DEFAULT_SETTINGS = Object.freeze({
  proxy: "",
  maxUrls: 150,
  maxDepth: 4,
});

const IGNORED_PROTOCOLS = new Set(["mailto:", "tel:", "javascript:", "data:", "blob:", "about:"]);
const CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 12_000;

// --- Settings ---------------------------------------------------------------

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    return {
      proxy: typeof parsed.proxy === "string" ? parsed.proxy.trim() : "",
      maxUrls: clampInt(parsed.maxUrls, 10, 500, DEFAULT_SETTINGS.maxUrls),
      maxDepth: clampInt(parsed.maxDepth, 1, 8, DEFAULT_SETTINGS.maxDepth),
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

function clampInt(val, min, max, fallback) {
  const n = Number.parseInt(val, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

let settings = loadSettings();

// --- HTML & URL helpers -----------------------------------------------------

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

function formatSingleSource(sourceUrl, seedOrigin) {
  try {
    const u = new URL(sourceUrl);
    return u.origin === seedOrigin ? u.pathname + u.search || "/" : u.host + u.pathname;
  } catch {
    return sourceUrl;
  }
}

function renderSourceCell(sources, seedOrigin) {
  if (!sources.length) return "Seed";
  const primary = sources[0];
  const label = formatSingleSource(primary, seedOrigin);
  const extra = sources.length > 1 ? ` <span>(+${sources.length - 1})</span>` : "";
  return `<a href="${escapeHtml(primary)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>${extra}`;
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
    if (resolved) found.push({ url: resolved, type: "Asset" });
  }
  const importRe = /@import\s+(?:url\(\s*)?['"]([^'"]+)['"]\s*\)?/gi;
  for (const match of cssText.matchAll(importRe)) {
    const resolved = normalizeUrl(match[1], baseUrl);
    if (resolved) found.push({ url: resolved, type: "CSS" });
  }
  return found;
}

function extractHtmlReferences(htmlText, pageUrl) {
  const doc = new DOMParser().parseFromString(htmlText, "text/html");
  const baseEl = doc.querySelector("base[href]");
  const baseUrl = normalizeUrl(baseEl?.getAttribute("href"), pageUrl) || pageUrl;
  const refs = [];

  const push = (raw, type) => {
    const resolved = normalizeUrl(raw, baseUrl);
    if (resolved) refs.push({ url: resolved, type });
  };

  for (const el of doc.querySelectorAll("a[href], area[href]")) {
    push(el.getAttribute("href"), "Link");
  }

  for (const el of doc.querySelectorAll("link[href]")) {
    const rel = (el.getAttribute("rel") || "").toLowerCase();
    const tokens = rel.split(/\s+/);
    if (tokens.includes("preconnect") || tokens.includes("dns-prefetch")) continue;
    let type = "Link";
    if (tokens.includes("stylesheet")) type = "CSS";
    else if (rel.includes("icon")) type = "Icon";
    else if (tokens.includes("manifest")) type = "Manifest";
    else if (tokens.includes("preload") || tokens.includes("prefetch") || tokens.includes("modulepreload")) type = "Asset";
    push(el.getAttribute("href"), type);
  }

  for (const el of doc.querySelectorAll("script[src]")) {
    push(el.getAttribute("src"), "Script");
  }

  for (const el of doc.querySelectorAll("img[src], img[srcset], source[src], source[srcset]")) {
    const fallbackType = el.tagName === "IMG" ? "Image" : "Media";
    if (el.hasAttribute("src")) push(el.getAttribute("src"), fallbackType);
    if (el.hasAttribute("srcset")) {
      for (const candidate of parseSrcset(el.getAttribute("srcset"))) {
        push(candidate, fallbackType);
      }
    }
  }

  for (const el of doc.querySelectorAll("video[src], video[poster], audio[src]")) {
    if (el.hasAttribute("src")) push(el.getAttribute("src"), "Media");
    if (el.hasAttribute("poster")) push(el.getAttribute("poster"), "Image");
  }

  for (const el of doc.querySelectorAll("iframe[src], embed[src], object[data]")) {
    push(el.getAttribute("src") || el.getAttribute("data"), "Embed");
  }

  for (const el of doc.querySelectorAll("form[action]")) {
    push(el.getAttribute("action"), "Form");
  }

  for (const styleEl of doc.querySelectorAll("style")) {
    refs.push(...extractCssUrls(styleEl.textContent || "", baseUrl));
  }

  for (const el of doc.querySelectorAll("[style]")) {
    refs.push(...extractCssUrls(el.getAttribute("style") || "", baseUrl));
  }

  return refs;
}

function isLocalDevHost() {
  return location.hostname === "127.0.0.1" || location.hostname === "localhost";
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

// --- Crawler Session --------------------------------------------------------

class CrawlSession {
  constructor(seedUrl, config) {
    this.seedUrl = seedUrl;
    this.seedOrigin = new URL(seedUrl).origin;
    this.config = { ...config };
    this.controller = new AbortController();

    this.running = true;
    this.nextId = 1;
    this.queue = [];
    this.activeWorkers = 0;
    this.discovered = new Map(); // normalizedUrl -> { record, sources: string[] }
    this.results = [];
    this.emitted = [];
    this.pendingEmit = [];
    this.waiters = [];
    this.useLocalProxy = !this.config.proxy && isLocalDevHost();
    this.localProxyChecked = false;

    this.filter = "all";
    this.sortBy = null;
    this.sortDir = "asc";

    this.enqueue(seedUrl, "Page", 0, null);
    this.pump();
  }

  enqueue(url, type, depth, sourceUrl) {
    const existing = this.discovered.get(url);
    if (existing) {
      if (sourceUrl && !existing.sources.includes(sourceUrl)) {
        existing.sources.push(sourceUrl);
      }
      return false;
    }
    if (this.discovered.size >= this.config.maxUrls) return false;

    const entry = {
      url,
      type,
      depth,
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

  stop() {
    this.running = false;
    this.queue.length = 0;
    this.pendingEmit.length = 0;
    this.controller.abort();
    this.notifyWaiters();
  }

  notifyWaiters() {
    while (this.waiters.length) {
      const resolve = this.waiters.shift();
      resolve();
    }
  }

  async nextBatch(maxItems = 2) {
    while (this.pendingEmit.length === 0 && (this.running && (this.queue.length > 0 || this.activeWorkers > 0))) {
      await new Promise((resolve) => this.waiters.push(resolve));
    }
    const batch = this.pendingEmit.splice(0, maxItems);
    if (batch.length) this.emitted.push(...batch);
    const hasMore =
      this.pendingEmit.length > 0 ||
      (this.running && (this.queue.length > 0 || this.activeWorkers > 0));
    if (!hasMore) this.running = false;
    return { batch, hasMore };
  }

  pump() {
    while (this.running && this.activeWorkers < CONCURRENCY && this.queue.length > 0) {
      const item = this.queue.shift();
      this.activeWorkers += 1;
      this.processItem(item).finally(() => {
        this.activeWorkers -= 1;
        if (this.running && this.queue.length > 0) {
          this.pump();
        } else if (this.activeWorkers === 0) {
          this.running = false;
          this.notifyWaiters();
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
    let statusLabel = String(status);
    if (status >= 400 || status === 0) {
      category = "error";
      statusLabel = status ? String(status) : "ERR";
    } else if (status >= 300 || isRedirected) {
      category = "redirect";
      statusLabel = status >= 300 ? String(status) : `3xx→${status}`;
    }

    const itemOrigin = new URL(item.url).origin;
    const isInternal = itemOrigin === this.seedOrigin;
    const shouldParseHtml =
      status > 0 &&
      status < 400 &&
      isInternal &&
      item.depth < this.config.maxDepth &&
      (contentType.toLowerCase().includes("text/html") ||
        contentType.toLowerCase().includes("application/xhtml+xml"));

    const shouldParseCss =
      status > 0 &&
      status < 400 &&
      isInternal &&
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
        this.enqueue(ref.url, nextType, item.depth + 1, item.url);
      }
      this.pump();
    } else if (shouldParseCss) {
      const text = await res.text();
      const refs = extractCssUrls(text, finalUrl || item.url);
      for (const ref of refs) {
        if (!this.running) break;
        this.enqueue(ref.url, ref.type, item.depth + 1, item.url);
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
      sources: item.sources,
      time: elapsed,
    };
  }

  async checkUrl(item) {
    const start = performance.now();
    const isSameAppOrigin = new URL(item.url).origin === location.origin;
    const useConfiguredProxy = Boolean(this.config.proxy) && !isSameAppOrigin;
    const useDirectLocalProxy = !useConfiguredProxy && this.useLocalProxy && this.localProxyChecked && !isSameAppOrigin;
    const fetchTarget = useConfiguredProxy
      ? buildFetchUrl(item.url, this.config.proxy)
      : useDirectLocalProxy
        ? new URL(`./__proxy?url=${encodeURIComponent(item.url)}`, document.baseURI).href
        : item.url;
    const timed = createTimedSignal(this.controller.signal, REQUEST_TIMEOUT_MS);

    try {
      const res = await fetch(fetchTarget, {
        method: "GET",
        mode: useDirectLocalProxy ? "same-origin" : "cors",
        redirect: "follow",
        credentials: useDirectLocalProxy ? "same-origin" : "omit",
        cache: "no-store",
        signal: timed.signal,
      });
      return await this.parseResponseResult(item, res, start, useConfiguredProxy || useDirectLocalProxy);
    } catch {
      if (this.controller.signal.aborted) return null;

      // On localhost dev server, seamlessly fall back to same-origin ./__proxy?url=
      if (this.useLocalProxy && !isSameAppOrigin) {
        const proxyTimed = createTimedSignal(this.controller.signal, REQUEST_TIMEOUT_MS);
        try {
          const proxyUrl = new URL(`./__proxy?url=${encodeURIComponent(item.url)}`, document.baseURI);
          const proxyRes = await fetch(proxyUrl, {
            method: "GET",
            credentials: "same-origin",
            cache: "no-store",
            signal: proxyTimed.signal,
          });
          if (proxyRes.headers.has("x-proxy-status")) {
            this.localProxyChecked = true;
            return await this.parseResponseResult(item, proxyRes, start, true);
          }
          // Not a proxy-enabled server (e.g. plain static file server)
          if (!this.localProxyChecked) this.useLocalProxy = false;
        } catch {
          if (this.controller.signal.aborted) return null;
          if (!this.localProxyChecked) this.useLocalProxy = false;
        } finally {
          proxyTimed.cleanup();
        }
      }

      // Probe reachability when direct CORS fetch failed without a proxy
      if (!this.config.proxy) {
        const probeTimed = createTimedSignal(this.controller.signal, 6000);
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
        statusLabel: "ERR",
        category: "error",
        type: item.type,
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

  visibleResults() {
    const list =
      this.filter === "all"
        ? [...this.emitted]
        : this.emitted.filter((r) => r.category === this.filter);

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
      const sourceKey = (r) =>
        r.sources.length ? formatSingleSource(r.sources[0], this.seedOrigin) : "";

      list.sort((a, b) => {
        switch (this.sortBy) {
          case "status":
            return (statusRank(a) - statusRank(b)) * dir || (a.id - b.id);
          case "url":
            return a.url.localeCompare(b.url) * dir;
          case "type":
            return a.type.localeCompare(b.type) * dir || (a.id - b.id);
          case "source":
            return sourceKey(a).localeCompare(sourceKey(b)) * dir || (a.id - b.id);
          case "time":
            return (a.time - b.time) * dir || (a.id - b.id);
          default:
            return a.id - b.id;
        }
      });
    }
    return list;
  }
}

let activeSession = null;

// --- Semantic HTML Fragment Renderers ---------------------------------------

const BADGE_ICONS = Object.freeze({
  ok: "✓",
  redirect: "↪",
  error: "✕",
  cors: "⊘",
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

function renderRow(record, seedOrigin, withTransitionName = true) {
  const icon = BADGE_ICONS[record.category] || "•";
  const sourceHtml = renderSourceCell(record.sources, seedOrigin);
  const tipId = `status-tip-${record.id}`;
  const tipText = describeStatus(record);
  const vtStyle = withTransitionName ? ` style="--vt: url-row-${record.id}"` : "";
  let subNote = "";
  if (record.finalUrl) {
    subNote = `<small><span aria-hidden="true">↪</span> ${escapeHtml(record.finalUrl)}</small>`;
  } else if (record.category === "cors" && record.sources.length === 0) {
    subNote = `<small><button type="button" data-open-settings>CORS blocked · Set proxy</button></small>`;
  }

  return `<tr id="url-row-${record.id}"${vtStyle} data-status="${record.category}">
    <th scope="row">
      <a href="${escapeHtml(record.url)}" target="_blank" rel="noopener noreferrer"><span>${escapeHtml(record.url)}</span></a>
      ${subNote}
    </th>
    <td>
      <button
        type="button"
        data-badge="${record.category}"
        interestfor="${tipId}"
        popovertarget="${tipId}"
        popovertargetaction="show"
        aria-expanded="false"
      ><span aria-hidden="true">${icon}</span> ${escapeHtml(record.statusLabel)}</button>
      <p id="${tipId}" popover="hint" role="tooltip">${escapeHtml(tipText)}</p>
    </td>
    <td>${escapeHtml(record.type)}</td>
    <td title="${escapeHtml(record.sources.join(", "))}">${sourceHtml}</td>
    <td>${record.time} ms</td>
  </tr>`;
}

function renderFilterBarContent(session) {
  const counts = session.counts();
  const totalDiscovered = session.discovered.size;
  const active = session.isActive;
  const summary = active
    ? counts.all === 0
      ? "Scanning…"
      : `Scanning ${counts.all} / ${totalDiscovered}`
    : `${counts.all} URL${counts.all === 1 ? "" : "s"}`;

  const pills = [
    { key: "all", label: "All", count: counts.all, show: true },
    { key: "ok", label: "2xx", count: counts.ok, show: true },
    { key: "redirect", label: "3xx", count: counts.redirect, show: true },
    { key: "error", label: "4xx/5xx", count: counts.error, show: true },
    { key: "cors", label: "CORS", count: counts.cors, show: counts.cors > 0 },
  ];

  const buttons = pills
    .filter((p) => p.show)
    .map(
      (p) => `<button
        id="filter-btn-${p.key}"
        type="button"
        data-filter="${p.key}"
        aria-pressed="${session.filter === p.key ? "true" : "false"}"
        hx-get="./api/crawl/filter?status=${p.key}"
        hx-target="#results-body"
        hx-swap="innerMorph transition:true"
      >${p.label} <span>${p.count}</span></button>`
    )
    .join("");

  const exportsMenu =
    !active && counts.all > 0
      ? `<menu id="export-menu" aria-label="Export results">
          <li><button type="button" data-export="csv" aria-label="Export CSV">CSV</button></li>
          <li><button type="button" data-export="json" aria-label="Export JSON">JSON</button></li>
          <li><button type="button" data-export="curl" aria-label="Export cURL script">cURL</button></li>
        </menu>`
      : "";

  return `${buttons}<output id="crawl-summary" aria-live="polite" data-scanning="${active ? "true" : "false"}">${summary}</output>${exportsMenu}`;
}

function renderScanControls(running) {
  if (running) {
    return `<button id="scan-submit-btn" type="submit">Scan</button>
      <button
        id="scan-stop-btn"
        type="button"
        data-variant="danger"
        hx-post="./api/crawl/stop"
        hx-target="#crawl-driver"
        hx-swap="outerHTML"
      >Stop</button>`;
  }
  return `<button id="scan-submit-btn" type="submit">Scan</button>`;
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
    hx-swap="beforeend transition:true"
    hx-sync="this:queue"
  ></output>`;
}

function renderTableHead(session) {
  const cols = [
    { key: "url", label: "URL" },
    { key: "status", label: "Status" },
    { key: "type", label: "Type" },
    { key: "source", label: "Source" },
    { key: "time", label: "Time" },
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

// Track user scroll activity & in-flight transitions so View Transitions never freeze or queue-flicker mid-scroll
let lastScrollTime = 0;
let transitionInFlight = false;
const markScrolling = () => {
  lastScrollTime = performance.now();
};
window.addEventListener("scroll", markScrolling, { passive: true });
document.getElementById("results-region")?.addEventListener("scroll", markScrolling, { passive: true });

function isRecentlyScrolling() {
  return performance.now() - lastScrollTime < 220;
}

function isBottomVisibleInResults() {
  const region = document.getElementById("results-region");
  if (!region || region.hidden) return false;
  const distFromBottom = region.scrollHeight - region.scrollTop - region.clientHeight;
  return distFromBottom <= 140;
}

function clearRowTransitions() {
  for (const row of document.querySelectorAll("#results-body tr[data-vt]")) {
    row.removeAttribute("data-vt");
  }
}

// Mark rows currently inside #results-region's visible scrollport (optionally limited to a set of new rows)
function markVisibleRowTransitions(onlyRows = null) {
  const region = document.getElementById("results-region");
  if (!region || region.hidden) return;
  const regionRect = region.getBoundingClientRect();
  const thead = region.querySelector("thead");
  const topBound = thead ? Math.max(regionRect.top, thead.getBoundingClientRect().bottom) : regionRect.top;
  const bottomBound = regionRect.bottom;
  const candidates = onlyRows || region.querySelectorAll("#results-body tr");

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
  const isAppend = swapSpec.startsWith("beforeend") || swapSpec.startsWith("append");
  const origTask = detail.task;

  if (isAppend) {
    // On append, NEVER freeze existing rows into top-layer snapshots; animate ONLY newly added visible rows
    clearRowTransitions();
    const existing = new Set(document.querySelectorAll("#results-body tr"));
    detail.task = async () => {
      await origTask();
      const added = [...document.querySelectorAll("#results-body tr")].filter((row) => !existing.has(row));
      markVisibleRowTransitions(added);
    };
  } else {
    // On filter/sort morph, transition only rows visible inside #results-region's scrollport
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

  if (route === "/api/crawl/start") {
    const params =
      requestInit.body instanceof URLSearchParams
        ? requestInit.body
        : new URLSearchParams(requestInit.body || "");
    const rawUrl = (params.get("url") || "").trim();
    const seedUrl = normalizeUrl(rawUrl);

    if (!seedUrl) {
      return htmlResponse(
        `<span role="img" aria-label="Error">✕</span> Enter a valid URL starting with https:// or http://.`,
        422
      );
    }

    if (activeSession) activeSession.stop();
    activeSession = new CrawlSession(seedUrl, settings);

    // Reveal the results table container and show scanning state immediately
    document.getElementById("results-region")?.removeAttribute("hidden");
    document.getElementById("filter-bar")?.removeAttribute("hidden");
    const errEl = document.getElementById("url-error");
    if (errEl) errEl.removeAttribute("data-visible");

    return htmlResponse(
      `<hx-partial hx-target="#filter-bar" hx-swap="innerMorph">${renderFilterBarContent(activeSession)}</hx-partial>
      <hx-partial hx-target="#scan-controls" hx-swap="innerMorph">${renderScanControls(true)}</hx-partial>
      <hx-partial hx-target="#crawl-progress" hx-swap="outerMorph">${renderProgress(activeSession)}</hx-partial>
      <hx-partial hx-target="#results-region thead" hx-swap="outerHTML">${renderTableHead(activeSession)}</hx-partial>
      <hx-partial hx-target="#crawl-driver" hx-swap="outerHTML">${renderDriver(true)}</hx-partial>`,
      200,
      { "HX-Reswap": "innerHTML swapEmpty:true" }
    );
  }

  if (route === "/api/crawl/next") {
    if (!activeSession) {
      return htmlResponse(`<hx-partial hx-target="#crawl-driver" hx-swap="outerHTML">${renderDriver(false)}</hx-partial>`, 200, {
        "HX-Reswap": "none",
      });
    }

    const session = activeSession;
    const { batch, hasMore } = await session.nextBatch(2);
    if (session !== activeSession) {
      return htmlResponse("", 204);
    }

    const matching =
      session.filter === "all"
        ? batch
        : batch.filter((r) => r.category === session.filter);

    const rowsHtml = matching.map((r) => renderRow(r, session.seedOrigin, true)).join("");
    const partials = `
      <hx-partial hx-target="#filter-bar" hx-swap="innerMorph">${renderFilterBarContent(session)}</hx-partial>
      <hx-partial hx-target="#scan-controls" hx-swap="innerMorph">${renderScanControls(hasMore)}</hx-partial>
      <hx-partial hx-target="#crawl-progress" hx-swap="outerMorph">${renderProgress(session)}</hx-partial>
      <hx-partial hx-target="#crawl-driver" hx-swap="outerHTML">${renderDriver(hasMore)}</hx-partial>
    `;

    // Skip View Transition when no rows match, while scrolling, when scrolled away from bottom, or if a transition is already running
    let headers = {};
    if (!rowsHtml) {
      headers = { "HX-Reswap": "none" };
    } else if (isRecentlyScrolling() || !isBottomVisibleInResults() || transitionInFlight) {
      headers = { "HX-Reswap": "beforeend" };
    }
    return htmlResponse(`${rowsHtml}${partials}`, 200, headers);
  }

  if (route === "/api/crawl/stop") {
    if (activeSession) activeSession.stop();
    const partials = activeSession
      ? `
        <hx-partial hx-target="#filter-bar" hx-swap="innerMorph">${renderFilterBarContent(activeSession)}</hx-partial>
        <hx-partial hx-target="#scan-controls" hx-swap="innerMorph">${renderScanControls(false)}</hx-partial>
        <hx-partial hx-target="#crawl-progress" hx-swap="outerMorph">${renderProgress(activeSession)}</hx-partial>
      `
      : "";
    return htmlResponse(`${renderDriver(false)}${partials}`);
  }

  if (route === "/api/crawl/filter") {
    if (!activeSession) return htmlResponse("", 204);
    const status = url.searchParams.get("status") || "all";
    activeSession.filter = status;

    const visible = activeSession.visibleResults();
    const rowsHtml = visible
      .map((r) => renderRow(r, activeSession.seedOrigin, true))
      .join("");

    return htmlResponse(`
      ${rowsHtml}
      <hx-partial hx-target="#filter-bar" hx-swap="innerMorph">${renderFilterBarContent(activeSession)}</hx-partial>
    `);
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
    const rowsHtml = visible
      .map((r) => renderRow(r, activeSession.seedOrigin, true))
      .join("");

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

// --- Single-Line Overflow Fallback (single-line-overflow) -------------------

function initTruncationFallback() {
  if (CSS.supports("animation-timeline", "scroll()")) return;
  const observer = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      target.toggleAttribute("data-truncated", target.scrollWidth > target.clientWidth);
    }
  });

  const observeLinks = (root) => {
    root.querySelectorAll("#results-body th > a").forEach((link) => observer.observe(link));
  };

  document.addEventListener("htmx:after:swap", () => observeLinks(document));
}

// --- Settings Dialog --------------------------------------------------------

function initSettingsDialog() {
  const trigger = document.getElementById("settings-trigger");
  const dialog = document.getElementById("settings-dialog");
  const form = document.getElementById("settings-form");
  if (!trigger || !dialog || !form) return;

  const populate = () => {
    form.elements.proxy.value = settings.proxy;
    form.elements.maxUrls.value = String(settings.maxUrls);
    form.elements.maxDepth.value = String(settings.maxDepth);
  };

  const openDialog = () => {
    populate();
    dialog.showModal();
  };

  trigger.addEventListener("click", openDialog);
  document.addEventListener("click", (e) => {
    if (e.target.closest?.("[data-open-settings]")) openDialog();
  });

  // Fallback light-dismiss for browsers without closedby="any"
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) dialog.close("cancel");
  });

  dialog.addEventListener("close", () => {
    if (dialog.returnValue === "save") {
      settings = {
        proxy: form.elements.proxy.value.trim(),
        maxUrls: clampInt(form.elements.maxUrls.value, 10, 500, DEFAULT_SETTINGS.maxUrls),
        maxDepth: clampInt(form.elements.maxDepth.value, 1, 8, DEFAULT_SETTINGS.maxDepth),
      };
      saveSettings(settings);
    } else if (dialog.returnValue === "reset") {
      settings = { ...DEFAULT_SETTINGS };
      saveSettings(settings);
    }
  });
}

// --- Export Handlers (CSV, JSON, cURL) --------------------------------------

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
    const header = ["url", "final_url", "status", "category", "type", "sources", "time_ms"];
    const lines = [
      header.join(","),
      ...rows.map((r) =>
        [
          r.url,
          r.finalUrl || "",
          r.statusLabel,
          r.category,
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
      total: rows.length,
      results: rows.map((r) => ({
        url: r.url,
        finalUrl: r.finalUrl,
        status: r.status,
        statusLabel: r.statusLabel,
        category: r.category,
        type: r.type,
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

function initExportHandlers() {
  document.addEventListener("click", (e) => {
    const btn = e.target.closest?.("button[data-export]");
    if (!btn) return;
    exportResults(btn.dataset.export);
  });
}

// --- Status Popover Tooltips (tooltip guide) --------------------------------

function initStatusTooltips() {
  // Keep aria-expanded synced from the popover's toggle event (does not bubble -> capture phase)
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

  // Switch toggletips from hint -> auto in beforetoggle where popover="hint" falls back to manual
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

  // Zero-dependency hover/focus fallback when native interestfor is unsupported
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

// --- PWA Service Worker -----------------------------------------------------

function registerServiceWorker() {
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    });
  }
}

initValidationSync();
initTruncationFallback();
initSettingsDialog();
initExportHandlers();
initStatusTooltips();
registerServiceWorker();
