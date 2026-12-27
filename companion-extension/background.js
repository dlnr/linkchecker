const VERSION = "1.0.0";
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const ALLOWED_ORIGINS_KEY = "allowedPwaOrigins";
const PENDING_ORIGIN_KEY = "pendingTargetOrigin";
const DYNAMIC_SCRIPT_ID_PREFIX = "lc-bridge-origin-";

const DEFAULT_ALLOWED_ORIGINS = Object.freeze({
  "https://link-checker-pwa-nr.web.app": true,
  "https://link-checker-pwa-nr.firebaseapp.com": true,
  "http://localhost:5050": true,
  "http://127.0.0.1:5050": true,
});

const SAFE_RESPONSE_HEADERS = new Set([
  "content-type",
  "content-length",
  "location",
  "cache-control",
  "last-modified",
  "etag",
  "x-robots-tag",
  "content-language",
  "link",
]);

function normalizeOrigin(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function getSenderOrigin(sender) {
  if (typeof sender?.origin === "string") {
    const fromOrigin = normalizeOrigin(sender.origin);
    if (fromOrigin) return fromOrigin;
  }
  if (typeof sender?.url === "string") {
    return normalizeOrigin(sender.url);
  }
  return null;
}

async function getAllowedOrigins() {
  const stored = await chrome.storage.local.get(ALLOWED_ORIGINS_KEY);
  const map = stored[ALLOWED_ORIGINS_KEY];
  if (!map || typeof map !== "object") {
    return { ...DEFAULT_ALLOWED_ORIGINS };
  }
  return map;
}

async function setAllowedOrigins(map) {
  await chrome.storage.local.set({ [ALLOWED_ORIGINS_KEY]: map });
}

async function getGrantedOrigins() {
  try {
    const perms = await chrome.permissions.getAll();
    const list = Array.isArray(perms?.origins) ? perms.origins : [];
    return [...new Set(list.map((pattern) => pattern.replace(/\/\*$/, "")))].sort();
  } catch {
    return [];
  }
}

function extractSafeHeaders(responseHeaders) {
  const out = {};
  if (!responseHeaders) return out;
  for (const [name, value] of responseHeaders.entries()) {
    const lower = name.toLowerCase();
    if (SAFE_RESPONSE_HEADERS.has(lower)) {
      out[lower] = value;
    }
  }
  return out;
}

function isParseableContentType(contentType) {
  const ct = (contentType || "").toLowerCase();
  return (
    ct.includes("text/html") ||
    ct.includes("application/xhtml+xml") ||
    ct.includes("text/css")
  );
}

async function readLimitedText(response, maxBytes = MAX_BODY_BYTES) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      if (remaining <= 0) break;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (total >= maxBytes) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

async function updatePendingBadge(targetOrigin) {
  if (targetOrigin) {
    await chrome.storage.session.set({ [PENDING_ORIGIN_KEY]: targetOrigin });
    await chrome.action.setBadgeText({ text: "!" });
    await chrome.action.setBadgeBackgroundColor({ color: "#b45309" });
  } else {
    await chrome.storage.session.remove(PENDING_ORIGIN_KEY);
    await chrome.action.setBadgeText({ text: "" });
  }
}

async function dynamicScriptIdForOrigin(origin) {
  const encoded = btoa(origin).replace(/[^a-zA-Z0-9]/g, "");
  return `${DYNAMIC_SCRIPT_ID_PREFIX}${encoded.slice(0, 48)}`;
}

async function ensureContentScriptForOrigin(origin) {
  const id = await dynamicScriptIdForOrigin(origin);
  const pattern = `${origin}/*`;
  try {
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [id] });
    if (!existing.length) {
      await chrome.scripting.registerContentScripts([
        {
          id,
          matches: [pattern],
          js: ["content.js"],
          runAt: "document_idle",
          persistAcrossSessions: true,
        },
      ]);
    }
  } catch {
    // Origin may already be covered by static manifest matches
  }

  try {
    const tabs = await chrome.tabs.query({ url: pattern });
    for (const tab of tabs) {
      if (typeof tab.id !== "number") continue;
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ["content.js"],
        });
      } catch {
        // Ignore restricted or unloaded tabs
      }
    }
  } catch {
    // Ignore tabs query errors when permission is scoped narrowly
  }
}

