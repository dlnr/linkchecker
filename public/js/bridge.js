const CHANNEL = "link-checker-companion-v1";
const BRIDGE_PREF_KEY = "link-checker:bridge-enabled";

function loadPref() {
  try {
    const raw = localStorage.getItem(BRIDGE_PREF_KEY);
    return raw === null ? true : raw === "true";
  } catch {
    return true;
  }
}

function savePref(enabled) {
  try {
    localStorage.setItem(BRIDGE_PREF_KEY, enabled ? "true" : "false");
  } catch {
    // Ignore storage quota / private mode failures
  }
}

let requestSeq = 1;
function nextRequestId() {
  if (typeof crypto?.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${requestSeq++}`;
}

const state = {
  installed: false,
  allowed: false,
  connected: false,
  enabled: loadPref(),
  version: null,
  grantedOrigins: [],
};

const pending = new Map();
let initialized = false;
let stateListener = null;

function getState() {
  return {
    ...state,
    grantedOrigins: [...state.grantedOrigins],
    active: Boolean(state.connected && state.allowed && state.enabled),
  };
}

function notify() {
  stateListener?.(getState());
}

function applyStatusPayload(payload) {
  const allowed = Boolean(payload?.allowed);
  const grantedOrigins = Array.isArray(payload?.grantedOrigins)
    ? payload.grantedOrigins.filter((o) => typeof o === "string")
    : [];
  const version = typeof payload?.version === "string" ? payload.version : state.version;

  state.installed = true;
  state.allowed = allowed;
  state.connected = allowed;
  state.version = version;
  state.grantedOrigins = grantedOrigins;
  notify();
}

function handleWindowMessage(event) {
  if (event.source !== window) return;
  if (event.origin !== window.location.origin) return;

  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.channel !== CHANNEL || data.direction !== "ext-to-pwa") return;

  if (data.type === "STATUS_UPDATE") {
    applyStatusPayload(data);
    return;
  }

  if (data.type === "PONG" || data.type === "FETCH_RESULT") {
    const entry = data.requestId ? pending.get(data.requestId) : null;
    if (!entry) return;
    pending.delete(data.requestId);
    entry.cleanup();
    entry.resolve(data);
  }
}

function postToExtension(payload) {
  window.postMessage(
    {
      ...payload,
      channel: CHANNEL,
      direction: "pwa-to-ext",
    },
    window.location.origin
  );
}

function probe(timeoutMs = 500) {
  return new Promise((resolve) => {
    const requestId = nextRequestId();
    const timer = setTimeout(() => {
      pending.delete(requestId);
      state.connected = false;
      state.allowed = false;
      notify();
      resolve(getState());
    }, timeoutMs);

    pending.set(requestId, {
      cleanup() {
        clearTimeout(timer);
      },
      resolve(msg) {
        applyStatusPayload(msg);
        resolve(getState());
      },
    });

    postToExtension({ type: "PING", requestId });
  });
}

function init(listener) {
  stateListener = typeof listener === "function" ? listener : null;
  if (!initialized) {
    window.addEventListener("message", handleWindowMessage);
    initialized = true;
  }
  notify();
  return probe();
}

function isActive() {
  return Boolean(state.connected && state.allowed && state.enabled);
}

function setEnabled(enabled) {
  const next = Boolean(enabled);
  state.enabled = next;
  savePref(next);
  notify();
  return getState();
}

function fetchUrl(url, { timeoutMs = 12_000, signal } = {}) {
  if (!isActive()) {
    return Promise.resolve({ ok: false, errorCode: "BRIDGE_DISCONNECTED" });
  }
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, errorCode: "ABORTED" });
  }

  return new Promise((resolve) => {
    const requestId = nextRequestId();
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      pending.delete(requestId);
      cleanup();
      resolve(result);
    };

    const onAbort = () => {
      finish({ ok: false, errorCode: "ABORTED" });
    };

    const timer = setTimeout(() => {
      finish({ ok: false, errorCode: "TIMEOUT", error: "Extension bridge request timed out." });
    }, timeoutMs + 1500);

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    pending.set(requestId, {
      cleanup,
      resolve(msg) {
        if (settled) return;
        settled = true;
        cleanup();
        if (msg.errorCode === "ORIGIN_NOT_ALLOWED") {
          state.allowed = false;
          state.connected = false;
          notify();
        }
        resolve({
          ok: Boolean(msg.ok),
          data: msg.data || null,
          errorCode: msg.errorCode || null,
          error: msg.error || null,
          targetOrigin: msg.targetOrigin || null,
        });
      },
    });

    postToExtension({ type: "FETCH", requestId, url, timeoutMs });
  });
}

export const bridge = Object.freeze({
  init,
  probe,
  getState,
  isActive,
  setEnabled,
  fetchUrl,
});
