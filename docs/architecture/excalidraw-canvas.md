# Excalidraw as a Native Canvas Surface — Viability Assessment

Status: exploration. Dependency and API claims verified by installation and measurement; a
compile-and-test-verified spike of the grab→chat seam is on this branch. The canvas panel
itself is not built.

Goal: embed Excalidraw natively in T3 Code so a user can select ("grab") canvas elements and
discuss them with the model, the way picked DOM elements work today in the preview browser.

Hard constraint driving this document: **it must work for remote environments.** The reference
setup is a T3 server running on a headless/WSL host, driven from a browser on another machine.
Anything that only works in the Electron desktop app is a non-answer.

## Verdict

Viable, and materially _easier_ than the existing browser-element feature — because Excalidraw
would be a first-party, same-origin React component rather than a foreign web page.

The decisive point is that the feature the user wants to copy **does not work in their setup
today**, and the reason it doesn't is the exact reason Excalidraw will.

## Finding 1 — the browser connection is desktop-only

`apps/web/src/components/preview/PreviewAutomationHosts.tsx:248`:

```ts
if (!isElectron || !previewBridge?.automation) return null;
```

`previewBridge` (`apps/web/src/components/preview/previewBridge.ts`) is documented as
"`null` on the web build where there's no Electron host."

The element picker is bound to the same boundary. It is implemented in
`apps/desktop/src/preview/PickPreload.ts` on top of `react-grab/primitives`, and
`react-grab` is a dependency of `apps/desktop` only. That boundary is deliberate and
enforced by a test — `apps/web/src/reactGrabBoundary.test.ts` asserts `apps/web` must not
depend on `react-grab`. `apps/desktop/src/preview/WebviewPreferences.ts` explains why: the
picker needs `contextIsolation=no` on an Electron `<webview>` so bippy can read the page's
React DevTools hook.

None of that is available to a browser tab talking to a remote server. A regular page cannot
script a cross-origin iframe, and there is no `executeJavaScript`.

**Consequence:** in the remote/browser workflow, browser element-grab is unavailable. Adding
Excalidraw is not "another instance of an existing capability" — for this setup it is the
_first_ instance of it.

## Finding 2 — "grab and chat" is much simpler than it looks

Reading the send path, element context never reaches the model as a tool, an attachment
protocol, or a structured message part. It is **plain text appended to the user's prompt**.

`apps/web/src/lib/elementContext.ts`:

- `normalizeElementContextSelection()` clamps a raw pick into a JSON-serializable
  `ElementContextSelection` (truncating html/styles to 4000 chars so drafts don't blow out
  `localStorage`).
- Drafts live in `composerDraftStore.ts` as `ElementContextDraft[]`, persisted per thread.
- `buildElementContextBlock()` / `appendElementContextsToPrompt()` emit a trailing
  `<element_context>…</element_context>` block onto the outgoing message.
- `extractTrailingElementContexts()` strips it back off for transcript rendering, so the user
  sees chips instead of the raw block.

`lib/previewAnnotation.ts` layers a second block (`<preview_annotation>`) on the same idea,
with an optional screenshot riding the existing image-attachment path
(`ComposerImageAttachment` / `ChatImageAttachment` in `composerDraftStore.ts`).

**Consequence:** a canvas equivalent needs no server change, no model change, and no new
protocol. It needs a serializer and a chip. This is the cheapest part of the work.

## Finding 3 — agent-driven automation is reverse-RPC, and it is transport-clean

For completeness, the third mechanism (agent _drives_ the browser) works like this:

- MCP tools in `apps/server/src/mcp/toolkits/preview/tools.ts` (`preview_click`,
  `preview_snapshot`, `preview_evaluate`, …).
- `apps/server/src/mcp/PreviewAutomationBroker.ts` holds per-client connections. A client
  registers as a host and receives a `Stream` of requests; the server's `invoke()` enqueues a
  request and awaits a `Deferred`; the client executes locally and calls `respond()`.
- Transport is the ordinary client↔server WebSocket (`subscribePreviewEvents` in
  `packages/contracts/src/rpc.ts`).

