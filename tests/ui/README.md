# Explorer browser checks

## Bookmarkable folders (issue #8)

Run `bun run test:ui` and open **http://127.0.0.1:5187/tests/ui/folderChecks.html**. Click **Run folder checks**, keep the page visible, and wait for the final PASS/FAIL heading. Progress, timings and list-call counts appear above the fixture. Rerun with the same button. Restart the server after source edits: this is a built preview, not HMR.

The root of this isolated preview runs the real `main.tsx` dispatcher. Only its normal App module is replaced: the test shell mounts the production `VaultGate`, `ConnectionsView` and `Explorer`, without transfer startup or persistent storage. Each document seeds one synthetic profile in its own in-memory database. Only vault status/unlock/list RPCs are canned. No worker decrypts keys; no calls reach an S3 endpoint. The Markdown check uses one fixed local sample response. Service worker registration is denied by the preview server.

The timed scenario alternates root/child twelve times after both are warm, at 390px. Each response stamps its 40 file names with a new call ID: even if cached rows appear immediately, the clock stops only after a **fresh visible** result. p95 is nearest-rank; polling resolution is 12ms. Times include client listing/cache/render work, not real storage latency, cold start or pixel presentation. Compare runs on the same device.

Independent browsing contexts are same-origin iframes, not simulated router objects. The runner checks native link semantics without opening popups. For trusted keyboard/new-tab behavior, open [the synthetic root](http://127.0.0.1:5187/#/folder/00000000-0000-4000-8000-000000000001/), enter any nonempty dummy text (never a real password), and unlock. Tab to **Open child folder in new tab** and press Enter. The original should remain at the root and the new tab should unlock into `child/`. Ctrl/Cmd-click a breadcrumb or use the browser's Copy Link command to exercise the browser's own link UI.

## Existing Explorer suite

From the repository root run `bun run test:ui`, then open **http://127.0.0.1:5187/tests/ui/checks.html** and choose **Run local fixture checks**. Reload that page to run it again. For manual pointer or keyboard checks use **/tests/ui/index.html** on the same origin. Stop the server with Ctrl-C.

This separate Vite build has no S3 proxy. It renders the actual Explorer, editor, PDF.js, transfer drawer and an in-memory PGlite database. The vault returns canned fixture responses. Retry records task keys rather than contacting a worker or resuming a download. The annotated PDF is generated sample content; the checks follow its internal destination only.

## Transfer coordination

Open **http://127.0.0.1:5187/tests/ui/coordination.html** and select **Run coordination checks**. The heading and page title report RUNNING, PASS, or FAIL; the log identifies each assertion. The button has a 90-second overall deadline. Each run creates two separate same-origin iframe browsing contexts and a randomly named IndexedDB PGlite worker database (`galiot-ui-coordination-*`), never the application vault or database. Fixture databases can be removed using the browser's site-data controls for this loopback origin.

The contexts use the real transfer manager, BroadcastChannel control, Web Locks, PGlite worker client, database migrations and persistent task rows. The vault signing port and transfer worker are mocked: the synthetic worker holds the real per-task lock and emits slow progress or pause/cancel events but performs no S3 requests, file writes, signing, or actual byte transfer. Therefore these checks do not validate transfer-worker transport, staging, or real vault integration. They assert progress and the owner lock across B's initialization, cross-context pause and cancel persisted in both contexts, competing resume requests starting exactly one attempt, and owner-loss recovery with and without a database leader change. Isolated iframes provide separate browsing contexts, not separate browser processes; these are not a substitute for manual two-tab or multi-process testing. Run this fixture only on its loopback preview origin, not alongside an application on the same origin.

## Explorer scenarios

The fixed scenarios use component DOM events, the browser's actual layout/hit tests and selection API. They cover 390/920/1440 px, selection, shortcuts, density, preview reflow, resize limits, modal focus, text/binary/PDF routing, PDF text/link geometry and aggregate retry. In the pointer scenario only the hardware capture call is stubbed: a DOM-generated pointer has no physical capture session. Image scenarios serve synthetic JPEG/SVG/corrupt bodies through the production media response policy with generic S3 metadata and an attachment disposition. They check decoding and the download fallback in the real pane, late-grant cleanup on close, and button/arrow navigation through filtered results. No system clipboard, real S3 operation or OS drag is part of these checks. No test assets are included in the normal app build.
