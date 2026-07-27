import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import { describe, expect, it } from "vite-plus/test";

import {
  appendCanvasContextsToPrompt,
  buildCanvasContextBlock,
  canvasContextDedupKey,
  collectCanvasContexts,
  extractTrailingCanvasContexts,
  formatCanvasContextLabel,
} from "./canvasContext";

const SCENE_PATH = "docs/architecture.excalidraw";

/**
 * Excalidraw elements carry ~30 fields we don't read, and bindings demand
 * `focus`/`gap` that the serializer ignores. Take a loose record so fixtures
 * stay readable, and cast once here rather than at every call site.
 */
function element(partial: Record<string, unknown> & { id: string; type: string }) {
  return {
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    isDeleted: false,
    groupIds: [],
    boundElements: null,
    ...partial,
  } as unknown as ExcalidrawElement;
}

describe("collectCanvasContexts", () => {
  it("resolves a container's bound text label as its text", () => {
    const elements = [
      element({ id: "box", type: "rectangle", boundElements: [{ id: "label", type: "text" }] }),
      element({ id: "label", type: "text", text: "Auth Service", containerId: "box" }),
    ];
    const { contexts } = collectCanvasContexts(elements, { box: true }, SCENE_PATH);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.text).toBe("Auth Service");
    expect(contexts[0]!.elementType).toBe("rectangle");
  });

  it("captures arrow endpoints so the model can read the graph", () => {
    const elements = [
      element({
        id: "edge",
        type: "arrow",
        startBinding: { elementId: "box-a" },
        endBinding: { elementId: "box-b" },
      }),
    ];
    const { contexts } = collectCanvasContexts(elements, { edge: true }, SCENE_PATH);
    expect(contexts[0]!.binding).toEqual({ from: "box-a", to: "box-b" });
  });

  it("ignores unselected and deleted elements", () => {
    const elements = [
      element({ id: "kept", type: "ellipse" }),
      element({ id: "unselected", type: "ellipse" }),
      element({ id: "gone", type: "ellipse", isDeleted: true }),
    ];
    const { contexts } = collectCanvasContexts(elements, { kept: true, gone: true }, SCENE_PATH);
    expect(contexts.map((context) => context.elementId)).toEqual(["kept"]);
  });

  it("caps the batch and reports the overflow", () => {
    const elements = Array.from({ length: 60 }, (_, index) =>
      element({ id: `e${index}`, type: "rectangle" }),
    );
    const selected = Object.fromEntries(elements.map((entry) => [entry.id, true]));
    const { contexts, omittedCount } = collectCanvasContexts(elements, selected, SCENE_PATH);
    expect(contexts).toHaveLength(50);
    expect(omittedCount).toBe(10);
  });

  it("rounds geometry so trivial nudges keep a stable dedupe key", () => {
    const first = collectCanvasContexts(
      [element({ id: "box", type: "rectangle", x: 10.4, y: 20.6 })],
      { box: true },
      SCENE_PATH,
    ).contexts[0]!;
    expect(first.x).toBe(10);
    expect(first.y).toBe(21);
    expect(canvasContextDedupKey(first)).toBe(`${SCENE_PATH}|box`.toLowerCase());
  });
});

describe("prompt round-trip", () => {
  it("appends a block and strips it back off for transcript rendering", () => {
    const { contexts } = collectCanvasContexts(
      [
        element({ id: "box", type: "rectangle", boundElements: [{ id: "l", type: "text" }] }),
        element({ id: "l", type: "text", text: "Gateway", containerId: "box" }),
      ],
      { box: true },
      SCENE_PATH,
    );
    const prompt = appendCanvasContextsToPrompt("why is this a bottleneck?", contexts);
    expect(prompt).toContain("<canvas_context>");
    expect(prompt).toContain("Gateway");

    const extracted = extractTrailingCanvasContexts(prompt);
    expect(extracted.promptText).toBe("why is this a bottleneck?");
    expect(extracted.contextCount).toBe(1);
    expect(extracted.contexts[0]!.header).toBe("rectangle Gateway");
  });

  it("leaves a prompt untouched when nothing is selected", () => {
    expect(appendCanvasContextsToPrompt("hello", [])).toBe("hello");
    expect(buildCanvasContextBlock([])).toBe("");
    expect(extractTrailingCanvasContexts("hello").contextCount).toBe(0);
  });

  it("labels an untitled shape by its type", () => {
    const { contexts } = collectCanvasContexts(
      [element({ id: "d", type: "diamond" })],
      { d: true },
      SCENE_PATH,
    );
    expect(formatCanvasContextLabel(contexts[0]!)).toBe("diamond");
  });
});
