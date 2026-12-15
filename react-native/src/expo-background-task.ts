// The background task port on expo-background-task (#1113): `defineBackgroundSync(
// expoBackgroundTask(TaskManager, BackgroundTask), { client })`. expo-background-task runs
// the task through WorkManager on Android and BGTaskScheduler on iOS; expo-task-manager
// holds its definition. Typed by the calls it makes, so the package takes no dependency
// on either.

import type { BackgroundTaskPort } from "./background-sync.ts";

/** The part of expo-task-manager the adapter uses. */
export interface ExpoTaskManagerModule {
  defineTask(name: string, task: () => Promise<unknown>): void;
}

/** The part of expo-background-task (Expo SDK 53 and later) the adapter uses. */
export interface ExpoBackgroundTaskModule {
  registerTaskAsync(name: string, options?: { minimumInterval?: number }): Promise<void>;
  unregisterTaskAsync(name: string): Promise<void>;
  BackgroundTaskResult: { Success: number; Failed: number };
}

/**
 * A background task port on expo-background-task: `define` defines the task with
 * expo-task-manager, answering Success or Failed as the run went, and `register` passes
 * the interval in minutes, as expo-background-task takes it.
 */
export function expoBackgroundTask(
  taskManager: ExpoTaskManagerModule,
  backgroundTask: ExpoBackgroundTaskModule,
): BackgroundTaskPort {
  const { Success, Failed } = backgroundTask.BackgroundTaskResult;
  return {
    define(name, run) {
      taskManager.defineTask(name, async () => ((await run()) ? Success : Failed));
    },
    register: (name, { minimumIntervalMinutes }) =>
      backgroundTask.registerTaskAsync(name, { minimumInterval: minimumIntervalMinutes }),
    unregister: (name) => backgroundTask.unregisterTaskAsync(name),
  };
}
