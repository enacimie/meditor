// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useDocumentActions } from "./useDocumentActions";
import type { DocumentStat } from "../externalChange";
import type { Doc } from "../types";

const open: Doc = {
  id: "d1",
  name: "a.md",
  path: "/tmp/a.md",
  content: "what the tab holds",
  dirty: true,
  handle: "h-1",
  kind: "markdown",
};

describe("opening a document", () => {
  /*
   * A tab with a file and no fingerprint has to be measured against the disk
   * before it is written. Opening its file again only brings the tab forward:
   * taking the newer payload's fingerprint for the older buffer would vouch
   * for text the tab has never seen.
   */
  it("does not hand an open tab the fingerprint of a later read", async () => {
    const statsRef = { current: new Map<string, DocumentStat>() };
    const { result } = renderHook(() =>
      useDocumentActions({
        docsRef: { current: [open] },
        activeIdRef: { current: "d1" },
        busyOperationRef: { current: null },
        statsRef,
        setDocs: (update) => {
          if (typeof update === "function") update([open]);
        },
        setActiveId: vi.fn(),
      }),
    );

    await act(() =>
      result.current.openPaths([
        { ...open, content: "newer", stat: { modifiedMs: 2000, size: 5 } },
      ]),
    );

    expect(statsRef.current.has("h-1")).toBe(false);
  });
});
