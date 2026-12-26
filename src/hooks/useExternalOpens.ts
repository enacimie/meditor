import { useEffect, useRef } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AppScope } from "../appScope";
import type { Doc } from "../types";

const MAX_PENDING_OPEN_DOCS = 256;

/**
 * Documents the desktop backend hands over while the application is running,
 * as its `open-documents` event: opened at once, or held until the session is
 * back and no file operation has the lock.
 */
export function useExternalOpens(
  scope: Pick<AppScope, "ready" | "busyOperationRef" | "pendingOpenDocsRef" | "openPaths">,
) {
  const { ready, busyOperationRef, pendingOpenDocsRef, openPaths } = scope;
  // A ref: listening again when `ready` flips would leave a gap to lose one in.
  const readyRef = useRef(false);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    listen<Doc[]>("open-documents", (e) => {
      if (!readyRef.current || busyOperationRef.current !== null) {
        pendingOpenDocsRef.current.push(...e.payload);
        if (pendingOpenDocsRef.current.length > MAX_PENDING_OPEN_DOCS) {
          pendingOpenDocsRef.current.splice(
            0,
            pendingOpenDocsRef.current.length - MAX_PENDING_OPEN_DOCS,
          );
          console.warn("Dropped stale external opens due to queue overflow");
        }
      } else {
        void openPaths(e.payload);
      }
    }).then((f) => {
      if (cancelled) f();
      else unlisten = f;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [busyOperationRef, pendingOpenDocsRef, openPaths]);

  // What arrived during start-up waited for this: restoring the session
  // replaces the whole list.
  useEffect(() => {
    if (!ready) return;
    readyRef.current = true;
    const pending = pendingOpenDocsRef.current.splice(0);
    if (pending.length) void openPaths(pending);
  }, [ready, pendingOpenDocsRef, openPaths]);
}
