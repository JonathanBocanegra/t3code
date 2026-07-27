import { SquareDashedMousePointer, X } from "lucide-react";

import {
  COMPOSER_INLINE_CHIP_CLASS_NAME,
  COMPOSER_INLINE_CHIP_DISMISS_BUTTON_CLASS_NAME,
  COMPOSER_INLINE_CHIP_ICON_CLASS_NAME,
  COMPOSER_INLINE_CHIP_LABEL_CLASS_NAME,
} from "../composerInlineChip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn } from "~/lib/utils";
import { type CanvasContextDraft, formatCanvasContextLabel } from "~/lib/canvasContext";

interface ComposerPendingCanvasContextsProps {
  contexts: ReadonlyArray<CanvasContextDraft>;
  onRemove: (contextId: string) => void;
  className?: string;
}

interface ComposerPendingCanvasContextChipProps {
  context: CanvasContextDraft;
  onRemove: (contextId: string) => void;
}

function basenameFromPath(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] ?? filePath;
}

/**
 * Secondary inline label — the scene file the element was grabbed from, the
 * canvas analogue of the source `file:line` on an element-context chip. Only
 * the basename: the full path lives in the tooltip.
 */
function formatCanvasContextSceneLabel(context: CanvasContextDraft): string | null {
  const base = basenameFromPath(context.scenePath);
  return base.length > 0 ? base : null;
}

function pluralize(count: number, noun: string): string {
  return count === 1 ? `1 ${noun}` : `${count} ${noun}s`;
}

function buildTooltipContent(context: CanvasContextDraft): string {
  const lines: string[] = [];
  const label = formatCanvasContextLabel(context);
  lines.push(label);
  // `formatCanvasContextLabel` already falls back to the type for untitled
  // shapes, so only repeat it when the label came from the element's text.
  if (context.elementType !== label) lines.push(context.elementType);
  if (context.scenePath.length > 0) lines.push(context.scenePath);
  if (context.binding) {
    const from = context.binding.from ?? "(unbound)";
    const to = context.binding.to ?? "(unbound)";
    lines.push(`connects: ${from} → ${to}`);
  }
  if (context.boundElementIds.length > 0) {
    lines.push(`bound: ${pluralize(context.boundElementIds.length, "element")}`);
  }
  if (context.groupIds.length > 0) {
    lines.push(`groups: ${pluralize(context.groupIds.length, "group")}`);
  }
  const text = context.text?.trim();
  if (text && text !== label) {
    lines.push("");
    lines.push(text.slice(0, 600));
  }
  return lines.join("\n");
}

export function ComposerPendingCanvasContextChip({
  context,
  onRemove,
}: ComposerPendingCanvasContextChipProps) {
  const label = formatCanvasContextLabel(context);
  const sceneLabel = formatCanvasContextSceneLabel(context);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span className={cn(COMPOSER_INLINE_CHIP_CLASS_NAME, "pr-1")}>
            <SquareDashedMousePointer
              className={cn(COMPOSER_INLINE_CHIP_ICON_CLASS_NAME, "size-3.5")}
            />
            <span className={COMPOSER_INLINE_CHIP_LABEL_CLASS_NAME}>{label}</span>
            {sceneLabel ? (
              <span className="select-none text-[10px] font-normal leading-tight text-muted-foreground/85">
                {sceneLabel}
              </span>
            ) : null}
            <button
              type="button"
              aria-label={`Remove ${label}`}
              className={COMPOSER_INLINE_CHIP_DISMISS_BUTTON_CLASS_NAME}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onRemove(context.id);
              }}
            >
              <X className="size-3" aria-hidden />
            </button>
          </span>
        }
      />
      <TooltipPopup side="top" className="max-w-96 whitespace-pre-wrap leading-tight">
        {buildTooltipContent(context)}
      </TooltipPopup>
    </Tooltip>
  );
}

export function ComposerPendingCanvasContexts({
  contexts,
  onRemove,
  className,
}: ComposerPendingCanvasContextsProps) {
  if (contexts.length === 0) return null;
  return (
    <div className={cn("flex flex-wrap gap-1.5", className)}>
      {contexts.map((context) => (
        <ComposerPendingCanvasContextChip key={context.id} context={context} onRemove={onRemove} />
      ))}
    </div>
  );
}
