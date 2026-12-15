// The loading statuses' transitions (ARCH-10): every allowed one, and refused ones.
import assert from "node:assert/strict";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { loadTransition, olderTransition } from "../dist/esm/state.js";

test("a first read moves through its allowed transitions", () => {
  const allowed = [
    ["idle", "read", "loading"],
    ["idle", "reset", "idle"],
    ["loading", "shown", "ready"],
    ["loading", "failed", "error"],
    ["loading", "reset", "idle"],
    ["ready", "read", "ready"],
    ["ready", "shown", "ready"],
    ["ready", "failed", "ready"],
    ["ready", "reset", "idle"],
    ["error", "read", "loading"],
    ["error", "reset", "idle"],
  ] as const;
  for (const [from, event, to] of allowed) assert.equal(loadTransition(from, event), to);
});

test("a first read refuses an event its status does not take", () => {
  for (const [from, event] of [
    ["idle", "shown"],
    ["idle", "failed"],
    ["loading", "read"],
    ["error", "shown"],
    ["error", "failed"],
  ] as const)
    assert.throws(() => loadTransition(from, event), { name: "StatusTransitionError" });
});

test("an older page moves through its allowed transitions and refuses the others", () => {
  const allowed = [
    ["idle", "load", "loading"],
    ["idle", "reset", "idle"],
    ["loading", "loaded", "idle"],
    ["loading", "failed", "error"],
    ["loading", "reset", "idle"],
    ["error", "load", "loading"],
    ["error", "reset", "idle"],
  ] as const;
  for (const [from, event, to] of allowed) assert.equal(olderTransition(from, event), to);
  for (const [from, event] of [
    ["idle", "loaded"],
    ["loading", "load"],
    ["error", "loaded"],
  ] as const)
    assert.throws(() => olderTransition(from, event), { name: "StatusTransitionError" });
});
