import "@excalidraw/excalidraw/index.css";

import { useAtomValue } from "@effect/atom-react";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type {
  AppState,
  BinaryFiles,
  ExcalidrawImperativeAPI,
  ExcalidrawInitialDataState,
} from "@excalidraw/excalidraw/types";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { LoaderCircle, MessageSquarePlus, RotateCw, TriangleAlert } from "lucide-react";
import {
  type ReactNode,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { FileSaveCoordinator } from "~/components/files/fileSaveCoordinator";
import {
  confirmProjectFileQueryData,
  getProjectFileQueryAtom,
  setProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { Button } from "~/components/ui/button";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useTheme } from "~/hooks/useTheme";
import { type CanvasContextSelection, collectCanvasContexts } from "~/lib/canvasContext";
import { cn } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  type CanvasScene,
  type CanvasSceneAppState,
  parseCanvasSceneFile,
  planCanvasSceneWrite,
} from "./canvasScene";

/**
 * Excalidraw as a right-panel surface, with the scene stored as an ordinary
 * `.excalidraw` file in the workspace.
 *
 * Nothing here is gated on Electron, and nothing needs to be: unlike the
 * preview browser's element picker — which lives in `apps/desktop` because it
 * needs `contextIsolation=no` on a `<webview>` — the canvas is a same-origin
 * React component. The selection is readable synchronously, and the scene
 * round-trips through `projects.readFile`/`projects.writeFile`, which already
 * execute on the server. That is what makes grab-to-chat work in a browser tab
 * talking to a remote host.
 */

const CANVAS_SAVE_DEBOUNCE_MS = 800;

/**
 * Where the self-hosted font tree is served from — Vite's dev middleware and
 * the built `dist/` both expose it at this path. Must keep the leading and
 * trailing slash: Excalidraw resolves it against `window.location.origin` via
 * `new URL()`, and a bare `excalidraw-assets/` throws `ERR_INVALID_URL`.
 */
const EXCALIDRAW_ASSET_PATH = "/excalidraw-assets/";

type ExcalidrawAssetWindow = Window & { EXCALIDRAW_ASSET_PATH?: string | string[] };

/**
 * Point Excalidraw's font loader at the local copies.
 *
 * Its only other candidate is an unconditional `https://esm.sh/...` fallback,
 * which is dead weight on a remote or air-gapped host and blocked outright by
 * the desktop CSP. The value is read while the font registry is built during
 * module evaluation, so it has to be installed *before* the dynamic import
 * resolves — hence a lazy factory rather than a top-level side effect.
 */
const Excalidraw = lazy(async () => {
  (window as ExcalidrawAssetWindow).EXCALIDRAW_ASSET_PATH = EXCALIDRAW_ASSET_PATH;
  const excalidraw = await import("@excalidraw/excalidraw");
  return { default: excalidraw.Excalidraw };
});

/** Why the panel will not write the scene back. */
type CanvasWriteBlock = "unreadable" | "corrupt";

interface CanvasSceneLoad {
  readonly scene: CanvasScene;
  readonly signature: string;
  readonly block: CanvasWriteBlock | null;
}

export interface CanvasPanelProps {
  environmentId: EnvironmentId;
  /** Workspace root the scene path is relative to. */
  cwd: string;
  /** Scene file, relative to `cwd`, e.g. `docs/architecture.excalidraw`. */
  scenePath: string;
  /** Scopes save-failure toasts to the thread that owns this panel. */
  threadRef: ScopedThreadRef;
  onGrabSelection: (contexts: CanvasContextSelection[], omittedCount: number) => void;
  /** Mirrors `FilePreviewPanel`, so the tab can show an unsaved-changes dot. */
  onPendingChange?: ((scenePath: string, pending: boolean) => void) | undefined;
  /** Hide the canvas-local toolbar when embedded in another file surface. */
  showToolbar?: boolean | undefined;
}

/**
 * A missing scene file is the normal way a canvas starts, so it must not read
 * as an error. The server resolves the target with `realpath` before opening
 * it, so "does not exist" arrives as an operation failure on that step —
 * checked structurally rather than with `instanceof`, which is the repo's rule
 * for schema-defined errors.
 */
function isMissingSceneFile(failure: unknown): boolean {
  if (typeof failure !== "object" || failure === null) return false;
  const error = failure as { readonly _tag?: unknown; readonly operation?: unknown };
  return error._tag === "ProjectReadFileError" && error.operation === "realpath-target";
}

function failureMessage(failure: unknown): string {
  return failure instanceof Error ? failure.message : "The scene could not be read.";
}

