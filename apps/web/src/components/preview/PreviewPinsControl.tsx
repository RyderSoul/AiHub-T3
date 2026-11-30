import type { PreviewAnnotationPayload } from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import type { ComposerImageAttachment } from "~/composerDraftStore";
import { m } from "~/i18n/messages";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { previewBridge } from "./previewBridge";

type Send = (
  annotation: PreviewAnnotationPayload,
  image: ComposerImageAttachment | null,
) => void | boolean | Promise<void | boolean>;

export function PreviewPinsControl({
  tabId,
  url,
  loading,
  enabled,
  onSend,
}: {
  tabId: string;
  url: string;
  loading: boolean;
  enabled: boolean;
  onSend: Send | undefined;
}) {
  const gt = useGT();
  const [active, setActive] = useState(false);
  const [count, setCount] = useState(0);
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState("");
  const session = useRef({ wanted: false, epoch: 0 });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stop = (closeNative = true) => {
    session.current.wanted = false;
    session.current.epoch += 1;
    setActive(false);
    setCount(0);
    setState("idle");
    if (closeNative) {
      void previewBridge
        ?.pinAction?.(tabId, "close", [])
        .catch(() => previewBridge?.cancelPickElement(tabId));
    }
  };

  const begin = async () => {
    const bridge = previewBridge;
    if (!bridge || !session.current.wanted) return;
    const epoch = ++session.current.epoch;
    try {
      await bridge.setAnnotationSendEnabled(tabId, enabled && Boolean(onSend));
      if (epoch !== session.current.epoch) return;
      const result = await bridge.pickElement(tabId, undefined, true);
      if (epoch !== session.current.epoch) return;
      if (!result) {
        // Native cancellation may mean another pick mode already owns this tab.
        stop(false);
        return;
      }
      setState("sending");
      const accepted = await onSend?.(result.annotation, null);
      if (accepted !== true) {
        setError(gt("Submission is unconfirmed. Annotations are still unsent and can be retried."));
        stop();
        return;
      }
      await bridge.pinAction?.(
        tabId,
        "accepted",
        result.annotation.pins?.map((pin) => pin.id) ?? [],
      );
      if (epoch !== session.current.epoch) return;
      setState("sent");
      timer.current = setTimeout(() => {
        setState("idle");
        timer.current = null;
      }, 1600);
      void begin();
    } catch (cause) {
      if (epoch !== session.current.epoch) return;
      setError(thrownErrorMessage(cause, m) || gt("Annotation action failed"));
      setState("idle");
      session.current.wanted = false;
      setActive(false);
      void bridge.cancelPickElement(tabId).catch(() => undefined);
    }
  };

  const toggle = () => {
    if (session.current.wanted) {
      stop();
      return;
    }
    if (loading || !url) return;
    setError("");
    session.current.wanted = true;
    setActive(true);
    void begin();
  };

  const onShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.target instanceof Element &&
      event.target.closest('input,textarea,[contenteditable="true"]')
    ) {
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (event.key.toLowerCase() === "c") {
      event.preventDefault();
      toggle();
    } else if (event.key === "Escape" && session.current.wanted) {
      event.preventDefault();
      stop();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribe to native pin-count events and document keyboard shortcuts for this preview tab.
  useEffect(() => {
    const unlisten = previewBridge?.onPinState?.((id, pending) => {
      if (id === tabId) setCount(pending);
    });
    const key = (event: KeyboardEvent) => onShortcut(event);
    document.addEventListener("keydown", key);
    return () => {
      unlisten?.();
      document.removeEventListener("keydown", key);
      if (timer.current) clearTimeout(timer.current);
    };
  }, [tabId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the native annotation session when its preview tab unmounts; native navigation keeps the session alive.
  useEffect(() => {
    return () => {
      session.current.epoch += 1;
      if (session.current.wanted) {
        session.current.wanted = false;
        void previewBridge?.cancelPickElement(tabId).catch(() => undefined);
      }
    };
  }, [tabId]);

  return (
    <div className="flex shrink-0 items-center gap-2" data-preview-pins-controls>
      <SharedTooltipTrigger
        render={
          <Button
            size="annotation-pill"
            variant={active ? "annotation" : "ghost"}
            disabled={!active && (loading || !url)}
            aria-pressed={active}
            onClick={toggle}
          />
        }
        label={error || gt("Annotations (C), Esc to exit")}
      >
        {gt("Annotations")}
      </SharedTooltipTrigger>
      {active ? (
        <Button
          size="annotation-pill"
          variant="annotation-send"
          style={{ width: state === "sent" ? 88 : state === "sending" ? 104 : 132 }}
          disabled={!enabled || count === 0 || state === "sending"}
          onClick={() => {
            void previewBridge
              ?.pinAction?.(tabId, "send", [])
              .catch((cause: unknown) =>
                setError(thrownErrorMessage(cause, m) || gt("Annotation action failed")),
              );
          }}
        >
          {state === "sending"
            ? gt("Sending…")
            : state === "sent"
              ? gt("Sent")
              : gt("Send to assistant ({count})", { count })}
        </Button>
      ) : null}
      {error ? (
        <span role="alert" className="max-w-48 text-xs text-destructive">
          {error}
        </span>
      ) : null}
    </div>
  );
}