This is server→client RPC over the existing socket. It is remote-safe by construction — the
executing client is wherever the user is. The Electron gate is in the _client handler_, not the
broker. So the broker pattern is reusable for a canvas host that a browser tab _can_ satisfy.

## Design

### Surface placement

`apps/web/src/rightPanelStore.ts` already models the right panel as an ordered set of
discriminated surface descriptors:

```ts
export const RIGHT_PANEL_KINDS = ["plan", "diff", "files", "file", "preview", "terminal"] as const;
```

Add `"canvas"` with a resource-bearing variant, mirroring `browser:${tabId}` and
`file:${path}`:

```ts
| { id: `canvas:${string}`; kind: "canvas"; resourceId: string }
```

Bump `RIGHT_PANEL_STORAGE_VERSION`. The store is persisted and versioned, so this is a
routine migration rather than a new subsystem.

### Persistence — scene lives in the workspace, not in memory

The important architectural decision. Store the scene as a `.excalidraw` JSON file in the
project, using the RPC that already exists:

```
projects.readFile   // packages/contracts/src/rpc.ts:156
projects.writeFile  // packages/contracts/src/rpc.ts:158
```

This buys, for free:

- **The agent needs no new tools in v1.** It reads and edits the canvas with the same file
  tools it already has. `.excalidraw` is plain JSON.
- Works remotely by construction — the file lives on the server, which is the execution
  boundary the whole remote architecture is built around (`docs/architecture/remote.md`).
- Survives reconnects and client restarts; diffable and reviewable in git.

The cost is the reverse direction: when the _agent_ edits the file, the open canvas must learn
about it. There is no file-watch subscription in `packages/contracts/src/rpc.ts` today. Options,
cheapest first:

1. Re-read on window focus / panel activation. Crude but honest, and probably fine for v1.
2. Add `subscribeCanvas` following the established streaming pattern (`subscribeVcsStatus`,
   `subscribePreviewEvents`). This is the clean answer and the codebase has a template for it.

Conflict handling should be explicit: last-writer-wins on a whole-scene rewrite will silently
eat concurrent edits. Prefer writing on debounce from the client and reconciling by
`element.version` / `versionNonce`, which Excalidraw maintains per element for exactly this.

### Grab → chat

Add `apps/web/src/lib/canvasContext.ts` as a sibling of `lib/elementContext.ts`, with the same
shape: normalize → dedupe key → chip label → `<canvas_context>` block → trailing-block
extractor for the transcript.

Selection is directly available from the Excalidraw API — no IPC, no preload, no injected
script:

- `excalidrawAPI.getSceneElements()`
- `excalidrawAPI.getAppState().selectedElementIds`
- `onChange(elements, appState)` for live selection tracking

Serialize a selected element to something the model can act on: type, id, text content, bound
labels, container/arrow bindings, geometry, and group membership. Text and arrow bindings are
the high-signal parts — a boxes-and-arrows diagram is mostly its labels and its edges.

Apply the same truncation discipline as `elementContext.ts`; a large selection must not blow
out the prompt or `localStorage`.

Pair it with a rendered PNG through the existing image-attachment path
(`exportToBlob` from `@excalidraw/excalidraw`, scoped to the selection). Diagrams read far
better to a model as an image than as coordinates, and the composer already supports images.
Text block + image together is the strong combination.

### Optional v2 — let the agent draw

If the agent should manipulate a _live_ canvas rather than the file, generalize
`PreviewAutomationBroker` into a canvas broker and add an MCP toolkit
(`canvas_get_scene`, `canvas_add_elements`, `canvas_update_element`, `canvas_export`).
The web client can host this — unlike browser automation — because the canvas is same-origin.

Not needed for v1. The file _is_ the API.

## What was verified, not assumed

`@excalidraw/excalidraw@0.18.1` was installed into `apps/web` on this branch and measured.

- **Installs clean against React 19.2.6.** `pnpm peers check` reports no peer issues involving
  Excalidraw. The published peer range is `^17.0.2 || ^18.2.0 || ^19.0.0`.
