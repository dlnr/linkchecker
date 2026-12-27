# Link Checker Companion Bridge (Manifest V3)

A minimal, privacy-first Chrome/Edge extension that lets the Link Checker PWA reuse your active logged-in browser session (staging environments, Basic Auth, SSO, intranets) without sending cookies or tokens to any remote server.

## Load as an Unpacked Extension (Chrome / Edge)

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode** in the top-right corner.
3. Click **Load unpacked**.
4. Select this `companion-extension/` folder.
5. Open the Link Checker PWA — the toolbar pill will switch from **Direct Browser** to **Extension Bridge Connected**.
6. Click the extension toolbar icon to authorize specific target domains (e.g. `https://staging.example.com`) or toggle which PWA origins are allowed to talk to the extension.

## Permissions Rationale

- `activeTab`: Lets you quickly approve the currently active tab when opening the popup.
- `storage`: Persists your list of allowed PWA origins locally inside the browser.
- `scripting`: Injects the lightweight `postMessage` bridge only on custom PWA origins you explicitly add.
- `optional_host_permissions` (`https://*/*`, `http://*/*`): No host access is granted at install time. Access to a target site is requested only when you explicitly click **Authorize** in the extension popup.

## Security & Privacy Guarantees

- All `window.postMessage` traffic validates `event.source === window`, exact `event.origin`, channel, and direction. Messages are always posted to the exact `window.location.origin` (never `"*"`).
- `Cookie`, `Authorization`, and `Set-Cookie` headers are never read, forwarded, persisted, or logged.
- Only safe response headers (`content-type`, `content-length`, `location`, `cache-control`, `last-modified`, `etag`, `x-robots-tag`, `content-language`, `link`) are returned to the PWA.
- Target requests run with `credentials: "include"` and `redirect: "manual"` so authenticated sessions work naturally and `301`/`302`/`401`/`403`/`404` responses are accurately reported.
