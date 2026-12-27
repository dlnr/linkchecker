const pendingSection = document.getElementById("pending-section");
const pendingText = document.getElementById("pending-text");
const pendingGrantBtn = document.getElementById("pending-grant-btn");

const currentTabToggleRow = document.getElementById("current-tab-toggle-row");
const currentTabAllowed = document.getElementById("current-tab-allowed");
const currentTabOriginEl = document.getElementById("current-tab-origin");
const pwaOriginsList = document.getElementById("pwa-origins-list");
const addPwaOriginForm = document.getElementById("add-pwa-origin-form");
const newPwaOriginInput = document.getElementById("new-pwa-origin");

const authorizeTabTargetBtn = document.getElementById("authorize-tab-target-btn");
const grantedOriginsList = document.getElementById("granted-origins-list");
const addTargetOriginForm = document.getElementById("add-target-origin-form");
const newTargetOriginInput = document.getElementById("new-target-origin");

const feedbackEl = document.getElementById("popup-feedback");

let currentTabOrigin = null;
let pendingTargetOrigin = null;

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

function setFeedback(text) {
  feedbackEl.textContent = text;
}

async function refreshState() {
  const [state, tabs] = await Promise.all([
    chrome.runtime.sendMessage({ type: "POPUP_GET_STATE" }),
    chrome.tabs.query({ active: true, currentWindow: true }),
  ]);

  const activeTab = tabs[0];
  currentTabOrigin = normalizeOrigin(activeTab?.url);
  const allowedOrigins = state?.allowedOrigins || {};
  const grantedOrigins = Array.isArray(state?.grantedOrigins) ? state.grantedOrigins : [];
  pendingTargetOrigin = state?.pendingTargetOrigin || null;

  // Pending target authorization banner
  if (pendingTargetOrigin && !grantedOrigins.includes(pendingTargetOrigin)) {
    pendingSection.hidden = false;
    pendingText.textContent = `Allow fetching ${pendingTargetOrigin} with your browser session?`;
    pendingGrantBtn.textContent = `Authorize ${pendingTargetOrigin}`;
  } else {
    pendingSection.hidden = true;
    pendingTargetOrigin = null;
  }

  // Current tab origin quick toggle
  if (currentTabOrigin) {
    currentTabToggleRow.hidden = false;
    currentTabOriginEl.textContent = currentTabOrigin;
    currentTabAllowed.checked = allowedOrigins[currentTabOrigin] === true;

    const alreadyGranted = grantedOrigins.includes(currentTabOrigin);
    authorizeTabTargetBtn.hidden = alreadyGranted;
    authorizeTabTargetBtn.textContent = `Authorize ${currentTabOrigin}`;
  } else {
    currentTabToggleRow.hidden = true;
    authorizeTabTargetBtn.hidden = true;
  }

  // Allowed PWA origins list
  pwaOriginsList.innerHTML = "";
  const originEntries = Object.entries(allowedOrigins).sort(([a], [b]) => a.localeCompare(b));
  if (!originEntries.length) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "No PWA origins configured.";
    pwaOriginsList.append(li);
  } else {
    for (const [origin, enabled] of originEntries) {
      const li = document.createElement("li");
      const label = document.createElement("label");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = Boolean(enabled);
      checkbox.addEventListener("change", async () => {
        await chrome.runtime.sendMessage({
          type: "POPUP_SET_ORIGIN",
          origin,
          enabled: checkbox.checked,
        });
        setFeedback(`${origin} ${checkbox.checked ? "enabled" : "disabled"}.`);
        await refreshState();
      });

      const code = document.createElement("code");
      code.textContent = origin;
      code.title = origin;
      label.append(checkbox, code);

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "icon-btn";
      removeBtn.setAttribute("aria-label", `Remove ${origin}`);
      removeBtn.textContent = "✕";
      removeBtn.addEventListener("click", async () => {
        await chrome.runtime.sendMessage({
          type: "POPUP_SET_ORIGIN",
          origin,
          remove: true,
        });
        setFeedback(`Removed ${origin}.`);
        await refreshState();
      });

      li.append(label, removeBtn);
      pwaOriginsList.append(li);
    }
  }

  // Granted target domains list
  grantedOriginsList.innerHTML = "";
  if (!grantedOrigins.length) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "No target domains authorized yet.";
    grantedOriginsList.append(li);
  } else {
    for (const origin of grantedOrigins) {
      const li = document.createElement("li");
      const code = document.createElement("code");
      code.textContent = origin;
      code.title = origin;

      const revokeBtn = document.createElement("button");
      revokeBtn.type = "button";
      revokeBtn.textContent = "Revoke";
      revokeBtn.addEventListener("click", async () => {
        await chrome.permissions.remove({ origins: [`${origin}/*`] });
        await chrome.runtime.sendMessage({ type: "POPUP_BROADCAST_STATUS" });
        setFeedback(`Revoked ${origin}.`);
        await refreshState();
      });

      li.append(code, revokeBtn);
      grantedOriginsList.append(li);
    }
  }
}

