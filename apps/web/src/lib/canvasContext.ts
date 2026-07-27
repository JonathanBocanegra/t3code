import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";

/**
 * Canvas-selection context, the drawing-surface sibling of `elementContext.ts`.
 *
 * The preview browser can only pick elements inside an Electron `<webview>`
 * (see `apps/web/src/reactGrabBoundary.test.ts` for why `react-grab` stays out
 * of this app). An embedded Excalidraw canvas has no such constraint: it is a
 * same-origin React component, so the selection is readable synchronously from
 * `excalidrawAPI.getAppState().selectedElementIds` and works in the hosted web
 * build against a remote server.
 *
 * Everything here mirrors `elementContext.ts` on purpose — same clamping
 * discipline, same trailing-block prompt format — so the composer, draft
 * persistence, and transcript rendering treat both the same way.
 */

const CANVAS_CONTEXT_TEXT_LIMIT = 2000;
const CANVAS_CONTEXT_LABEL_MAX = 32;
const CANVAS_CONTEXT_MAX_ELEMENTS = 50;

const TRAILING_CANVAS_CONTEXT_BLOCK_PATTERN =
  /\n*<canvas_context>\n([\s\S]*?)\n<\/canvas_context>\s*$/;

export interface CanvasContextBinding {
  /** Element id this arrow starts at, when bound. */
  from: string | null;
  /** Element id this arrow ends at, when bound. */
  to: string | null;
}

/**
 * One selected canvas element, reduced to what a model can act on. Geometry is
 * rounded to whole scene units: exact sub-pixel coordinates are noise in a
 * prompt, and rounding keeps the dedupe key stable across trivial nudges.
 */
export interface CanvasContextSelection {
  /** Excalidraw element id. */
  elementId: string;
  /** Excalidraw element type, e.g. `"rectangle"`, `"arrow"`, `"text"`. */
  elementType: string;
  /** Scene file this was picked from, relative to the project root. */
  scenePath: string;
  /** Text content — own text, or the label bound to a container. */
  text: string | null;
  /** Rounded scene geometry. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Arrow endpoints, when this element is a connector. */
  binding: CanvasContextBinding | null;
  /** Ids of elements bound to this one (labels, incoming/outgoing arrows). */
  boundElementIds: string[];
  /** Group membership, so the model can reason about clusters. */
  groupIds: string[];
}

export interface CanvasContextDraft extends CanvasContextSelection {
  /** Stable composer-side id used for keyed rendering + dedupe. */
  id: string;
  /** ISO-8601 wall clock pick time. */
  pickedAt: string;
}

export interface ParsedCanvasContextEntry {
  header: string;
  body: string;
}

export interface ExtractedCanvasContexts {
  promptText: string;
  contextCount: number;
  contexts: ParsedCanvasContextEntry[];
}

