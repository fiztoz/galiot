# Explorer browser checks

## Bookmarkable folders (issue #8)

Run `bun run test:ui` and open **http://127.0.0.1:5187/tests/ui/folderChecks.html**. Click **Run folder checks**, keep the page visible and focused, and wait for the final PASS/FAIL heading. Progress, timings and list-call counts appear above the fixture. The paging scenario waits for two real five-second delays and checks for no automatic retry after failure, then exercises Pause, manual retry and persistence across reload. Rerun with the same button. Restart the server after source edits: this is a built preview, not HMR.

The root of this isolated preview runs the real `main.tsx` dispatcher. Only its normal App module is replaced: the test shell mounts the production `VaultGate`, `ConnectionsView` and `Explorer`, without transfer startup or persistent storage. Each document seeds one synthetic profile in its own in-memory database. Only vault status/unlock/list RPCs are canned. No worker decrypts keys; no calls reach an S3 endpoint. The Markdown check uses one fixed local sample response. Service worker registration is denied by the preview server.

The timed scenario alternates root/child twelve times after both are warm, at 390px. Each response stamps its 40 file names with a new call ID: even if cached rows appear immediately, the clock stops only after a **fresh visible** result. p95 is nearest-rank; polling resolution is 12ms. Times include client listing/cache/render work, not real storage latency, cold start or pixel presentation. Compare runs on the same device.