export function CanvasPanel({
  environmentId,
  cwd,
  scenePath,
  threadRef,
  onGrabSelection,
  onPendingChange,
  showToolbar = true,
}: CanvasPanelProps) {
  const sceneAtom = getProjectFileQueryAtom(environmentId, cwd, scenePath);
  const result = useAtomValue(sceneAtom);
  // The editor is uncontrolled once mounted, so a remount is destructive:
  // Excalidraw reads `initialData` exactly once. Bumping this is therefore the
  // *only* thing that re-seeds the canvas from disk, and only the explicit
  // Reload control does it — never a background refetch, and never the atom
  // update our own debounced write provokes.
  const [reloadEpoch, setReloadEpoch] = useState(0);

  const file = Option.getOrNull(AsyncResult.value(result));
  const failure = result._tag === "Failure" ? Cause.squash(result.cause) : null;
  const contents = file?.contents ?? null;
  const truncated = file?.truncated ?? false;

  const load = useMemo((): CanvasSceneLoad => {
    // A read failure that is not "no such file" leaves us with no idea what is
    // on disk. A truncated read (>1MB) is the same situation with extra steps.
    // Either way the canvas opens empty, and writing that empty canvas back
    // would destroy a file the user could otherwise still recover.
    if (failure !== null && !isMissingSceneFile(failure)) {
      const empty = parseCanvasSceneFile(null);
      return { scene: empty.scene, signature: empty.signature, block: "unreadable" };
    }
    const parsed = parseCanvasSceneFile(contents);
    const block: CanvasWriteBlock | null =
      truncated || parsed.status === "invalid" ? "corrupt" : null;
    return { scene: parsed.scene, signature: parsed.signature, block };
  }, [contents, failure, truncated]);

  const handleReload = useCallback(() => {
    appAtomRegistry.refresh(sceneAtom);
    // Remount only once the refetch has landed; remounting first would re-seed
    // the canvas from the stale value we are trying to replace.
    void executeAtomQuery(appAtomRegistry, sceneAtom, {
      reportDefect: false,
      reportFailure: false,
    }).then(() => {
      setReloadEpoch((epoch) => epoch + 1);
    });
  }, [sceneAtom]);

  if (result._tag === "Initial") {
    return (
      <CanvasPanelMessage>
        <LoaderCircle className="size-4 animate-spin" />
        Opening {scenePath}…
      </CanvasPanelMessage>
    );
  }

  return (
    <CanvasSurface
      key={`${environmentId}:${cwd}:${scenePath}:${reloadEpoch}`}
      environmentId={environmentId}
      cwd={cwd}
      scenePath={scenePath}
      threadRef={threadRef}
      load={load}
      failureDescription={load.block === "unreadable" ? failureMessage(failure) : null}
      onGrabSelection={onGrabSelection}
      onPendingChange={onPendingChange}
      onReload={handleReload}
      showToolbar={showToolbar}
    />
  );
}

export default CanvasPanel;

interface CanvasSurfaceProps extends CanvasPanelProps {
  load: CanvasSceneLoad;
  failureDescription: string | null;
  onReload: () => void;
}

