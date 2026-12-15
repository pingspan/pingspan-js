// The file keeper for queued sends on expo-file-system (#1113): `files:
// expoFileKeeper(FileSystem)`. A send that attaches a file on the device waits in the
// queue, maybe across restarts, and an image picker's file is often in a cache the system
// clears, so the keeper copies it into the app's own documents first. Typed by the calls
// it makes, so the package takes no dependency on expo-file-system.

import type { FileKeeper } from "@pingspan/sdk";

/** The part of an expo-file-system File the keeper uses. */
export interface ExpoFile {
  readonly uri: string;
  readonly exists: boolean;
  /** The media type; empty when it can't be told. */
  readonly type: string;
  copy(destination: ExpoFile): void | Promise<void>;
  delete(): void;
}

/** The part of an expo-file-system Directory the keeper uses. */
export interface ExpoDirectory {
  readonly uri: string;
  create(options: { intermediates: boolean; idempotent: boolean }): void;
}

/** The part of expo-file-system (SDK 54 and later) the keeper uses. */
export interface ExpoFileSystemModule {
  File: new (...uris: (string | ExpoDirectory)[]) => ExpoFile;
  Directory: new (...uris: (string | ExpoDirectory)[]) => ExpoDirectory;
  Paths: { document: ExpoDirectory };
}

/**
 * A file keeper that copies each file a queued send attaches into `<documents>/<folder>`,
 * named by a fresh id with the file's extension, and answers the original's media type (an
 * Android `content://` file has no extension to tell it by later). It deletes the copy
 * once the send is stored or discarded, and finds it again after iOS moved the app's
 * documents on an update. Documents survive restarts, and the system does not clear them
 * as it clears caches.
 */
export function expoFileKeeper(
  fs: ExpoFileSystemModule,
  { folder = "pingspan-outbox" }: { folder?: string } = {},
): FileKeeper {
  let n = 0;
  return {
    async keep(uri) {
      const dir = new fs.Directory(fs.Paths.document, folder);
      dir.create({ intermediates: true, idempotent: true });
      const extension = /\.[A-Za-z0-9]{1,8}(?=$|[?#])/.exec(uri.split("/").pop() ?? "")?.[0] ?? "";
      // A random part too: another keeper (a second client) counts from 0 in the same ms.
      const id = `${Date.now().toString(36)}-${(n++).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      const copy = new fs.File(dir, `${id}${extension}`);
      const original = new fs.File(uri);
      await original.copy(copy);
      return original.type === ""
        ? { uri: copy.uri }
        : { uri: copy.uri, contentType: original.type };
    },
    async release(uri) {
      const file = new fs.File(uri);
      if (file.exists) file.delete();
    },
    // iOS moves the app's documents to a new path when the app is updated: a copy saved
    // on an earlier run is found by its name in today's folder.
    locate(uri) {
      const marker = `/${folder}/`;
      const at = uri.lastIndexOf(marker);
      if (at < 0) return uri;
      return new fs.File(fs.Paths.document, folder, uri.slice(at + marker.length)).uri;
    },
  };
}
