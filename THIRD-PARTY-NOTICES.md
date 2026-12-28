# Third-Party Notices

DSH-X incorporates or adapts portions of the following third-party works. Each
third-party component and upstream-derived file remains governed by its
original license and retains all upstream copyright and permission notices;
they are **not** relicensed under MITNC-1.0.

---

## 1. Nexus
- **License**: MIT License
- **Copyright**: `Copyright (c) 2026 Nexus contributors`
- **Files in this repository**:
  - `src/startup-diagnosis.js` (startup diagnosis & compatibility parsing; full MIT header retained in file)
  - `src/wsl.js` (WSL transport implementation; full MIT header retained in file)
  - `src/wsl-scripts.js` (WSL helper script; full MIT header retained in file)
  - `test/fixtures/nexus-diagnosis-samples.json` (reference test fixtures & upstream file hashes)

## 2. Official DSH Desktop (Anywhere Labs)
- **Upstream**: https://github.com/anywhere-labs/dsh-desktop
- **License**: MIT License
- **Copyright**: `Copyright (c) 2026 Anywhere Labs`
- **Files in this repository**:
  - `shell/browser-guests.mjs` (adapted from `dsh-desktop-next/src/browser-guests.ts`)
  - `shell/preload-browser.cjs` (adapted from `dsh-desktop-next/src/preload-browser.ts` & `preload-app.cjs`)
  - `shell/file-drag.mjs` (semantics aligned with `dsh-desktop` file-drag handlers)

## 3. GHSaiMo/antigravity-mobile
- **Upstream**: https://github.com/GHSaiMo/antigravity-mobile
- **License**: MIT License
- **Files in this repository**:
  - `docs/cloudflare-worker/worker.js` (adapted from `scripts/cloudflare-worker/worker.js`; MIT notice retained in file)
  - `docs/cloudflare-worker/README.md` (architecture & domestic network adaptation reference)
  - `src/tunnel-cloudflare.js` (edge probing, DNS pollution detection, Fake-IP exemption, and log parsing concepts)

## 4. dsh-sidebar-browser, dsh-sidebar-browser-control & @yechayo/dsh-pick
- **Upstreams**:
  - `dsh-sidebar-browser` — https://www.npmjs.com/package/dsh-sidebar-browser (**MIT License**, `Copyright (c) 2026 The dsh-sidebar-browser authors`)
  - `dsh-sidebar-browser-control` — https://github.com/XUFENGCHINA/dsh-sidebar-browser-control (**MIT License**)
  - `@yechayo/dsh-pick` — (**MIT License**, `Copyright (c) 2026 yechayo`)
- **Files in this repository**:
  - `plugins/dsh-x-sidebar-browser/index.js` & `plugins/dsh-x-sidebar-browser/client.js` (host/client structure and element picker adaptation; upstream MIT notices retained in file headers and `plugins/dsh-x-sidebar-browser/LICENSE`)
  - `plugins/dsh-x-sidebar-browser/LICENSE` & `plugins/dsh-x-sidebar-browser/README.md`

## 5. Vercel Inc. (`vercel-labs/agent-browser`) via `zai-org/ZCode`
- **Upstream**: `vercel-labs/agent-browser` (`skills/agent-browser/`, `skills/electron/`), sourced via `zai-org/ZCode` (commit `3c5b227649371507ddc4eb46ac5133afe6db1cab`)
- **License**: Apache License 2.0 (`Apache-2.0`)
- **Copyright**: `Copyright 2025 Vercel Inc.`
- **Files in this repository**:
  - `src/packs/dsh-x-workbench/home/skills/agent-browser/` (verbatim copy; full `NOTICE.md` and `LICENSE-APACHE-2.0.txt` included in directory)
  - `src/packs/dsh-x-workbench/home/skills/electron/` (verbatim copy; full `NOTICE.md` and `LICENSE-APACHE-2.0.txt` included in directory)
- *Additional design/semantic references*: `src/remote.js`, `src/sessions.js`, `src/settings.js`, and `plugins/dsh-x-memory/` align with ZCode conventions as noted in their inline comments.

## 6. Lucide Icons v1.69.0 & Feather Icons
- **Upstreams**:
  - Lucide Icons v1.69.0 — https://lucide.dev (**ISC License**, `Copyright (c) 2026 Lucide Icons and Contributors`)
  - Feather Icons (subset of derived icons) — (**MIT License**, `Copyright (c) 2013-present Cole Bemis`)
- **Files in this repository**:
  - `scripts/icons/lucide-1.69.0/` (source SVGs with `@license lucide-static v1.69.0 - ISC` headers and full `LICENSE`)
  - `src/public/icons.svg` & `src/public/icons-LICENSE.txt` (generated sprite and full ISC + Feather MIT license text)

---

## 7. ZipZipPipe character designs (fan re-creations)
- **Character designs**: ZipZipPipe (Pixiv artwork 148186519)
- **Files in this repository**:
  - `src/public/mascot/style-amber-daisy.svg`
  - `src/public/mascot/style-star-cat.svg`
  - `src/public/mascot/style-snow-dragon.svg`
- **Attribution**: These unofficial fan re-creations were redrawn as vectors for non-commercial use. They were neither made nor endorsed by the artist.
- **Licence**: The artist has publicly stated that their images may be used for re-creation, but no standard licence was found. These three files are **NOT** covered by this repository’s MITNC-1.0 grant or by any other licence grant here. For any other use, especially commercial use, ask the artist for permission.

---

## Standard License Texts Referenced Above

### MIT License
```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### ISC License
```text
Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

### Apache License 2.0
See the complete text bundled at:
- `src/packs/dsh-x-workbench/home/skills/agent-browser/LICENSE-APACHE-2.0.txt`
- `src/packs/dsh-x-workbench/home/skills/electron/LICENSE-APACHE-2.0.txt`
