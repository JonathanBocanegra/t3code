import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import { describe, expect, it } from "vite-plus/test";

import {
  CANVAS_SCENE_SOURCE,
  DEFAULT_CANVAS_SCENE_APP_STATE,
  type CanvasScene,
  canvasSceneSignature,
  emptyCanvasScene,
  parseCanvasScene,
  parseCanvasSceneFile,
  planCanvasSceneWrite,
  serializeCanvasScene,
} from "./canvasScene";

/**
 * Excalidraw elements carry ~30 fields this module never reads. Take a loose
 * record so fixtures stay readable, and cast once here — same shape as the
 * fixture helper in `lib/canvasContext.test.ts`.
 */
function element(partial: Record<string, unknown> & { id: string; type: string }) {
  return {
    x: 0,
    y: 0,
    width: 100,
    height: 60,
    version: 1,
    versionNonce: 1234,
    isDeleted: false,
    groupIds: [],
    boundElements: null,
    ...partial,
  } as unknown as ExcalidrawElement;
}

function scene(elements: readonly ExcalidrawElement[], overrides: Partial<CanvasScene> = {}) {
  return { ...emptyCanvasScene(), elements, ...overrides } satisfies CanvasScene;
}

describe("serializeCanvasScene", () => {
  it("round-trips elements, app state, and files through the file format", () => {
    const original = scene([element({ id: "box", type: "rectangle", x: 12, y: 34 })], {
      appState: { ...DEFAULT_CANVAS_SCENE_APP_STATE, viewBackgroundColor: "#111827" },
    });

    const parsed = parseCanvasScene(serializeCanvasScene(original));

    expect(parsed.elements).toEqual(original.elements);
    expect(parsed.appState).toEqual(original.appState);
    expect(parsed.files).toEqual({});
  });

  it("writes a stable source instead of the serializing origin", () => {
    const parsed: unknown = JSON.parse(serializeCanvasScene(emptyCanvasScene()));
    expect(parsed).toMatchObject({ type: "excalidraw", version: 2, source: CANVAS_SCENE_SOURCE });
  });

  it("ends with a newline so the workspace file diffs cleanly", () => {
    expect(serializeCanvasScene(emptyCanvasScene()).endsWith("}\n")).toBe(true);
  });

  it("drops tombstones and the images only they referenced", () => {
    const live = element({ id: "live", type: "image", fileId: "kept" });
    const removed = element({ id: "gone", type: "image", fileId: "dropped", isDeleted: true });
    const files = {
      kept: { id: "kept" },
      dropped: { id: "dropped" },
    } as unknown as CanvasScene["files"];

    const parsed = parseCanvasScene(serializeCanvasScene(scene([live, removed], { files })));

    expect(parsed.elements.map((entry) => entry.id)).toEqual(["live"]);
    expect(Object.keys(parsed.files)).toEqual(["kept"]);
  });
});

