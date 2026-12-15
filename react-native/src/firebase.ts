// The push token source for React Native Firebase (ADR-0030):
// `push: firebaseTokenSource(getMessaging())`. A subpath export, so only apps that use
// React Native Firebase load it; the library is an optional peer dependency.
//
// FCM is moving from registration tokens to Firebase Installation IDs (FIDs): React Native
// Firebase deprecates getToken, onTokenRefresh and deleteToken for register, onRegistered
// and unregister, which work once the app opts in with `messaging_installation_id_enabled`
// in firebase.json. Opting in disables the token calls for every library in the app, so an
// app that still runs another chat SDK on FCM tokens keeps them; the source follows the
// app's choice. FCM's send API takes either in `token` during the transition.

import {
  deleteToken,
  getToken,
  type Messaging,
  onRegistered,
  onTokenRefresh,
  register,
  unregister,
} from "@react-native-firebase/messaging";
import type { PushTokenSource } from "./push.ts";

export interface FirebaseTokenSourceOptions {
  /**
   * Whether the app opted in to Installation ID messaging in firebase.json: the source then
   * hands out the Installation ID. Registration tokens unless given.
   */
  installationId?: boolean;
}

/** The device's FCM registration token, or its Installation ID, from React Native Firebase. */
export function firebaseTokenSource(
  messaging: Messaging,
  opts: FirebaseTokenSourceOptions = {},
): PushTokenSource {
  if (!opts.installationId)
    return {
      getToken: () => getToken(messaging),
      onTokenRefresh: (listener) => onTokenRefresh(messaging, listener),
      invalidate: () => deleteToken(messaging),
    };
  return {
    async getToken() {
      // onRegistered gives a new subscriber the cached ID at once while registered, before
      // it returns the unsubscribe, so the listener cannot call it then.
      const sub: { off?: () => void; got: boolean } = { got: false };
      const id = new Promise<string>((resolve) => {
        sub.off = onRegistered(messaging, (fid) => {
          if (sub.got) return;
          sub.got = true;
          sub.off?.();
          resolve(fid);
        });
      });
      if (sub.got) sub.off?.();
      try {
        await register(messaging);
      } catch (e) {
        sub.off?.();
        throw e;
      }
      return id;
    },
    onTokenRefresh: (listener) => onRegistered(messaging, listener),
    invalidate: () => unregister(messaging),
  };
}
