import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import type * as ResearchFabricModule from "@teyrin/research-fabric" with {
  "resolution-mode": "import",
};

import type { CardPhotoPageV1 } from "./answer-cards.js";

const MAX_STORED_PHOTOS = 200;
const MAX_WAITING_PAGES = 60;

type FetchPhoto = (
  url: string,
  fallbackPhotoUrl?: string,
) => Promise<ResearchFabricModule.PublicPagePhotoV1 | undefined>;

export interface CardPhotoStoreV1 {
  /** The photo for a page an answer used, as a data URL, or null. */
  readonly photo: (url: unknown) => Promise<string | null>;
  /** Fetches the photos for pages a finished answer really used. */
  readonly remember: (pages: readonly CardPhotoPageV1[]) => void;
}

/**
 * Photos for the cards in answers. The window can only ask for a page the
 * main process has already put forward itself, so neither a page nor a model
 * can use this to reach an address of its choosing.
 */
export function createCardPhotoStoreV1(options: {
  readonly directory: string;
  readonly encryption: {
    readonly decryptString: (value: Buffer) => string;
    readonly encryptString: (value: string) => Buffer;
    readonly isEncryptionAvailable: () => boolean;
  };
  readonly fetchPhoto?: FetchPhoto;
}): CardPhotoStoreV1 {
  const waiting = new Map<string, Promise<string | null>>();
  const fetchPhoto: FetchPhoto =
    options.fetchPhoto ??
    (async (url, fallbackPhotoUrl) =>
      (await import("@teyrin/research-fabric")).fetchPublicPagePhotoV1({
        ...(fallbackPhotoUrl ? { fallbackPhotoUrl } : {}),
        url,
      }));

  const fileFor = (url: string) =>
    join(
      options.directory,
      createHash("sha256").update(url).digest("hex").slice(0, 40),
    );

  const read = async (url: string): Promise<string | null> => {
    const stored = await readFile(fileFor(url)).catch(() => undefined);
    if (!stored) return null;
    try {
      return options.encryption.decryptString(stored);
    } catch {
      return null;
    }
  };

  const tidy = async () => {
    const names = await readdir(options.directory);
    if (names.length <= MAX_STORED_PHOTOS) return;
    const aged = await Promise.all(
      names.map(async (name) => ({
        at: (await stat(join(options.directory, name))).mtimeMs,
        name,
      })),
    );
    aged.sort((a, b) => a.at - b.at);
    await Promise.all(
      aged
        .slice(0, names.length - MAX_STORED_PHOTOS)
        .map(({ name }) => rm(join(options.directory, name), { force: true })),
    );
  };

  const load = async ({
    photoUrl,
    url,
  }: CardPhotoPageV1): Promise<string | null> => {
    const known = await read(url);
    if (known) return known;
    const found = await fetchPhoto(url, photoUrl).catch(() => undefined);
    if (!found) return null;
    const dataUrl = `data:${found.contentType};base64,${Buffer.from(found.bytes).toString("base64")}`;
    // Which pages someone looked at is private, so it is never stored plainly.
    if (options.encryption.isEncryptionAvailable()) {
      await mkdir(options.directory, { recursive: true })
        .then(() =>
          writeFile(fileFor(url), options.encryption.encryptString(dataUrl)),
        )
        .then(tidy)
        .catch(() => undefined);
    }
    return dataUrl;
  };

  return {
    photo: async (url) => {
      if (typeof url !== "string" || url.length > 2_048) return null;
      return (await (waiting.get(url) ?? read(url))) ?? null;
    },
    remember: (pages) => {
      for (const page of pages.slice(0, 6)) {
        const { url } = page;
        if (waiting.has(url)) continue;
        if (waiting.size >= MAX_WAITING_PAGES) {
          const oldest = waiting.keys().next().value;
          if (oldest) waiting.delete(oldest);
        }
        waiting.set(url, load(page));
      }
    },
  };
}

let store: CardPhotoStoreV1 | undefined;

export function useCardPhotosV1(next: CardPhotoStoreV1 | undefined): void {
  store = next;
}

/** Starts on the photos for a finished answer. Nothing waits for them. */
export function rememberCardPhotosV1(pages: readonly CardPhotoPageV1[]): void {
  if (pages.length > 0) store?.remember(pages);
}