// CRITICAL MV3 gesture rule: call chrome.permissions.request() before any await.
async function requestAndNotify(origin, registerAsPwa = false) {
  const permissionRequest = chrome.permissions.request({ origins: [`${origin}/*`] });
  const granted = await permissionRequest;
  if (!granted) {
    setFeedback(`Permission denied for ${origin}.`);
    return false;
  }

  if (registerAsPwa) {
    await chrome.runtime.sendMessage({ type: "POPUP_SET_ORIGIN", origin, enabled: true });
    await chrome.runtime.sendMessage({ type: "POPUP_REGISTER_ORIGIN_SCRIPT", origin });
  } else {
    await chrome.runtime.sendMessage({ type: "POPUP_BROADCAST_STATUS" });
  }
  setFeedback(`Authorized ${origin}.`);
  await refreshState();
  return true;
}

pendingGrantBtn.addEventListener("click", () => {
  if (!pendingTargetOrigin) return;
  const origin = pendingTargetOrigin;
  requestAndNotify(origin, false);
});

authorizeTabTargetBtn.addEventListener("click", () => {
  if (!currentTabOrigin) return;
  requestAndNotify(currentTabOrigin, false);
});

currentTabAllowed.addEventListener("change", () => {
  if (!currentTabOrigin) return;
  const origin = currentTabOrigin;
  const checked = currentTabAllowed.checked;

  if (checked) {
    // Request host permission synchronously before any await so custom PWA origins can receive content.js
    const permissionRequest = chrome.permissions.request({ origins: [`${origin}/*`] });
    (async () => {
      await chrome.runtime.sendMessage({ type: "POPUP_SET_ORIGIN", origin, enabled: true });
      const granted = await permissionRequest;
      if (granted) {
        await chrome.runtime.sendMessage({ type: "POPUP_REGISTER_ORIGIN_SCRIPT", origin });
      }
      setFeedback(`Allowed ${origin}.`);
      await refreshState();
    })();
  } else {
    (async () => {
      await chrome.runtime.sendMessage({ type: "POPUP_SET_ORIGIN", origin, enabled: false });
      setFeedback(`Disabled ${origin}.`);
      await refreshState();
    })();
  }
});

addPwaOriginForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const origin = normalizeOrigin(newPwaOriginInput.value);
  if (!origin) {
    setFeedback("Enter a valid http:// or https:// origin.");
    return;
  }
  // Invoke permissions.request synchronously inside submit gesture before any await
  const permissionRequest = chrome.permissions.request({ origins: [`${origin}/*`] });
  (async () => {
    await chrome.runtime.sendMessage({ type: "POPUP_SET_ORIGIN", origin, enabled: true });
    const granted = await permissionRequest;
    if (granted) {
      await chrome.runtime.sendMessage({ type: "POPUP_REGISTER_ORIGIN_SCRIPT", origin });
    }
    newPwaOriginInput.value = "";
    setFeedback(`Added PWA origin ${origin}.`);
    await refreshState();
  })();
});

addTargetOriginForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const origin = normalizeOrigin(newTargetOriginInput.value);
  if (!origin) {
    setFeedback("Enter a valid http:// or https:// origin.");
    return;
  }
  const req = requestAndNotify(origin, false);
  (async () => {
    const granted = await req;
    if (granted) newTargetOriginInput.value = "";
  })();
});

refreshState().catch(() => {
  setFeedback("Could not read extension state.");
});
