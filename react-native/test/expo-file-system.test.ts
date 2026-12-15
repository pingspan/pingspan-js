// The expo-file-system keeper (#1113) against a stand-in of the module: it copies a picked
// file into the app's documents, keeps its extension, and deletes the copy on release.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type ExpoDirectory, expoFileKeeper } from "../src/expo-file-system.ts";

function standIn() {
  const files = new Set<string>([
    "file:///cache/picked/IMG_1.JPG",
    "content://media/external/images/media/42",
  ]);
  const made: string[] = [];
  const at = (parts: (string | ExpoDirectory)[]) =>
    parts.map((p) => (typeof p === "string" ? p : p.uri)).join("/");
  class Directory {
    readonly uri: string;
    constructor(...parts: (string | ExpoDirectory)[]) {
      this.uri = at(parts);
    }
    create() {
      made.push(this.uri);
    }
  }
  class File {
    readonly uri: string;
    constructor(...parts: (string | ExpoDirectory)[]) {
      this.uri = at(parts);
    }
    get exists() {
      return files.has(this.uri);
    }
    get type() {
      return this.uri.startsWith("content://") ? "image/heic" : "";
    }
    async copy(to: File) {
      assert.ok(files.has(this.uri), `${this.uri} exists`);
      files.add(to.uri);
    }
    delete() {
      files.delete(this.uri);
    }
  }
  const document = new Directory("file:///documents");
  return { fs: { File, Directory, Paths: { document } }, files, made };
}

test("keep copies the file into the documents folder, and release deletes the copy", async () => {
  const s = standIn();
  const keeper = expoFileKeeper(s.fs);
  const { uri: copy, contentType } = await keeper.keep("file:///cache/picked/IMG_1.JPG");
  assert.equal(contentType, undefined, "no type the file system can't tell");
  assert.match(copy, /^file:\/\/\/documents\/pingspan-outbox\/[a-z0-9]+-0-[a-z0-9]+\.JPG$/);
  assert.ok(s.files.has(copy));
  assert.deepEqual(s.made, ["file:///documents/pingspan-outbox"]);
  await keeper.release(copy);
  assert.ok(!s.files.has(copy));
  assert.ok(s.files.has("file:///cache/picked/IMG_1.JPG"), "the picked file is left alone");
  await keeper.release(copy);
});

test("two files kept at once get different names", async () => {
  const s = standIn();
  const keeper = expoFileKeeper(s.fs, { folder: "outbox" });
  const [a, b] = await Promise.all([
    keeper.keep("file:///cache/picked/IMG_1.JPG"),
    keeper.keep("file:///cache/picked/IMG_1.JPG"),
  ]);
  assert.notEqual(a.uri, b.uri);
});

test("a content:// file with no extension keeps its media type with the copy", async () => {
  const s = standIn();
  const kept = await expoFileKeeper(s.fs).keep("content://media/external/images/media/42");
  assert.match(kept.uri, /^file:\/\/\/documents\/pingspan-outbox\/[a-z0-9]+-0-[a-z0-9]+$/);
  assert.equal(kept.contentType, "image/heic");
});

test("a copy saved before iOS moved the app's documents is found in today's folder", async () => {
  const s = standIn();
  const keeper = expoFileKeeper(s.fs);
  const moved = "file:///old-container/Documents/pingspan-outbox/abc-0-xyz.jpg";
  assert.equal(keeper.locate?.(moved), "file:///documents/pingspan-outbox/abc-0-xyz.jpg");
  assert.equal(keeper.locate?.("file:///elsewhere/a.jpg"), "file:///elsewhere/a.jpg");
});
