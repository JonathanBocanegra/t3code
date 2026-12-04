import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { BinaryFileData, BinaryFiles } from "@excalidraw/excalidraw/types";

/**
 * `.excalidraw` file <-> scene helpers for the canvas panel.
 *
 * Only `import type` crosses the `@excalidraw/excalidraw` boundary here. The
 * package's runtime entry pulls in ~2.3 MB of JS plus `window`/`document` at
 * module scope, so importing `serializeAsJSON` / `getSceneVersion` would drag
 * the editor into any chunk that touches persistence and make this module
 * untestable outside a browser. The two upstream behaviours we need are small
 * and stable, so they are reproduced below and noted where they diverge.
 *
 * Divergences from `serializeAsJSON`, both deliberate:
 *
 * - `source` is the constant below rather than `window.location.origin`.
 *   Upstream bakes the serializing origin into the file; for a scene tracked in
 *   git that turns "opened it from the tailnet instead of localhost" into a
 *   diff.
 * - The document ends with a newline, because it is a workspace file that
 *   humans and the agent will diff.
 */

export const CANVAS_SCENE_FILE_TYPE = "excalidraw";
export const CANVAS_SCENE_FILE_VERSION = 2;
export const CANVAS_SCENE_SOURCE = "t3code";

/**
 * The app-state subset Excalidraw itself persists to a `.excalidraw` file
 * (`APP_STATE_STORAGE_CONF`, entries flagged `export: true`). Everything else
 * is view state — scroll, zoom, selection, active tool — and belongs to the
 * session, not the document.
 */
export interface CanvasSceneAppState {
  readonly viewBackgroundColor: string;
  readonly gridSize: number;
  readonly gridStep: number;
  readonly gridModeEnabled: boolean;
}

export interface CanvasScene {
  readonly elements: readonly ExcalidrawElement[];
  readonly appState: CanvasSceneAppState;
  readonly files: BinaryFiles;
}

/** Matches Excalidraw's `getDefaultAppState()` for the persisted keys. */
export const DEFAULT_CANVAS_SCENE_APP_STATE: CanvasSceneAppState = {
  viewBackgroundColor: "#ffffff",
  gridSize: 20,
  gridStep: 5,
  gridModeEnabled: false,
};

export function emptyCanvasScene(): CanvasScene {
  return { elements: [], appState: DEFAULT_CANVAS_SCENE_APP_STATE, files: {} };
}

/**
 * How a file's contents were understood.
 *
 * `invalid` exists so the panel can refuse to write. A corrupt scene still
 * loads as an empty canvas — the editor must render something — but treating
 * that empty canvas as an edit would let the first debounce overwrite a file
 * the user could otherwise have recovered by hand.
 */
export type CanvasSceneParseStatus = "empty" | "parsed" | "invalid";

export interface ParsedCanvasSceneFile {
  readonly scene: CanvasScene;
  /** Baseline for `planCanvasSceneWrite`, so a load is never itself a change. */
  readonly signature: string;
  readonly status: CanvasSceneParseStatus;
}

