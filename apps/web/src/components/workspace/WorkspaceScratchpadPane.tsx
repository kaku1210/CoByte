import { msg, T, useGT, Var } from "gt-react";
import { CheckIcon, CopyIcon, SendIcon, Trash2Icon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import type { ThreadRouteTarget } from "~/threadRoutes";
import { insertTextIntoComposerTarget } from "./useQuickCommandExecutor";
import { useWorkspaceScratchpadStore } from "./workspaceLayoutStore";

export function WorkspaceScratchpadPane({ target }: { readonly target: ThreadRouteTarget | null }) {
  const gt = useGT();
  const content = useWorkspaceScratchpadStore((store) => store.content);
  const setContent = useWorkspaceScratchpadStore((store) => store.setContent);
  const clear = useWorkspaceScratchpadStore((store) => store.clear);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "scratchpad",
      unavailableMessage: msg("Clipboard API is unavailable."),
      failureMessage: msg("Failed to copy scratchpad text."),
    },
  });

  const lineCount = content.length === 0 ? 0 : content.split("\n").length;
  const trimmed = content.trim();

  const handleInsertToComposer = () => {
    const inserted = insertTextIntoComposerTarget(target, content, "append");
    if (inserted) {
      toastManager.add({
        type: "success",
        title: gt("Inserted scratchpad into composer"),
      });
    } else {
      toastManager.add({
        type: "info",
        title: gt("Open a thread to insert scratchpad text"),
      });
    }
  };

  return (
    <div
      data-cobyte-workspace-pane="scratchpad"
      className="flex h-full min-h-0 flex-col gap-2.5 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          <T>
            <Var>{lineCount}</Var> lines · <Var>{content.length}</Var> chars
          </T>
        </span>
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant="outline"
            disabled={trimmed.length === 0 || target === null}
            onClick={handleInsertToComposer}
          >
            <SendIcon />
            <T>Send to composer</T>
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt("Copy scratchpad")}
            disabled={trimmed.length === 0}
            onClick={() => copyToClipboard(content)}
          >
            {isCopied ? <CheckIcon /> : <CopyIcon />}
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-destructive"
            aria-label={gt("Clear scratchpad")}
            disabled={content.length === 0}
            onClick={clear}
          >
            <Trash2Icon />
          </Button>
        </div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        <Textarea
          aria-label={gt("Workspace scratchpad notes")}
          placeholder={gt("Jot down prompt drafts, checklists, or snippets for this workspace...")}
          value={content}
          onChange={(event) => setContent(event.target.value)}
          rows={12}
        />
      </div>
    </div>
  );
}
