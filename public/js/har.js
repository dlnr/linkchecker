import {
  extractCssUrls,
  extractHtmlDocumentData,
  inferTypeFromContentType,
  normalizeUrl,
  parseUrlWithFragment,
} from "./parse.js";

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

function readSafeHeader(headers, targetName) {
  if (!Array.isArray(headers)) return "";
  const lower = targetName.toLowerCase();
  for (const header of headers) {
    if (header && typeof header.name === "string" && header.name.toLowerCase() === lower) {
      return typeof header.value === "string" ? header.value : "";
    }
  }
  return "";
}

function decodeContentText(content) {
  if (!content || typeof content.text !== "string" || !content.text) return null;
  if (content.encoding === "base64") {
    try {
      const binary = atob(content.text);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    } catch {
      return null;
    }
  }
  return content.text;
}

function isHtmlMime(contentType) {
  const ct = (contentType || "").toLowerCase();
  return ct.includes("text/html") || ct.includes("application/xhtml+xml");
}

function isCssMime(contentType) {
  return (contentType || "").toLowerCase().includes("text/css");
}

function formatHarStatusLabel(status, statusText) {
  if (status >= 400) {
    return `${status} ${SHORT_STATUS_TEXT[status] || statusText || "Error"}`.trim();
  }
  if (status === 0) {
    return "ERR Network";
  }
  if (status >= 300) {
    return `${status} ${SHORT_STATUS_TEXT[status] || statusText || "Redirect"}`.trim();
  }
  return `${status} ${SHORT_STATUS_TEXT[status] || statusText || "OK"}`.trim();
}

function shouldReplaceEntry(existing, candidate) {
  const existingHasBody = Boolean(existing.bodyText);
  const candidateHasBody = Boolean(candidate.bodyText);
  if (candidateHasBody && !existingHasBody) return true;
  if (existing.status === 304 && candidate.status !== 304) return true;
  if (existingHasBody && !candidateHasBody && candidate.status === 304) return false;
  if (existing.status !== 304 && candidate.status === 304) return false;
  if (candidate.status !== existing.status) return true;
  return candidateHasBody === existingHasBody;
}