export interface CanvasSceneWrite {
  readonly contents: string;
  readonly signature: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSceneElement(value: unknown): value is ExcalidrawElement {
  return isRecord(value) && typeof value.id === "string" && typeof value.type === "string";
}

function finiteInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function readAppState(value: unknown): CanvasSceneAppState {
  if (!isRecord(value)) return DEFAULT_CANVAS_SCENE_APP_STATE;
  const viewBackgroundColor = value.viewBackgroundColor;
  const gridModeEnabled = value.gridModeEnabled;
  return {
    viewBackgroundColor:
      typeof viewBackgroundColor === "string"
        ? viewBackgroundColor
        : DEFAULT_CANVAS_SCENE_APP_STATE.viewBackgroundColor,
    gridSize: finiteInt(value.gridSize, DEFAULT_CANVAS_SCENE_APP_STATE.gridSize),
    gridStep: finiteInt(value.gridStep, DEFAULT_CANVAS_SCENE_APP_STATE.gridStep),
    gridModeEnabled:
      typeof gridModeEnabled === "boolean"
        ? gridModeEnabled
        : DEFAULT_CANVAS_SCENE_APP_STATE.gridModeEnabled,
  };
}

/**
 * Copy own keys only. `JSON.parse('{"__proto__": …}')` puts `__proto__` on the
 * object as a real own property, and this record is later spread into scene
 * data — same guard `promptStashStore` applies to persisted state.
 */
function readFiles(value: unknown): BinaryFiles {
  if (!isRecord(value)) return {};
  const files: BinaryFiles = {};
  for (const key of Object.keys(value)) {
    if (key === "__proto__") continue;
    const entry = value[key];
    if (isRecord(entry)) files[key] = entry as unknown as BinaryFileData;
  }
  return files;
}

/** Excalidraw's `isLinearElementType`. */
function isLinearElementType(type: string): boolean {
  return type === "arrow" || type === "line";
}

/**
 * Excalidraw's `clearElementsForExport`: drop tombstones and reset the
 * in-progress point of a linear element, which is transient drawing state.
 */
function clearElementsForExport(
  elements: readonly ExcalidrawElement[],
): readonly ExcalidrawElement[] {
  const cleared: ExcalidrawElement[] = [];
  for (const element of elements) {
    if (element.isDeleted) continue;
    if (isLinearElementType(element.type) && "lastCommittedPoint" in element) {
      cleared.push({ ...element, lastCommittedPoint: null });
      continue;
    }
    cleared.push(element);
  }
  return cleared;
}

/** Excalidraw's `filterOutDeletedFiles`: keep only still-referenced images. */
function filterOutDeletedFiles(
  elements: readonly ExcalidrawElement[],
  files: BinaryFiles,
): BinaryFiles {
  const referenced: BinaryFiles = {};
  for (const element of elements) {
    if (element.isDeleted || !("fileId" in element)) continue;
    const fileId = element.fileId;
    if (typeof fileId !== "string") continue;
    const file = files[fileId];
    if (file) referenced[fileId] = file;
  }
  return referenced;
}

export function serializeCanvasScene(scene: CanvasScene): string {
  const elements = clearElementsForExport(scene.elements);
  const payload = {
    type: CANVAS_SCENE_FILE_TYPE,
    version: CANVAS_SCENE_FILE_VERSION,
    source: CANVAS_SCENE_SOURCE,
    elements,
    appState: scene.appState,
    files: filterOutDeletedFiles(scene.elements, scene.files),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/**
 * Parse a `.excalidraw` document. Never throws: a canvas that refuses to open
 * because a file got truncated is worse than one that opens empty and declines
 * to save over it, which is what `status` lets the caller do.
 */
export function parseCanvasSceneFile(contents: string | null | undefined): ParsedCanvasSceneFile {
  const scene = emptyCanvasScene();
  if (contents === null || contents === undefined || contents.trim().length === 0) {
    return { scene, signature: canvasSceneSignature(scene), status: "empty" };
  }

  const invalid: ParsedCanvasSceneFile = {
    scene,
    signature: canvasSceneSignature(scene),
    status: "invalid",
  };

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return invalid;
  }
  if (!isRecord(parsed)) return invalid;
  if (typeof parsed.type === "string" && parsed.type !== CANVAS_SCENE_FILE_TYPE) return invalid;
  if (parsed.elements !== undefined && !Array.isArray(parsed.elements)) return invalid;

  const elements = (parsed.elements ?? []).filter(isSceneElement);
  const loaded: CanvasScene = {
    elements,
    appState: readAppState(parsed.appState),
    files: readFiles(parsed.files),
  };
  return { scene: loaded, signature: canvasSceneSignature(loaded), status: "parsed" };
}

/** `parseCanvasSceneFile` without the status, for callers that only want a scene. */
export function parseCanvasScene(contents: string | null | undefined): CanvasScene {
  return parseCanvasSceneFile(contents).scene;
}

/** Excalidraw's `hashString`, folded incrementally so nothing is allocated. */
function hashText(hash: number, value: string): number {
  let next = hash;
  for (let index = 0; index < value.length; index += 1) {
    next = ((next << 5) + next + value.charCodeAt(index)) >>> 0;
  }
  return next;
}

function hashNumber(hash: number, value: number): number {
  return ((hash << 5) + hash + (Number.isFinite(value) ? value | 0 : 0)) >>> 0;
}

/**
 * Cheap content fingerprint used to decide whether a write is worth doing.
 *
 * Upstream's `getSceneVersion` sums `element.version`, which cannot tell a
 * delete-plus-add apart from no change at all. Folding `id` and the random
 * `versionNonce` — regenerated by Excalidraw on every mutation — alongside the
 * element count closes that, and stays O(elements) with no string building, so
 * it is safe to call from `onChange` (which fires per pointer move).
 *
 * Invariant: the signature is a function of what `serializeCanvasScene` would
 * *emit*, not of the live scene. Tombstones and orphaned image files are
 * therefore ignored here exactly as they are dropped there — otherwise a scene
 * would not match its own file, and every load would look like an edit.
 */
export function canvasSceneSignature(scene: CanvasScene): string {
  let hash = 5381;
  let count = 0;
  const referencedFileIds: string[] = [];
  for (const element of scene.elements) {
    if (element.isDeleted) continue;
    count += 1;
    hash = hashText(hash, element.id);
    hash = hashNumber(hash, element.version);
    hash = hashNumber(hash, element.versionNonce);
    if (!("fileId" in element)) continue;
    const fileId = element.fileId;
    if (typeof fileId === "string" && scene.files[fileId]) referencedFileIds.push(fileId);
  }
  hash = hashText(hash, scene.appState.viewBackgroundColor);
  hash = hashNumber(hash, scene.appState.gridSize);
  hash = hashNumber(hash, scene.appState.gridStep);
  hash = hashNumber(hash, scene.appState.gridModeEnabled ? 1 : 0);
  for (const fileId of referencedFileIds.sort()) {
    hash = hashText(hash, fileId);
  }
  return `${count}.${hash.toString(36)}`;
}

/**
 * The debounce seam: hash first, serialize only on a real change.
 *
 * `null` means "nothing to persist", so a caller can drive a debounced writer
 * without ever asking it to rewrite an unchanged file. The returned signature
 * becomes the next `lastSignature` once the write is confirmed.
 */
export function planCanvasSceneWrite(
  scene: CanvasScene,
  lastSignature: string | null,
): CanvasSceneWrite | null {
  const signature = canvasSceneSignature(scene);
  if (signature === lastSignature) return null;
  return { contents: serializeCanvasScene(scene), signature };
}
