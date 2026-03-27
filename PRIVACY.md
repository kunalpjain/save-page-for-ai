# Privacy Policy — Save Page for AI

**Last updated:** 2026-03-26

## What this extension does

Save Page for AI is a Chrome extension that archives web pages (HTML, images, and linked pages) to a folder on your local machine so you can use them as context for AI assistants such as Claude.

## Data collection

**This extension does not collect, transmit, or store any data on any server.**

All processing happens locally on your device:

- The extension reads the HTML of the active browser tab you are currently viewing.
- It downloads images and linked pages from the web directly to your local `~/Downloads` folder.
- Your preferences (crawl depth, same-domain toggle, etc.) are stored locally in Chrome's storage on your device only.

## Permissions used

| Permission | Why it is needed |
|---|---|
| `activeTab` / `tabs` | Read the current tab's URL and title to name the archive folder |
| `scripting` | Read the rendered DOM of the active tab (required to handle authenticated/SSO-protected pages) |
| `downloads` | Save the archived HTML and images to your local disk |
| `storage` | Remember your preferences between sessions |
| `offscreen` | Parse fetched HTML using browser DOM APIs (unavailable in service workers) |
| `host_permissions: <all_urls>` | Fetch images and linked pages from any domain you choose to archive |

## No third-party sharing

No data is shared with the extension developer, with third parties, or with any external service. The extension does not include analytics, crash reporting, or any form of telemetry.

## Contact

Questions or concerns: open an issue at https://github.com/kunalpjain/save-page-for-ai
