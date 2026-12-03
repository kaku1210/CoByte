import { useGT } from "gt-react";
import { MessagesSquareIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl } from "./ComposerControl";
import { composerFloatingLayerProps } from "./composerEventScope";

/** Direct composer trigger for opening a side chat without leaving the active thread. */
export function ComposerSideChatControl({
  available,
  disabledReason,
  onOpen,
}: {
  available: boolean;
  disabledReason?: string | null | undefined;
  onOpen: () => void;
}) {
  const gt = useGT();
  const label = gt("Open side chat");
  const description = gt("Ask a side question while this thread keeps working.");
  const fallbackDisabledReason = gt("Side chats start after the first message.");
  const enabled = available && !disabledReason;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ComposerControl
            aria-label={label}
            aria-disabled={!enabled}
            data-testid="composer-side-chat-control"
            data-state={enabled ? "ready" : "unavailable"}
            className="size-7 p-0"
            onClick={() => {
              if (enabled) onOpen();
            }}
          >
            <MessagesSquareIcon
              aria-hidden="true"
              className={cn("size-4", !enabled && "opacity-40")}
            />
          </ComposerControl>
        }
      />
      <TooltipPopup {...composerFloatingLayerProps} side="top" align="end">
        <div className="space-y-1 py-1 text-left">
          <p className="font-medium">{label}</p>
          <p className="text-muted-foreground">
            {enabled ? description : (disabledReason ?? fallbackDisabledReason)}
          </p>
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