- **Real weight is much better than the npm headline.** The 46.8 MB `unpackedSize` counts dev
  and prod builds plus types. The prod build is 18 MB, and **14 MB of that is 234 `.woff2`
  font files** loaded on demand. Actual JS is ~2.3 MB raw across chunks (1.82 MB main +
  439 KB secondary). Behind a dynamic import that is a real but ordinary cost.
- **The API needed for every part of this design exists**, confirmed against the shipped
  `.d.ts` rather than docs:
  - selection: `getSceneElements`, `getAppState`, `appState.selectedElementIds`
  - persistence: `serializeAsJSON`, `restore`, `loadFromBlob`
  - export: `exportToBlob`, `exportToCanvas`, `exportToSvg`
  - change detection: `getSceneVersion`, `hashElementsVersion`
  - text extraction: `getTextFromElements`
  - programmatic authoring (the v2 path): `mutateElement`, `newElementWith`, `bumpVersion`
  - **`reconcileElements` is exported.** The concurrent-edit problem below is one Excalidraw
    already solves for its own collaboration mode; we do not have to invent merge logic.

### Spike landed on this branch

`apps/web/src/lib/canvasContext.ts` implements the grab→chat seam as a direct sibling of
`lib/elementContext.ts`: selection normalization, container-label resolution, arrow-binding
capture, a batch cap with reported overflow, the `<canvas_context>` block builder, and the
trailing-block extractor for transcript rendering.

`apps/web/src/lib/canvasContext.test.ts` covers it — 8 tests, all passing.
`pnpm --filter @t3tools/web typecheck` is clean, and the repo's own
`src/reactGrabBoundary.test.ts` still passes, confirming this approach does not touch the
desktop-only boundary.

This is the whole "select an element and talk about it" mechanism. It needed no server change,
no protocol change, and no Electron. That is the viability answer in concrete form.

(Note for whoever continues: tests here import from `vite-plus/test`, not `vitest`.)

## Risks

| Risk                    | Assessment                                                                                                                                                                                                                                |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Font assets**         | The real cost, and the one that bites remote setups. 14 MB of fonts, fetched from a CDN unless `window.EXCALIDRAW_ASSET_PATH` points at locally served copies. A remote or air-gapped server must self-host these or the canvas degrades. |
| **Bundle size**         | ~2.3 MB raw JS. Must sit behind `React.lazy` + dynamic import so it never enters the main chunk; the panel is opened deliberately, so lazy loading costs nothing in UX.                                                                   |
| **React compatibility** | Verified fine — installs clean against React 19.2.6, no peer warnings.                                                                                                                                                                    |
| **CSS collision**       | Excalidraw ships its own stylesheet and light/dark handling; needs scoping against the app's Tailwind theme and wiring to the existing color-scheme signal. Unverified — the highest remaining unknown.                                   |
| **Scene size**          | Whole-scene JSON writes on every stroke would be pathological. Debounce writes, gate them on `getSceneVersion`, and keep the scene out of the composer draft — persist only the selection.                                                |
| **Concurrent edits**    | Real, but bounded: use `reconcileElements` plus per-element `version`/`versionNonce` rather than last-writer-wins.                                                                                                                        |

## Recommended sequencing

1. Canvas panel surface + Excalidraw mounted, lazy-loaded, assets self-hosted. Nothing else.
2. Scene persisted to `.excalidraw` via `projects.readFile`/`writeFile`, debounced.
3. Grab-to-chat — **serializer done on this branch**; remaining work is the composer chip row
   (mirror `ComposerPendingElementContexts.tsx`), draft persistence in `composerDraftStore.ts`,
   and the send-path call in `ChatView.logic.ts`.
4. Selection PNG as an image attachment.
5. Change notification (`subscribeCanvas`) so agent edits show up live.
6. Only if wanted: canvas MCP toolkit for live agent manipulation.

Steps 1–4 deliver the requested capability and touch no server code beyond existing RPC.
