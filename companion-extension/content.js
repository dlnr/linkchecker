(() => {
  if (window.__linkCheckerBridgeLoaded) return;
  window.__linkCheckerBridgeLoaded = true;

  const CHANNEL = "link-checker-companion-v1";

  function postToPwa(payload) {
    window.postMessage(
      {
        ...payload,
        channel: CHANNEL,
        direction: "ext-to-pwa",
      },
      window.location.origin
    );
  }

  window.addEventListener("message", async (event) => {
    if (event.source !== window) return;
    if (event.origin !== window.location.origin) return;

    const data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.channel !== CHANNEL || data.direction !== "pwa-to-ext") return;

    if (data.type === "PING") {
      try {
        const res = await chrome.runtime.sendMessage({ type: "BRIDGE_PING" });
        postToPwa({
          type: "PONG",
          requestId: data.requestId,
          allowed: Boolean(res?.allowed),
          version: res?.version || null,
          grantedOrigins: Array.isArray(res?.grantedOrigins) ? res.grantedOrigins : [],
        });
      } catch {
        postToPwa({
          type: "PONG",
          requestId: data.requestId,
          allowed: false,
          version: null,
          grantedOrigins: [],
        });
      }
      return;
    }

    if (data.type === "FETCH") {
      try {
        const res = await chrome.runtime.sendMessage({
          type: "BRIDGE_FETCH",
          url: data.url,
          timeoutMs: data.timeoutMs,
        });
        postToPwa({
          type: "FETCH_RESULT",
          requestId: data.requestId,
          ok: Boolean(res?.ok),
          data: res?.data || null,
          errorCode: res?.errorCode || null,
          error: res?.error || null,
          targetOrigin: res?.targetOrigin || null,
        });
      } catch {
        postToPwa({
          type: "FETCH_RESULT",
          requestId: data.requestId,
          ok: false,
          data: null,
          errorCode: "BRIDGE_ERROR",
          error: "Companion extension background service was unavailable.",
        });
      }
    }
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== "BRIDGE_STATUS_UPDATE") return;
    postToPwa({
      type: "STATUS_UPDATE",
      allowed: Boolean(message.allowed),
      version: message.version || null,
      grantedOrigins: Array.isArray(message.grantedOrigins) ? message.grantedOrigins : [],
    });
  });
})();