async function broadcastStatusToTabs() {
  const [allowedOrigins, grantedOrigins] = await Promise.all([
    getAllowedOrigins(),
    getGrantedOrigins(),
  ]);

  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch {
    return;
  }

  for (const tab of tabs) {
    if (typeof tab.id !== "number") continue;
    const tabOrigin = normalizeOrigin(tab.url);
    const allowed = tabOrigin ? allowedOrigins[tabOrigin] === true : false;
    try {
      await chrome.tabs.sendMessage(tab.id, {
        type: "BRIDGE_STATUS_UPDATE",
        allowed,
        version: VERSION,
        grantedOrigins,
      });
    } catch {
      // Content script is not present in this tab
    }
  }
}

async function handleBridgeFetch(message, sender) {
  const senderOrigin = getSenderOrigin(sender);
  const allowedOrigins = await getAllowedOrigins();
  if (!senderOrigin || allowedOrigins[senderOrigin] !== true) {
    return {
      ok: false,
      errorCode: "ORIGIN_NOT_ALLOWED",
      error: "This PWA origin is not authorized in the Companion Extension.",
    };
  }

  let parsedTarget;
  try {
    parsedTarget = new URL(String(message.url || "").trim());
  } catch {
    return { ok: false, errorCode: "INVALID_URL", error: "Invalid target URL." };
  }

  if (parsedTarget.protocol !== "http:" && parsedTarget.protocol !== "https:") {
    return { ok: false, errorCode: "INVALID_URL", error: "Only HTTP and HTTPS URLs are supported." };
  }

  const targetOrigin = parsedTarget.origin;
  const targetUrl = parsedTarget.href;
  const hasPermission = await chrome.permissions.contains({ origins: [`${targetOrigin}/*`] });

  if (!hasPermission) {
    await updatePendingBadge(targetOrigin);
    return {
      ok: false,
      errorCode: "PERMISSION_REQUIRED",
      targetOrigin,
      error: `Authorize ${targetOrigin} in the Companion Extension popup.`,
    };
  }

  const rawTimeout = Number.parseInt(message.timeoutMs, 10);
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.min(30_000, Math.max(1000, rawTimeout)) : 12_000;
  const signal = AbortSignal.timeout(timeoutMs);

  try {
    const res = await fetch(targetUrl, {
      method: "GET",
      credentials: "include",
      redirect: "manual",
      cache: "no-store",
      signal,
    });

    // Direct 3xx response (status code readable)
    if (res.status >= 300 && res.status < 400) {
      const headers = extractSafeHeaders(res.headers);
      let redirectUrl = null;
      if (headers.location) {
        try {
          redirectUrl = new URL(headers.location, targetUrl).href;
        } catch {
          redirectUrl = headers.location;
        }
      }
      await res.body?.cancel?.().catch(() => {});
      return {
        ok: true,
        data: {
          url: targetUrl,
          status: res.status,
          statusText: res.statusText || "",
          headers,
          redirected: true,
          redirectUrl,
          finalUrl: redirectUrl,
          finalStatus: null,
          bodyText: null,
        },
      };
    }

    // Chromium opaqueredirect: follow once inside extension context to discover final URL/status/HTML
    if (res.type === "opaqueredirect") {
      try {
        const followed = await fetch(targetUrl, {
          method: "GET",
          credentials: "include",
          redirect: "follow",
          cache: "no-store",
          signal: AbortSignal.timeout(timeoutMs),
        });
        const headers = extractSafeHeaders(followed.headers);
        const finalUrl = followed.url && followed.url !== targetUrl ? followed.url : null;
        const canReadBody = followed.status > 0 && followed.status < 400 && isParseableContentType(headers["content-type"]);
        const bodyText = canReadBody ? await readLimitedText(followed) : null;
        if (!canReadBody) {
          await followed.body?.cancel?.().catch(() => {});
        }
        return {
          ok: true,
          data: {
            url: targetUrl,
            status: 302,
            statusText: "Redirect",
            headers,
            redirected: true,
            redirectUrl: finalUrl,
            finalUrl,
            finalStatus: followed.status || null,
            bodyText,
          },
        };
      } catch {
        return {
          ok: true,
          data: {
            url: targetUrl,
            status: 302,
            statusText: "Redirect",
            headers: {},
            redirected: true,
            redirectUrl: null,
            finalUrl: null,
            finalStatus: null,
            bodyText: null,
          },
        };
      }
    }

    // Standard readable response (200, 401, 403, 404, 500, etc.)
    const headers = extractSafeHeaders(res.headers);
    const canReadBody = res.status > 0 && res.status < 400 && isParseableContentType(headers["content-type"]);
    const bodyText = canReadBody ? await readLimitedText(res) : null;
    if (!canReadBody) {
      await res.body?.cancel?.().catch(() => {});
    }

    return {
      ok: true,
      data: {
        url: targetUrl,
        status: res.status,
        statusText: res.statusText || "",
        headers,
        redirected: false,
        redirectUrl: null,
        finalUrl: res.url || targetUrl,
        finalStatus: res.status,
        bodyText,
      },
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: "NETWORK_ERROR",
      error: err?.name === "TimeoutError" ? "Request timed out." : "Network request failed.",
    };
  }
}