function CanvasSurface({
  environmentId,
  cwd,
  scenePath,
  threadRef,
  load,
  failureDescription,
  onGrabSelection,
  onPendingChange,
  onReload,
  showToolbar,
}: CanvasSurfaceProps) {
  const { resolvedTheme } = useTheme();
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const signatureRef = useRef(load.signature);
  const [selectionCount, setSelectionCount] = useState(0);
  const [pendingSave, setPendingSave] = useState(false);
  const [overrideBlock, setOverrideBlock] = useState(false);

  // Frozen at mount alongside the editor's own state. `load` keeps changing as
  // the atom refetches — including with our own writes — and letting that flow
  // into the editor would re-seed the canvas mid-stroke.
  const [initialData] = useState<ExcalidrawInitialDataState>(() => ({
    elements: load.scene.elements,
    appState: load.scene.appState,
    files: load.scene.files,
    scrollToContent: true,
  }));
  const [block] = useState(() => load.block);
  const readOnly = block !== null && !overrideBlock;

  const coordinator = useCanvasSaveCoordinator({
    environmentId,
    cwd,
    scenePath,
    threadRef,
    onPendingChange,
    onPendingSaveChange: setPendingSave,
  });

  const handleChange = useCallback(
    (elements: readonly OrderedExcalidrawElement[], appState: AppState, files: BinaryFiles) => {
      const selected = countSelectedElements(elements, appState.selectedElementIds);
      setSelectionCount((current) => (current === selected ? current : selected));
      if (readOnly) return;

      // Fires on every pointer move, so let the hash decide before serializing:
      // panning, zooming, and selecting must not rewrite the file.
      const write = planCanvasSceneWrite(
        { elements, appState: persistedAppState(appState), files },
        signatureRef.current,
      );
      if (!write) return;
      signatureRef.current = write.signature;
      setProjectFileQueryData(environmentId, cwd, scenePath, write.contents);
      coordinator.change(write.contents);
    },
    [coordinator, cwd, environmentId, readOnly, scenePath],
  );

  // Excalidraw is memoized, so an inline callback here would re-render the
  // whole editor every time the header's selection count or save state moves.
  const captureApi = useCallback((api: ExcalidrawImperativeAPI) => {
    apiRef.current = api;
  }, []);

  const handleGrabSelection = useCallback(() => {
    const api = apiRef.current;
    if (!api) return;
    const { contexts, omittedCount } = collectCanvasContexts(
      api.getSceneElements(),
      api.getAppState().selectedElementIds,
      scenePath,
    );
    if (contexts.length === 0) return;
    onGrabSelection(contexts, omittedCount);
  }, [onGrabSelection, scenePath]);

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-background">
      {showToolbar ? (
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-border/60 border-b px-3">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-muted-foreground text-xs">{scenePath}</span>
            <span
              className={cn(
                "shrink-0 text-[11px] text-muted-foreground/60 tabular-nums",
                pendingSave ? "opacity-100" : "opacity-0",
              )}
              aria-live="polite"
            >
              Saving…
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Reload scene from disk"
              onClick={onReload}
            >
              <RotateCw />
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={selectionCount === 0}
              onClick={handleGrabSelection}
            >
              <MessageSquarePlus />
              {selectionCount > 0 ? `Add ${selectionCount} to chat` : "Add to chat"}
            </Button>
          </div>
        </div>
      ) : null}

      {readOnly ? (
        <div className="flex shrink-0 items-start gap-2 border-border/60 border-b bg-warning/8 px-3 py-2">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning-foreground" />
          <div className="min-w-0 flex-1 text-xs">
            <p className="text-foreground">
              {block === "unreadable"
                ? "This scene could not be read, so it is open read-only."
                : "This scene file is not valid Excalidraw JSON, so it is open read-only."}
            </p>
            <p className="text-muted-foreground">
              {failureDescription ??
                "Nothing will be written until you reload it or choose to start over."}
            </p>
          </div>
          {block === "corrupt" ? (
            <Button
              size="xs"
              variant="destructive-outline"
              onClick={() => {
                setOverrideBlock(true);
              }}
            >
              Start over
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="relative min-h-0 flex-1">
        <Suspense
          fallback={
            <CanvasPanelMessage>
              <LoaderCircle className="size-4 animate-spin" />
              Loading canvas…
            </CanvasPanelMessage>
          }
        >
          <Excalidraw
            excalidrawAPI={captureApi}
            initialData={initialData}
            theme={resolvedTheme}
            name={scenePath}
            viewModeEnabled={readOnly}
            onChange={handleChange}
          />
        </Suspense>
      </div>
    </div>
  );
}

function CanvasPanelMessage({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full min-h-0 w-full items-center justify-center gap-2 bg-background text-muted-foreground text-sm">
      {children}
    </div>
  );
}

/**
 * The scene's own app state, mirroring what Excalidraw persists to a file.
 * Scroll, zoom, selection, and the active tool are session state and stay out.
 */
function persistedAppState(appState: AppState): CanvasSceneAppState {
  return {
    viewBackgroundColor: appState.viewBackgroundColor,
    gridSize: appState.gridSize,
    gridStep: appState.gridStep,
    gridModeEnabled: appState.gridModeEnabled,
  };
}

function countSelectedElements(
  elements: readonly OrderedExcalidrawElement[],
  selectedElementIds: AppState["selectedElementIds"],
): number {
  let count = 0;
  for (const element of elements) {
    if (!element.isDeleted && selectedElementIds[element.id] === true) count += 1;
  }
  return count;
}

/**
 * Debounced whole-scene writes, on the same coordinator the file editor uses.
 * `projectEnvironment.writeFile` serializes per (environment, cwd, path), so
 * overlapping saves cannot land out of order.
 */
function useCanvasSaveCoordinator({
  environmentId,
  cwd,
  scenePath,
  threadRef,
  onPendingChange,
  onPendingSaveChange,
}: Pick<
  CanvasPanelProps,
  "environmentId" | "cwd" | "scenePath" | "threadRef" | "onPendingChange"
> & {
  onPendingSaveChange: (pending: boolean) => void;
}): FileSaveCoordinator {
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const coordinator = useMemo(() => {
    // One toast per failure streak: a canvas saves every ~800ms while it is
    // being drawn on, so an unreachable server would otherwise stack dozens.
    let notifiedFailure = false;
    return new FileSaveCoordinator({
      debounceMs: CANVAS_SAVE_DEBOUNCE_MS,
      onPendingChange: (pending) => {
        onPendingSaveChange(pending);
        onPendingChange?.(scenePath, pending);
      },
      persist: async (contents) => {
        const write = await writeFile({
          environmentId,
          input: { cwd, relativePath: scenePath, contents },
        });
        if (write._tag === "Success") {
          notifiedFailure = false;
        } else if (!notifiedFailure && !isAtomCommandInterrupted(write)) {
          notifiedFailure = true;
          const error = squashAtomCommandFailure(write);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not save canvas",
              description: error instanceof Error ? error.message : "An error occurred.",
              data: { threadRef },
            }),
          );
        }
        return write;
      },
      onConfirmed: (contents) => {
        confirmProjectFileQueryData(environmentId, cwd, scenePath, contents);
      },
    });
  }, [cwd, environmentId, onPendingChange, onPendingSaveChange, scenePath, threadRef, writeFile]);

  // Disposing flushes whatever the debounce still owes, so closing the panel
  // mid-stroke does not drop the last edit.
  useEffect(() => () => coordinator.dispose(), [coordinator]);
  return coordinator;
}