describe("parseCanvasSceneFile", () => {
  it("reports an empty file rather than treating it as content", () => {
    for (const contents of [null, undefined, "", "   \n"]) {
      const result = parseCanvasSceneFile(contents);
      expect(result.status).toBe("empty");
      expect(result.scene.elements).toEqual([]);
    }
  });

  it("returns an empty scene instead of throwing on truncated JSON", () => {
    const truncated = serializeCanvasScene(
      scene([element({ id: "box", type: "rectangle" })]),
    ).slice(0, 40);

    const result = parseCanvasSceneFile(truncated);

    expect(result.status).toBe("invalid");
    expect(result.scene).toEqual(emptyCanvasScene());
  });

  it("rejects well-formed JSON that is not an excalidraw document", () => {
    expect(parseCanvasSceneFile('{"type":"excalidrawlib","elements":[]}').status).toBe("invalid");
    expect(parseCanvasSceneFile('{"type":"excalidraw","elements":{}}').status).toBe("invalid");
    expect(parseCanvasSceneFile("[]").status).toBe("invalid");
    expect(parseCanvasSceneFile('"scene"').status).toBe("invalid");
  });

  it("keeps loading when individual entries are junk", () => {
    const result = parseCanvasSceneFile(
      JSON.stringify({
        type: "excalidraw",
        elements: [null, 7, { type: "rectangle" }, { id: "ok", type: "ellipse" }],
        appState: { viewBackgroundColor: 42, gridSize: "wide", gridModeEnabled: true },
      }),
    );

    expect(result.status).toBe("parsed");
    expect(result.scene.elements.map((entry) => entry.id)).toEqual(["ok"]);
    expect(result.scene.appState).toEqual({
      ...DEFAULT_CANVAS_SCENE_APP_STATE,
      gridModeEnabled: true,
    });
  });

  it("does not let a serialized __proto__ key reach the files record", () => {
    const result = parseCanvasSceneFile(
      '{"type":"excalidraw","elements":[],"files":{"__proto__":{"id":"x"}}}',
    );

    expect(Object.keys(result.scene.files)).toEqual([]);
    expect(Object.prototype.hasOwnProperty.call({}, "id")).toBe(false);
  });

  it("hands back a signature that a fresh load reports as unchanged", () => {
    const contents = serializeCanvasScene(scene([element({ id: "box", type: "rectangle" })]));
    const loaded = parseCanvasSceneFile(contents);

    expect(planCanvasSceneWrite(loaded.scene, loaded.signature)).toBeNull();
  });

  it("signs a live scene the same as the file it would be written to", () => {
    // The live scene keeps state the file never carries: a tombstone, and the
    // image file the tombstone was the only reference to. If the signature saw
    // either one, loading a scene would immediately look like an edit.
    const live = scene(
      [
        element({ id: "kept", type: "rectangle" }),
        element({ id: "gone", type: "image", fileId: "orphan", isDeleted: true }),
      ],
      { files: { orphan: { id: "orphan" } } as unknown as CanvasScene["files"] },
    );

    const written = parseCanvasSceneFile(serializeCanvasScene(live));

    expect(written.signature).toBe(canvasSceneSignature(live));
    expect(planCanvasSceneWrite(live, written.signature)).toBeNull();
  });
});

describe("planCanvasSceneWrite", () => {
  it("skips the write when nothing changed", () => {
    const current = scene([element({ id: "box", type: "rectangle" })]);
    const first = planCanvasSceneWrite(current, null);

    expect(first).not.toBeNull();
    expect(planCanvasSceneWrite(current, first?.signature ?? null)).toBeNull();
  });

  it("skips the write when only view state moved", () => {
    const before = scene([element({ id: "box", type: "rectangle" })]);
    const baseline = planCanvasSceneWrite(before, null);

    // Panning, zooming, and selecting all leave elements and persisted app
    // state untouched — the panel must not write the file for any of them.
    expect(
      planCanvasSceneWrite(scene([...before.elements]), baseline?.signature ?? null),
    ).toBeNull();
  });

  it("writes when an element is mutated", () => {
    const before = scene([element({ id: "box", type: "rectangle" })]);
    const baseline = planCanvasSceneWrite(before, null);
    const after = scene([
      element({ id: "box", type: "rectangle", x: 40, version: 2, versionNonce: 99 }),
    ]);

    const next = planCanvasSceneWrite(after, baseline?.signature ?? null);

    expect(next).not.toBeNull();
    expect(parseCanvasScene(next?.contents ?? "").elements[0]?.x).toBe(40);
  });

  it("writes when the persisted app state changes", () => {
    const before = scene([element({ id: "box", type: "rectangle" })]);
    const baseline = planCanvasSceneWrite(before, null);
    const after = scene(before.elements, {
      appState: { ...DEFAULT_CANVAS_SCENE_APP_STATE, gridModeEnabled: true },
    });

    expect(planCanvasSceneWrite(after, baseline?.signature ?? null)).not.toBeNull();
  });

  it("notices a delete-plus-add that leaves the version sum unchanged", () => {
    // `getSceneVersion` sums `element.version`; these two scenes sum the same.
    const before = scene([element({ id: "a", type: "rectangle", version: 3, versionNonce: 11 })]);
    const after = scene([element({ id: "b", type: "rectangle", version: 3, versionNonce: 22 })]);

    expect(canvasSceneSignature(before)).not.toBe(canvasSceneSignature(after));
  });

  it("ignores tombstones, which the file never carries", () => {
    const live = element({ id: "a", type: "rectangle" });
    const withTombstone = scene([live, element({ id: "b", type: "rectangle", isDeleted: true })]);

    expect(canvasSceneSignature(scene([live]))).toBe(canvasSceneSignature(withTombstone));
  });
});
