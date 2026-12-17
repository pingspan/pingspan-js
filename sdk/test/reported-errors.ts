// Errors the SDK reports as uncaught: it raises a listener's error in a microtask so the
// listener cannot stop the SDK's own work (src/listeners.ts).

/**
 * Runs `body` with queueMicrotask recording, instead of raising, what its callbacks throw,
 * and answers those errors. Other microtasks run as usual.
 */
export async function reportedErrors(body: () => Promise<void>): Promise<unknown[]> {
  const errors: unknown[] = [];
  const real = globalThis.queueMicrotask;
  globalThis.queueMicrotask = (cb) =>
    real(() => {
      try {
        cb();
      } catch (e) {
        errors.push(e);
      }
    });
  try {
    await body();
  } finally {
    globalThis.queueMicrotask = real;
  }
  return errors;
}
