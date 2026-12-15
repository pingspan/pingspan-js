// The notifications adapter for expo-notifications (ADR-0030): `applyReadPush(data,
// expoNotifications(Notifications))`, with `import * as Notifications from
// "expo-notifications"`. Typed by the calls it makes, so the package takes no dependency
// on Expo.

import type { NotificationsAdapter } from "./push.ts";

/** The part of expo-notifications the adapter calls. */
export interface ExpoNotificationsModule {
  getPresentedNotificationsAsync(): Promise<
    {
      request: {
        identifier: string;
        content: { data?: Record<string, unknown> | null };
        /**
         * A remote push's own data: on iOS the trigger's `payload`, on Android its
         * `remoteMessage.data`.
         */
        trigger?: unknown;
      };
    }[]
  >;
  dismissNotificationAsync(identifier: string): Promise<void>;
  setBadgeCountAsync(count: number): Promise<boolean>;
}

/** Reads and removes shown notifications, and sets the badge, through expo-notifications. */
export function expoNotifications(notifications: ExpoNotificationsModule): NotificationsAdapter {
  return {
    async shown() {
      const shown = await notifications.getPresentedNotificationsAsync();
      // expo-notifications puts only a remote push's `body` key in `content.data`; the
      // `pingspan` block is in the push's own data, which the trigger carries.
      return shown.map((n) => ({
        id: n.request.identifier,
        data: { ...pushPayload(n.request.trigger), ...(n.request.content.data ?? {}) },
      }));
    },
    async remove(ids) {
      await Promise.all(ids.map((id) => notifications.dismissNotificationAsync(id)));
    },
    async setBadge(count) {
      await notifications.setBadgeCountAsync(count);
    },
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A push trigger's data: on iOS its `payload`, the push's userInfo; on Android its
 * `remoteMessage.data`, the FCM data map. Empty for any other trigger.
 */
function pushPayload(trigger: unknown): Record<string, unknown> {
  if (!isRecord(trigger)) return {};
  if (isRecord(trigger.payload)) return trigger.payload;
  const remote = trigger.remoteMessage;
  return isRecord(remote) && isRecord(remote.data) ? remote.data : {};
}
