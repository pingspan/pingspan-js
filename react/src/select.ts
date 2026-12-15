import type { ReadableState } from "@pingspan/sdk";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

/**
 * Two selections are the same when they are the same value, or arrays or plain objects
 * whose items are each the same value: a selector may build a new object of parts the
 * state keeps, and the component still renders only when a part changed.
 */
function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  }
  if (Array.isArray(b)) return false;
  // A Map, Set, Date or class instance keeps its contents out of its own keys: only the
  // same one is the same.
  if (!isPlain(a) || !isPlain(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Object.hasOwn(b, k) && Object.is(a[k], b[k]));
}

function isPlain(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

type Committed<T> = { hasValue: false } | { hasValue: true; value: T };

/**
 * Reads `state` through `select`, re-rendering only when the selection changes
 * (shallowly). An inline selector is fine: it runs again only for a new snapshot or a new
 * selector, and an equal result keeps the previous one. `start`, when given, runs as the
 * component subscribes, so the read that fills `state` begins without an effect of its own
 * (the subscription is the external system, as in TanStack Query's observers).
 */
export function useSelected<S, T>(
  state: ReadableState<S>,
  select: (snapshot: S) => T,
  start?: () => void,
): T {
  const committed = useRef<Committed<T>>({ hasValue: false });
  const subscribe = useCallback(
    (onChange: () => void) => {
      const off = state.subscribe(onChange);
      start?.();
      return off;
    },
    [state, start],
  );
  const getSelection = useMemo(() => {
    let memo: { snapshot: S; selection: T } | null = null;
    return () => {
      const nextSnapshot = state.get();
      if (memo === null) {
        const nextSelection = select(nextSnapshot);
        const last = committed.current;
        const selection =
          last.hasValue && shallowEqual(last.value, nextSelection) ? last.value : nextSelection;
        memo = { snapshot: nextSnapshot, selection };
        return selection;
      }
      if (Object.is(memo.snapshot, nextSnapshot)) return memo.selection;
      const nextSelection = select(nextSnapshot);
      const selection = shallowEqual(memo.selection, nextSelection)
        ? memo.selection
        : nextSelection;
      memo = { snapshot: nextSnapshot, selection };
      return selection;
    };
  }, [state, select]);
  const value = useSyncExternalStore(subscribe, getSelection, getSelection);
  // Records the committed selection for the next selector, as React's own
  // useSyncExternalStoreWithSelector does; it writes a ref and never re-renders.
  useEffect(() => {
    committed.current = { hasValue: true, value };
  }, [value]);
  return value;
}

export const identity = <T>(value: T): T => value;
