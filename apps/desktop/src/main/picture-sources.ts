import type {
  DataClassification,
  JsonObject,
  JsonValue,
} from "@teyrin/contracts" with { "resolution-mode": "import" };

import { DocumentRequestError } from "./chat-tools.js";

/*
 * The model names a picture by its id; main finds the bytes. A picture's data
 * never has to pass through the model to reach a document or another picture.
 */

export interface PictureV1 {
  readonly bytes: Uint8Array;
  readonly classification: DataClassification;
  readonly mediaType: "image/jpeg" | "image/png" | "image/webp";
  readonly name: string;
}

/** Finds a picture attached to, or made in, this conversation. */
export type FindPictureV1 = (pictureId: string) => PictureV1 | undefined;

/** Replaces every `imageId` in a document request with the picture itself. */
export function placePictures(
  request: JsonObject,
  find: FindPictureV1,
): {
  readonly classifications: readonly DataClassification[];
  readonly request: JsonObject;
} {
  const classifications: DataClassification[] = [];
  const load = (id: string): JsonObject => {
    const picture = find(id);
    if (!picture)
      throw new DocumentRequestError(
        `There is no picture ${id} in this conversation. Use the id shown beside an attached picture, or the artifactId of one you made.`,
      );
    if (picture.mediaType === "image/webp")
      throw new DocumentRequestError(
        `${picture.name} is a WebP picture, which Office files cannot hold. Ask for it as a PNG or JPEG.`,
      );
    classifications.push(picture.classification);
    return {
      dataUrl: `data:${picture.mediaType};base64,${Buffer.from(picture.bytes).toString("base64")}`,
      mediaType: picture.mediaType,
    };
  };
  const walk = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map((entry) => walk(entry));
    if (!value || typeof value !== "object") return value;
    const { clientLogoImageId, imageId, logoImageId, ...rest } =
      value as JsonObject;
    const walked = Object.fromEntries(
      Object.entries(rest).map(([key, entry]) => [
        key,
        walk(entry as JsonValue),
      ]),
    ) as JsonObject;
    const extra: JsonObject = {};
    if (typeof logoImageId === "string") {
      const loaded = load(logoImageId);
      extra["logoDataUrl"] = loaded["dataUrl"]!;
    }
    if (typeof clientLogoImageId === "string") {
      const loaded = load(clientLogoImageId);
      extra["clientLogoDataUrl"] = loaded["dataUrl"]!;
    }
    if (typeof imageId !== "string") {
      return Object.keys(extra).length > 0 ? { ...walked, ...extra } : walked;
    }
    return walked["op"] === "replace_image"
      ? { ...walked, ...extra, image: load(imageId) }
      : { ...walked, ...extra, ...load(imageId) };
  };
  return { request: walk(request) as JsonObject, classifications };
}