export function parseHarFile(rawText, fileName = "session.har") {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("Invalid HAR file: could not parse JSON.");
  }

  const entries = parsed?.log?.entries;
  if (!Array.isArray(entries)) {
    throw new Error("Invalid HAR file: missing log.entries array.");
  }

  // Pass 1: Extract strictly non-sensitive fields and deduplicate captured entries
  const capturedMap = new Map();
  let firstHtmlUrl = null;
  let firstEntryUrl = null;

  for (const entry of entries) {
    const rawUrl = entry?.request?.url;
    const parsedUrl = parseUrlWithFragment(rawUrl);
    if (!parsedUrl) continue;

    const url = parsedUrl.url;
    const response = entry?.response || {};
    const rawStatus = Number(response.status);
    const status = Number.isFinite(rawStatus) && rawStatus >= 0 ? Math.trunc(rawStatus) : 0;
    const statusText = typeof response.statusText === "string" ? response.statusText.slice(0, 48) : "";

    // Privacy invariant: read ONLY content-type and location headers. Never retain cookies/auth headers.
    const contentTypeHeader = readSafeHeader(response.headers, "content-type");
    const locationHeader = readSafeHeader(response.headers, "location");
    const mimeType = typeof response.content?.mimeType === "string" ? response.content.mimeType : "";
    const contentType = contentTypeHeader || mimeType;

    const rawRedirect =
      typeof response.redirectURL === "string" && response.redirectURL.trim()
        ? response.redirectURL.trim()
        : locationHeader.trim();
    const finalUrl =
      status >= 300 && status < 400 && rawRedirect
        ? normalizeUrl(rawRedirect, url)
        : null;

    const canHaveTextBody = isHtmlMime(contentType) || isCssMime(contentType);
    const bodyText = canHaveTextBody ? decodeContentText(response.content) : null;
    const time = Math.max(0, Math.round(Number(entry?.time) || 0));

    if (!firstEntryUrl) firstEntryUrl = url;
    if (!firstHtmlUrl && status >= 200 && status < 400 && isHtmlMime(contentType)) {
      firstHtmlUrl = url;
    }

    const candidate = {
      url,
      finalUrl,
      status,
      statusText,
      contentType,
      type: inferTypeFromContentType(contentType, "Link"),
      bodyText,
      time,
      sources: [],
      context: "",
    };

    const existing = capturedMap.get(url);
    if (!existing) {
      capturedMap.set(url, candidate);
    } else if (shouldReplaceEntry(existing, candidate)) {
      if (!candidate.bodyText && existing.bodyText) {
        candidate.bodyText = existing.bodyText;
      }
      capturedMap.set(url, candidate);
    }
  }

  let pageTitleUrl = null;
  if (Array.isArray(parsed?.log?.pages)) {
    for (const page of parsed.log.pages) {
      const candidateTitle = normalizeUrl(page?.title);
      if (candidateTitle) {
        pageTitleUrl = candidateTitle;
        break;
      }
    }
  }

  const seedUrl = firstHtmlUrl || pageTitleUrl || firstEntryUrl;
  if (!seedUrl) {
    throw new Error("No HTTP or HTTPS requests were found in this HAR file.");
  }

  const seedOrigin = new URL(seedUrl).origin;

  // Release raw parsed JSON reference early
  parsed = null;

  // Pass 2: Extract HTML/CSS references and document IDs for fragment checks
  const pageIdsByUrl = new Map();
  const uncapturedMap = new Map();
  const fragmentChecks = [];

  for (const item of capturedMap.values()) {
    if (!item.bodyText) continue;
    const baseUrl = item.finalUrl || item.url;

    if (isHtmlMime(item.contentType)) {
      const { ids, refs } = extractHtmlDocumentData(item.bodyText, baseUrl);
      pageIdsByUrl.set(item.url, ids);

      for (const ref of refs) {
        if (ref.fragment) {
          fragmentChecks.push({
            targetUrl: ref.url,
            fragment: ref.fragment,
            sourceUrl: item.url,
            context: ref.context,
          });
        }

        const capturedTarget = capturedMap.get(ref.url);
        if (capturedTarget) {
          if (ref.url !== item.url && !capturedTarget.sources.includes(item.url)) {
            capturedTarget.sources.push(item.url);
          }
          if (!capturedTarget.context && ref.context) {
            capturedTarget.context = ref.context;
          }
          continue;
        }

        const existingUncaptured = uncapturedMap.get(ref.url);
        if (existingUncaptured) {
          if (!existingUncaptured.sources.includes(item.url)) {
            existingUncaptured.sources.push(item.url);
          }
          if (!existingUncaptured.context && ref.context) {
            existingUncaptured.context = ref.context;
          }
        } else {
          const refOrigin = new URL(ref.url).origin;
          const isInternal = refOrigin === seedOrigin;
          uncapturedMap.set(ref.url, {
            url: ref.url,
            baseUrl: ref.url,
            finalUrl: null,
            status: null,
            statusLabel: "Uncaptured",
            category: "uncaptured",
            type: ref.type === "Link" && isInternal ? "Page" : ref.type,
            scope: isInternal ? "Internal" : "External",
            context: ref.context || "",
            sources: [item.url],
            time: 0,
            redirect: null,
            fragment: null,
            harCaptured: false,
          });
        }
      }
    } else if (isCssMime(item.contentType)) {
      const refs = extractCssUrls(item.bodyText, baseUrl);
      for (const ref of refs) {
        const capturedTarget = capturedMap.get(ref.url);
        if (capturedTarget) {
          if (ref.url !== item.url && !capturedTarget.sources.includes(item.url)) {
            capturedTarget.sources.push(item.url);
          }
          if (!capturedTarget.context && ref.context) {
            capturedTarget.context = ref.context;
          }
          continue;
        }

        const existingUncaptured = uncapturedMap.get(ref.url);
        if (existingUncaptured) {
          if (!existingUncaptured.sources.includes(item.url)) {
            existingUncaptured.sources.push(item.url);
          }
        } else {
          const refOrigin = new URL(ref.url).origin;
          const isInternal = refOrigin === seedOrigin;
          uncapturedMap.set(ref.url, {
            url: ref.url,
            baseUrl: ref.url,
            finalUrl: null,
            status: null,
            statusLabel: "Uncaptured",
            category: "uncaptured",
            type: ref.type,
            scope: isInternal ? "Internal" : "External",
            context: ref.context || "",
            sources: [item.url],
            time: 0,
            redirect: null,
            fragment: null,
            harCaptured: false,
          });
        }
      }
    }

    // Discard raw bodyText immediately after parsing
    item.bodyText = null;
  }

  // Build final records array
  const records = [];
  for (const item of capturedMap.values()) {
    const itemOrigin = new URL(item.url).origin;
    const isInternal = itemOrigin === seedOrigin;
    let category = "ok";
    if (item.status >= 400 || item.status === 0) {
      category = "error";
    } else if (item.status >= 300) {
      category = "redirect";
    }

    let redirect = null;
    if (category === "redirect" && item.finalUrl) {
      const downgrade = (() => {
        try {
          return new URL(item.url).protocol === "https:" && new URL(item.finalUrl).protocol === "http:";
        } catch {
          return false;
        }
      })();
      const classification =
        item.status === 301 || item.status === 308
          ? "permanent"
          : item.status === 302 || item.status === 303 || item.status === 307
            ? "temporary"
            : "other";
      redirect = {
        initialUrl: item.url,
        finalUrl: item.finalUrl,
        hops: [
          {
            url: item.url,
            status: item.status,
            durationMs: item.time,
            classification,
            downgrade: false,
            loop: false,
            truncated: false,
          },
          {
            url: item.finalUrl,
            status: null,
            durationMs: 0,
            classification: "final",
            downgrade,
            loop: false,
            truncated: false,
          },
        ],
        hopCount: 1,
        totalLatencyMs: item.time,
        primaryStatus: item.status,
        hasPermanent: classification === "permanent",
        hasTemporary: classification === "temporary",
        mixedContentDowngrade: downgrade,
        isLoop: false,
        kind: classification === "other" ? "redirect" : classification,
        chainIncomplete: false,
        limitationNote: "",
      };
    }

    records.push({
      url: item.url,
      baseUrl: item.url,
      finalUrl: item.finalUrl,
      status: item.status,
      statusLabel: formatHarStatusLabel(item.status, item.statusText),
      category,
      type: item.type,
      scope: isInternal ? "Internal" : "External",
      context: item.context || (item.url === seedUrl ? "HAR entry point" : ""),
      sources: item.sources,
      time: item.time,
      redirect,
      fragment: null,
      harCaptured: true,
    });
  }

  // Pass 3: Flag missing #fragment anchors in captured HTML pages
  const seenFragments = new Set();
  for (const check of fragmentChecks) {
    if (!check.fragment || check.fragment.toLowerCase() === "top") continue;
    const key = `${check.targetUrl}#${check.fragment}`;
    if (seenFragments.has(key)) continue;
    seenFragments.add(key);

    const ids = pageIdsByUrl.get(check.targetUrl);
    if (!ids || ids.has(check.fragment)) continue;

    const targetOrigin = new URL(check.targetUrl).origin;
    records.push({
      url: key,
      baseUrl: check.targetUrl,
      finalUrl: null,
      status: 200,
      statusLabel: "Broken Fragment",
      category: "anchor",
      type: "Anchor",
      scope: targetOrigin === seedOrigin ? "Internal" : "External",
      context: `Fragment #${check.fragment} not found in HTML`,
      sources: [check.sourceUrl],
      time: 0,
      redirect: null,
      fragment: {
        raw: check.fragment,
        decoded: check.fragment,
        status: "missing",
      },
      harCaptured: true,
    });
  }

  for (const item of uncapturedMap.values()) {
    records.push(item);
  }

  return {
    fileName,
    seedUrl,
    seedOrigin,
    records,
    pageIdsByUrl,
    capturedCount: capturedMap.size,
    uncapturedCount: uncapturedMap.size,
  };
}
