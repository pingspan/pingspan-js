/**
 * Calls each listener in turn. A listener is app code: one that throws must not stop the
 * SDK's own work or the listeners after it, so its error is raised again in a microtask,
 * where the runtime reports it as uncaught, as a browser does for an event handler.
 */
export function notify<A extends unknown[]>(
  listeners: Iterable<(...args: A) => void>,
  ...args: A
): void {
  for (const fn of listeners) {
    try {
      fn(...args);
    } catch (err) {
      queueMicrotask(() => {
        throw err;
      });
    }
  }
}