Independent browsing contexts are same-origin iframes, not simulated router objects. The runner checks native link semantics without opening popups. For trusted keyboard/new-tab behavior, open [the synthetic root](http://127.0.0.1:5187/#/folder/00000000-0000-4000-8000-000000000001/), enter any nonempty dummy text (never a real password), and unlock. Tab to **Open child folder in new tab** and press Enter. The original should remain at the root and the new tab should unlock into `child/`. Ctrl/Cmd-click a breadcrumb or use the browser's Copy Link command to exercise the browser's own link UI.

## Listing latency and peer responsiveness benchmark

From the repository root, run the fixture locally on a dedicated loopback origin:

```sh
bun ./node_modules/vite/bin/vite.js build --config tests/ui/vite.config.ts --outDir dist/listing-ui --emptyOutDir=false
node ./node_modules/vite/bin/vite.js preview --config tests/ui/vite.config.ts --outDir dist/listing-ui --port 5188
```

Open **http://127.0.0.1:5188/tests/ui/listingBench.html** in a foreground browser viewport (at least 640 × 600) and leave it untouched. It auto-starts, reports its stage in the status heading, then shows sample and summary headings; scroll down after it finishes if needed. Reload to repeat; stop the preview with Ctrl-C. Each verified sample appears immediately. A four-minute watchdog bounds initialization, each warm-up, and each measured refresh separately, so a slow first size does not consume the second size’s budget. The watchdog is not a performance target. No popups, credentials or real S3 requests are involved. Each reload creates a new fixture-only IndexedDB (`galiot-ui-coordination-listing-*`); clear site data for this dedicated origin if desired.

The fixture sets manual paging for the duration of the benchmark and restores the previous preference when finished. For each size, an unmeasured warm-up loads the whole folder through Explorer; then three refreshes replace that prefix. Per-run data and medians/ranges are shown for two timings:

- **Refresh → first fresh visible row:** A scripted click invokes Explorer’s real Refresh handler. The clock stops at the first geometrically visible DOM row of the new generation (not at paint or at a cached row), before cache verification or paging.
- **Refresh → full folder available:** The same click starts this clock; it stops when Explorer shows the full loaded count and no longer offers **Load more objects**. A 1,000-object folder needs no extra clicks. A 5,000-object folder needs four scripted clicks, and the elapsed time includes the 200 ms idle check, first-window probe drain, intermediate cache verification, and readiness polling (16 ms interval). Final cache verification happens after the timestamp. Do not compare the scripted multi-click total as if it were a single-click full-list time.

Every refresh starts with the previous generation mounted and resets to the first 1,000 fresh rows, without mixed mounted rows. For 5,000 objects the harness checks that only one request has happened at the first render and after the short idle wait in manual mode. This is not an auto-load timing check; the focused folder checks above exercise the real five-second delay. The synthetic vault boundary requires 1,000-key pages, exact continuation offsets and one new request per **Load more objects** click (one/five total requests). At each page boundary the peer checks the cache count, exact cumulative key/name set and final loaded key. The real listing cache writes, live queries and virtualized UI still run; the fixture excludes real signing, S3 latency, cold startup and compositor latency.

The same-origin peer iframe shares the synthetic profile and persistent PGlite DB with the primary document. It measures a 50 ms timer heartbeat and a small indexed profile query through the shared worker client, with one outstanding probe at most. The idle baseline runs for 600 ms; each concurrent window spans only the refresh click through first fresh visible row, and a pending probe is drained and labeled late if necessary. Load-more clicks and cache verification are outside the peer timing window. The displayed longest heartbeat gap includes start/end boundaries; busy ticks count skipped probe slots. A short run can have few or zero probes. This measures contention with one reader and one listing, not independent-process responsiveness, background throttling, concurrent listings or separate tabs. Compare samples in the same browser/device and foreground state.

For an **engine-only** baseline, run `bun scripts/benchListingCache.ts`. It times production `replaceListing` inside Bun with in-memory PGlite, one warm-up plus five full replacements per size, and verifies row counts and generation after each commit. It does not measure browser-visible rows, IDB, or peer responsiveness.

## Existing Explorer suite

From the repository root run `bun run test:ui`, then open **http://127.0.0.1:5187/tests/ui/checks.html** and choose **Run local fixture checks**. Reload that page to run it again. For manual pointer or keyboard checks use **/tests/ui/index.html** on the same origin. Stop the server with Ctrl-C.

This separate Vite build has no S3 proxy. It renders the actual Explorer, editor, PDF.js, transfer drawer and an in-memory PGlite database. The vault returns canned fixture responses. Retry records task keys rather than contacting a worker or resuming a download. The annotated PDF is generated sample content; the checks follow its internal destination only.

## Transfer coordination

Open **http://127.0.0.1:5187/tests/ui/coordination.html** and select **Run coordination checks**. The heading and page title report RUNNING, PASS, or FAIL; the log identifies each assertion. The button has a 90-second overall deadline. Each run creates two separate same-origin iframe browsing contexts and a randomly named IndexedDB PGlite worker database (`galiot-ui-coordination-*`), never the application vault or database. Fixture databases can be removed using the browser's site-data controls for this loopback origin.

The contexts use the real transfer manager, BroadcastChannel control, Web Locks, PGlite worker client, database migrations and persistent task rows. The vault signing port and transfer worker are mocked: the synthetic worker holds the real per-task lock and emits slow progress or pause/cancel events but performs no S3 requests, file writes, signing, or actual byte transfer. Therefore these checks do not validate transfer-worker transport, staging, or real vault integration. They assert progress and the owner lock across B's initialization, cross-context pause and cancel persisted in both contexts, competing resume requests starting exactly one attempt, and owner-loss recovery with and without a database leader change. Isolated iframes provide separate browsing contexts, not separate browser processes; these are not a substitute for manual two-tab or multi-process testing. Run this fixture only on its loopback preview origin, not alongside an application on the same origin.

## Explorer scenarios

The fixed scenarios use component DOM events, the browser's actual layout/hit tests and selection API. They cover 390/920/1440 px, selection, shortcuts, density, preview reflow, resize limits, modal focus, text/binary/PDF routing, PDF text/link geometry and aggregate retry. In the pointer scenario only the hardware capture call is stubbed: a DOM-generated pointer has no physical capture session. Image scenarios serve synthetic JPEG/SVG/corrupt bodies through the production media response policy with generic S3 metadata and an attachment disposition. They check decoding and the download fallback in the real pane, late-grant cleanup on close, and button/arrow navigation through filtered results. No system clipboard, real S3 operation or OS drag is part of these checks. No test assets are included in the normal app build.
