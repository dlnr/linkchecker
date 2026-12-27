export const IGNORED_PROTOCOLS = new Set([
  "mailto:",
  "tel:",
  "javascript:",
  "data:",
  "blob:",
  "about:",
]);

export function parseUrlWithFragment(raw, base) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    const u = base ? new URL(trimmed, base) : new URL(trimmed);
    if (IGNORED_PROTOCOLS.has(u.protocol)) return null;
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!u.hostname) return null;

    let fragment = "";
    if (u.hash && u.hash.length > 1) {
      const rawFrag = u.hash.slice(1);
      try {
        fragment = decodeURIComponent(rawFrag);
      } catch {
        fragment = rawFrag;
      }
    }

    const fullUrl = u.href;
    u.hash = "";
    return {
      url: u.href,
      fragment,
      fullUrl,
    };
  } catch {
    return null;
  }
}

export function normalizeUrl(raw, base) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const parsed = parseUrlWithFragment(trimmed, base);
  return parsed ? parsed.url : null;
}

export function inferTypeFromContentType(contentType, fallback) {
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

export function parseSrcset(srcset) {
  const urls = [];
  for (const part of srcset.split(",")) {
    const candidate = part.trim().split(/\s+/)[0];
    if (candidate) urls.push(candidate);
  }
  return urls;
}

export function extractCssUrls(cssText, baseUrl) {
  const found = [];
  const urlRe = /url\(\s*(['"]?)([^)'"\s]+)\1\s*\)/gi;
  for (const match of cssText.matchAll(urlRe)) {
    const resolved = normalizeUrl(match[2], baseUrl);
    if (resolved) found.push({ url: resolved, fragment: "", type: "Asset", context: "CSS url()" });
  }
  const importRe = /@import\s+(?:url\(\s*)?['"]([^'"]+)['"]\s*\)?/gi;
  for (const match of cssText.matchAll(importRe)) {
    const resolved = normalizeUrl(match[1], baseUrl);
    if (resolved) found.push({ url: resolved, fragment: "", type: "CSS", context: "CSS @import" });
  }
  return found;
}

export function extractHtmlDocumentData(htmlText, pageUrl) {
  const doc = new DOMParser().parseFromString(htmlText, "text/html");
  const baseEl = doc.querySelector("base[href]");
  const baseUrl = normalizeUrl(baseEl?.getAttribute("href"), pageUrl) || pageUrl;
  const canonicalPageUrl = normalizeUrl(pageUrl) || pageUrl;
  const ids = new Set();
  const refs = [];

  for (const el of doc.querySelectorAll("[id]")) {
    const id = el.getAttribute("id");
    if (id) ids.add(id);
  }
  for (const el of doc.querySelectorAll("a[name]")) {
    const name = el.getAttribute("name");
    if (name) ids.add(name);
  }

  const push = (raw, type, context = "") => {
    const resolved = normalizeUrl(raw, baseUrl);
    if (resolved) refs.push({ url: resolved, fragment: "", type, context });
  };

  for (const el of doc.querySelectorAll("a[href], area[href]")) {
    const rawHref = (el.getAttribute("href") || "").trim();
    if (!rawHref) continue;

    const text = (el.textContent || el.getAttribute("aria-label") || el.getAttribute("title") || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 48);
    const context = text ? `"${text}"` : "<a href>";

    if (rawHref.startsWith("#")) {
      const rawFrag = rawHref.slice(1);
      if (!rawFrag) continue;
      let fragment = rawFrag;
      try {
        fragment = decodeURIComponent(rawFrag);
      } catch {
        // Keep raw fragment if malformed percent-encoding
      }
      if (fragment && fragment.toLowerCase() !== "top") {
        refs.push({ url: canonicalPageUrl, fragment, type: "Link", context });
      }
      continue;
    }

    const parsed = parseUrlWithFragment(rawHref, baseUrl);
    if (parsed) {
      refs.push({ url: parsed.url, fragment: parsed.fragment, type: "Link", context });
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

  return { ids, refs };
}

export function extractHtmlReferences(htmlText, pageUrl) {
  return extractHtmlDocumentData(htmlText, pageUrl).refs;
}
