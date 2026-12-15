// The notifications adapter for Notifee (ADR-0030): `applyReadPush(data,
// notifeeNotifications(notifee))`. Typed by the calls it makes, so the package takes no
// dependency on Notifee.

import type { NotificationsAdapter } from "./push.ts";

/** The part of Notifee's default export the adapter calls. */
export interface NotifeeModule {
  getDisplayedNotifications(): Promise<
    { id?: string; notification?: { id?: string; data?: Record<string, unknown> } }[]
  >;
  cancelDisplayedNotifications(ids?: string[]): Promise<void>;
  setBadgeCount(count: number): Promise<void>;
}

/** Reads and removes shown notifications, and sets the badge, through Notifee. */
export function notifeeNotifications(notifee: NotifeeModule): NotificationsAdapter {
  return {
    async shown() {
      const shown = await notifee.getDisplayedNotifications();
      return shown.flatMap((n) => {
        const id = n.id ?? n.notification?.id;
        return id === undefined ? [] : [{ id, data: n.notification?.data ?? {} }];
      });
    },
    remove: (ids) => notifee.cancelDisplayedNotifications(ids),
    setBadge: (count) => notifee.setBadgeCount(count),
  };
}