function truncateString(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, Math.max(0, limit - 1))}…`;
}

function normalizeText(value: string): string {
  return value.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
}

function roundScalar(value: number): number {
  return Number.isFinite(value) ? Math.round(value) : 0;
}

function readOwnText(element: ExcalidrawElement): string | null {
  if (!("text" in element)) return null;
  const text = element.text;
  return typeof text === "string" && text.trim().length > 0 ? text : null;
}

/**
 * Excalidraw stores a container's label as a separate text element pointing back
 * via `containerId`. A selected rectangle therefore carries no text of its own,
 * so resolve the bound label from the scene — that label is usually the entire
 * reason the shape is interesting to the model.
 */
function readBoundLabel(
  element: ExcalidrawElement,
  scene: ReadonlyMap<string, ExcalidrawElement>,
): string | null {
  const bound = element.boundElements;
  if (!bound) return null;
  for (const entry of bound) {
    if (entry.type !== "text") continue;
    const label = scene.get(entry.id);
    if (!label) continue;
    const text = readOwnText(label);
    if (text) return text;
  }
  return null;
}

/**
 * `in` narrowing over the element union widens the binding to `{}`, since only
 * some members declare it. Read the bound id structurally instead of leaning on
 * the narrowed type — bindings are also the shape most likely to gain fields
 * upstream, so this stays correct across Excalidraw upgrades.
 */
function readBoundElementId(binding: unknown): string | null {
  if (typeof binding !== "object" || binding === null) return null;
  const elementId = (binding as { readonly elementId?: unknown }).elementId;
  return typeof elementId === "string" ? elementId : null;
}

function readBinding(element: ExcalidrawElement): CanvasContextBinding | null {
  if (!("startBinding" in element) && !("endBinding" in element)) return null;
  const from = readBoundElementId("startBinding" in element ? element.startBinding : null);
  const to = readBoundElementId("endBinding" in element ? element.endBinding : null);
  if (from === null && to === null) return null;
  return { from, to };
}

/**
 * Reduce a live Excalidraw element to a persistable selection. Returns null for
 * deleted elements so a stale selection id can't resurrect a removed shape.
 */
export function normalizeCanvasContextSelection(
  element: ExcalidrawElement,
  scene: ReadonlyMap<string, ExcalidrawElement>,
  scenePath: string,
): CanvasContextSelection | null {
  if (element.isDeleted) return null;
  const text = readOwnText(element) ?? readBoundLabel(element, scene);
  return {
    elementId: element.id,
    elementType: element.type,
    scenePath,
    text: text ? truncateString(normalizeText(text), CANVAS_CONTEXT_TEXT_LIMIT) : null,
    x: roundScalar(element.x),
    y: roundScalar(element.y),
    width: roundScalar(element.width),
    height: roundScalar(element.height),
    binding: readBinding(element),
    boundElementIds: (element.boundElements ?? []).map((entry) => entry.id),
    groupIds: [...element.groupIds],
  };
}

/**
 * Resolve the current selection into contexts, in scene order. Caps the batch so
 * a select-all on a large diagram can't push a five-figure token block into the
 * composer; callers should surface the overflow rather than silently dropping.
 */
export function collectCanvasContexts(
  elements: readonly ExcalidrawElement[],
  selectedElementIds: Readonly<Record<string, boolean>>,
  scenePath: string,
): { contexts: CanvasContextSelection[]; omittedCount: number } {
  const scene = new Map(elements.map((element) => [element.id, element]));
  const selected = elements.filter(
    (element) => selectedElementIds[element.id] === true && !element.isDeleted,
  );
  const contexts: CanvasContextSelection[] = [];
  for (const element of selected.slice(0, CANVAS_CONTEXT_MAX_ELEMENTS)) {
    const context = normalizeCanvasContextSelection(element, scene, scenePath);
    if (context) contexts.push(context);
  }
  return {
    contexts,
    omittedCount: Math.max(0, selected.length - CANVAS_CONTEXT_MAX_ELEMENTS),
  };
}

/**
 * Stable dedupe key. Re-picking the same element on the same scene collapses,
 * so spam-clicking a shape can't produce a runaway chip row.
 */
export function canvasContextDedupKey(context: CanvasContextSelection): string {
  return [context.scenePath, context.elementId].join("|").toLowerCase();
}

/** Compact chip label — the element's text when it has any, else its type. */
export function formatCanvasContextLabel(context: CanvasContextSelection): string {
  const text = context.text?.replace(/\s+/g, " ").trim();
  if (text) {
    return text.length <= CANVAS_CONTEXT_LABEL_MAX
      ? text
      : `${text.slice(0, CANVAS_CONTEXT_LABEL_MAX - 1)}…`;
  }
  return context.elementType;
}

function buildContextHeader(context: CanvasContextSelection): string {
  return `${context.elementType} ${formatCanvasContextLabel(context)}`.trim();
}

function indentLines(value: string): string[] {
  return value.split("\n").map((line) => `  ${line}`);
}

function buildSingleContextLines(context: CanvasContextSelection): string[] {
  const lines: string[] = [];
  lines.push(`- ${buildContextHeader(context)}:`);
  lines.push(`  id: ${context.elementId}`);
  lines.push(`  scene: ${context.scenePath}`);
  lines.push(`  bounds: x=${context.x} y=${context.y} w=${context.width} h=${context.height}`);
  if (context.binding) {
    const from = context.binding.from ?? "(unbound)";
    const to = context.binding.to ?? "(unbound)";
    lines.push(`  connects: ${from} → ${to}`);
  }
  if (context.boundElementIds.length > 0) {
    lines.push(`  bound: ${context.boundElementIds.join(", ")}`);
  }
  if (context.groupIds.length > 0) {
    lines.push(`  groups: ${context.groupIds.join(", ")}`);
  }
  const text = context.text?.trim();
  if (text) {
    lines.push("  text:");
    lines.push(...indentLines(text));
  }
  return lines;
}

/**
 * Serialize canvas selections into the `<canvas_context>` block appended to the
 * outgoing message, matching `<element_context>` and `<terminal_context>` so
 * they compose cleanly when more than one is present.
 */
export function buildCanvasContextBlock(contexts: ReadonlyArray<CanvasContextSelection>): string {
  if (contexts.length === 0) return "";
  const lines: string[] = [];
  for (let index = 0; index < contexts.length; index += 1) {
    const context = contexts[index]!;
    lines.push(...buildSingleContextLines(context));
    if (index < contexts.length - 1) lines.push("");
  }
  return ["<canvas_context>", ...lines, "</canvas_context>"].join("\n");
}

export function appendCanvasContextsToPrompt(
  prompt: string,
  contexts: ReadonlyArray<CanvasContextSelection>,
): string {
  const block = buildCanvasContextBlock(contexts);
  if (block.length === 0) return prompt;
  const trimmed = prompt.trim();
  return trimmed.length > 0 ? `${trimmed}\n\n${block}` : block;
}

const CANVAS_CONTEXT_ID_PREFIX = "cv_";
let nextCanvasContextSequence = 0;

export function newCanvasContextId(): string {
  nextCanvasContextSequence += 1;
  return `${CANVAS_CONTEXT_ID_PREFIX}${nextCanvasContextSequence.toString(36)}`;
}

/**
 * Mirror image of `appendCanvasContextsToPrompt` for transcript display: strips
 * the trailing block so user bubbles render chips instead of raw serialization.
 */
export function extractTrailingCanvasContexts(prompt: string): ExtractedCanvasContexts {
  const match = TRAILING_CANVAS_CONTEXT_BLOCK_PATTERN.exec(prompt);
  if (!match) {
    return { promptText: prompt, contextCount: 0, contexts: [] };
  }
  const promptText = prompt.slice(0, match.index).replace(/\n+$/, "");
  const contexts = parseCanvasContextEntries(match[1] ?? "");
  return { promptText, contextCount: contexts.length, contexts };
}

function parseCanvasContextEntries(block: string): ParsedCanvasContextEntry[] {
  const entries: ParsedCanvasContextEntry[] = [];
  let current: { header: string; bodyLines: string[] } | null = null;
  const commit = () => {
    if (!current) return;
    entries.push({ header: current.header, body: current.bodyLines.join("\n").trimEnd() });
    current = null;
  };
  for (const line of block.split("\n")) {
    const headerMatch = /^- (.+):$/.exec(line);
    if (headerMatch) {
      commit();
      current = { header: headerMatch[1]!, bodyLines: [] };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("  ")) current.bodyLines.push(line.slice(2));
    else if (line.length === 0) current.bodyLines.push("");
  }
  commit();
  return entries;
}