async function handlePopupAction(message) {
  switch (message.type) {
    case "POPUP_GET_STATE": {
      const [allowedOrigins, grantedOrigins, sessionData] = await Promise.all([
        getAllowedOrigins(),
        getGrantedOrigins(),
        chrome.storage.session.get(PENDING_ORIGIN_KEY),
      ]);
      return {
        ok: true,
        version: VERSION,
        allowedOrigins,
        grantedOrigins,
        pendingTargetOrigin: sessionData[PENDING_ORIGIN_KEY] || null,
      };
    }

    case "POPUP_SET_ORIGIN": {
      const origin = normalizeOrigin(message.origin);
      if (!origin) return { ok: false, error: "Invalid origin." };
      const map = await getAllowedOrigins();
      if (message.remove) {
        delete map[origin];
      } else {
        map[origin] = Boolean(message.enabled);
      }
      await setAllowedOrigins(map);
      await broadcastStatusToTabs();
      return { ok: true, allowedOrigins: map };
    }

    case "POPUP_REGISTER_ORIGIN_SCRIPT": {
      const origin = normalizeOrigin(message.origin);
      if (!origin) return { ok: false, error: "Invalid origin." };
      await ensureContentScriptForOrigin(origin);
      await broadcastStatusToTabs();
      return { ok: true };
    }

    case "POPUP_CLEAR_PENDING": {
      await updatePendingBadge(null);
      return { ok: true };
    }

    case "POPUP_BROADCAST_STATUS": {
      const sessionData = await chrome.storage.session.get(PENDING_ORIGIN_KEY);
      const pending = sessionData[PENDING_ORIGIN_KEY];
      if (pending) {
        const hasPending = await chrome.permissions.contains({ origins: [`${pending}/*`] });
        if (hasPending) {
          await updatePendingBadge(null);
        }
      }
      await broadcastStatusToTabs();
      return { ok: true };
    }

    default:
      return { ok: false, error: "Unknown popup message." };
  }
}

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === "install") {
    const stored = await chrome.storage.local.get(ALLOWED_ORIGINS_KEY);
    if (!stored[ALLOWED_ORIGINS_KEY]) {
      await setAllowedOrigins({ ...DEFAULT_ALLOWED_ORIGINS });
    }
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;

  if (message.type === "BRIDGE_PING") {
    (async () => {
      try {
        const senderOrigin = getSenderOrigin(sender);
        const [allowedOrigins, grantedOrigins] = await Promise.all([
          getAllowedOrigins(),
          getGrantedOrigins(),
        ]);
        const allowed = senderOrigin ? allowedOrigins[senderOrigin] === true : false;
        sendResponse({ ok: true, allowed, version: VERSION, grantedOrigins });
      } catch {
        sendResponse({ ok: false, allowed: false, version: VERSION, grantedOrigins: [] });
      }
    })();
    return true;
  }

  if (message.type === "BRIDGE_FETCH") {
    (async () => {
      const result = await handleBridgeFetch(message, sender);
      sendResponse(result);
    })();
    return true;
  }

  if (typeof message.type === "string" && message.type.startsWith("POPUP_")) {
    (async () => {
      try {
        const result = await handlePopupAction(message);
        sendResponse(result);
      } catch {
        sendResponse({ ok: false, error: "Extension action failed." });
      }
    })();
    return true;
  }

  return false;
});
