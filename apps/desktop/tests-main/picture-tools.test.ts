import assert from "node:assert/strict";
import test from "node:test";

import type { JsonObject } from "@teyrin/contracts";

import { documentTools } from "../src/main/chat-tools.js";
import { buildMediaTools } from "../src/main/media-tools.js";
import {
  placePictures,
  type FindPictureV1,
  type PictureV1,
} from "../src/main/picture-sources.js";
import {
  filterToolsForProfile,
  requestsPicture,
} from "../src/main/tool-profiles.js";
import {
  quarterTurns,
  turnPixels,
  uprightPhoto,
} from "../src/main/upright-photo.js";
import type { NativeImageLikeV1 } from "../src/main/workspace-file-runtime.js";

const png = (width: number, height: number): Buffer => {
  const bytes = Buffer.alloc(40);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
};
const photo: PictureV1 = {
  bytes: png(30, 20),
  classification: "confidential",
  mediaType: "image/jpeg",
  name: "Holiday with Sam.jpg",
};
const pictures: Record<string, PictureV1> = {
  artifact_1: { ...photo, classification: "internal", mediaType: "image/png" },
  file_1: photo,
  file_private: { ...photo, classification: "restricted" },
  file_webp: { ...photo, mediaType: "image/webp" },
};
const find: FindPictureV1 = (id) => pictures[id];

function mediaTool(
  options: {
    readonly answer?: () => Response;
    readonly provider?: "gemini" | "openai";
  } = {},
) {
  const requests: { body: unknown; url: string }[] = [];
  const saved: { sources?: readonly PictureV1[]; width?: number }[] = [];
  const made = png(64, 64).toString("base64");
  const provider = options.provider ?? "openai";
  const [tool] = buildMediaTools({
    fetchImplementation: async (input, init) => {
      requests.push({ body: init?.body, url: String(input) });
      return (
        options.answer?.() ??
        Response.json(
          provider === "openai"
            ? { data: [{ b64_json: made }] }
            : {
                candidates: [
                  {
                    content: {
                      parts: [
                        { inlineData: { data: "cm91Z2g=" }, thought: true },
                        { text: "Here it is" },
                        { inlineData: { data: made } },
                      ],
                    },
                  },
                ],
              },
        )
      );
    },
    findPicture: find,
    [provider === "openai" ? "getOpenAiApiKey" : "getGeminiApiKey"]: () =>
      "test-key-value",
    saveImageArtifact: async (image) => {
      saved.push(image);
      return { artifactId: "artifact_new", temporary: Boolean(image.sources) };
    },
  });
  return {
    requests,
    run: (args: JsonObject) => tool!.execute(args, undefined),
    saved,
  };
}

test("a picture is made on a model that still exists, in the shape asked for", async () => {
  const { requests, run } = mediaTool();
  assert.equal(
    (await run({ aspectRatio: "16:9", prompt: "A lighthouse" })).status,
    "success",
  );
  assert.match(requests[0]!.url, /\/images\/generations$/u);
  const body = JSON.parse(String(requests[0]!.body)) as JsonObject;
  assert.equal(body["model"], "gpt-image-2.6-flare");
  assert.equal(body["size"], "1536x864");
  await run({ prompt: "A lighthouse", quality: "best" });
  assert.match(String(requests[1]!.body), /gpt-image-2\.6-sunburst/u);
});

test("an attached photo is edited, without its name, and the result stays as private", async () => {
  const { requests, run, saved } = mediaTool();
  const result = await run({
    imageIds: ["file_1", "artifact_1"],
    prompt: "Make the sky pink",
    transparentBackground: true,
  });
  assert.equal(result.status, "success");
  assert.equal(result.classification, "confidential");
  assert.match(result.content, /only until Teyrin closes/u);
  assert.match(requests[0]!.url, /\/images\/edits$/u);
  const form = requests[0]!.body as FormData;
  const sent = form.getAll("image[]") as File[];
  assert.deepEqual(
    sent.map((file) => [file.name, file.type]),
    [
      ["picture-1.jpeg", "image/jpeg"],
      ["picture-2.png", "image/png"],
    ],
  );
  assert.equal(form.get("size"), "auto");
  assert.equal(form.get("background"), "transparent");
  assert.equal(saved[0]!.sources?.length, 2);
});

test("Google edits a photo too, and its rough thinking pictures are ignored", async () => {
  const { requests, run, saved } = mediaTool({ provider: "gemini" });
  await run({ imageIds: ["file_1"], prompt: "Make the sky pink" });
  assert.match(
    requests[0]!.url,
    /\/models\/gemini-nano-banana-3:generateContent$/u,
  );
  const body = String(requests[0]!.body);
  assert.match(body, /"mime_type":"image\/jpeg"/u);
  assert.doesNotMatch(body, /Holiday|aspectRatio/u);
  assert.equal(saved[0]!.width, 64);
});

test("an OpenRouter key alone makes and edits pictures, never kept for a private one", async () => {
  const sent: { body: Record<string, unknown>; url: string }[] = [];
  const [tool] = buildMediaTools({
    fetchImplementation: async (input, init) => {
      sent.push({
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        url: String(input),
      });
      return Response.json({
        data: [{ b64_json: png(64, 64).toString("base64") }],
      });
    },
    findPicture: find,
    getOpenRouterApiKey: () => "test-key-value",
    saveImageArtifact: async () => ({ artifactId: "artifact_new" }),
  });
  const made = await tool!.execute({ prompt: "A red bicycle" }, undefined);
  assert.equal(made.status, "success");
  assert.equal(sent[0]!.url, "https://openrouter.ai/api/v1/images");
  assert.deepEqual(sent[0]!.body["provider"], { data_collection: "deny" });
  assert.equal(sent[0]!.body["aspect_ratio"], "1:1");

  await tool!.execute(
    { imageIds: ["file_1"], prompt: "Make it sunny", quality: "best" },
    undefined,
  );
  assert.deepEqual(sent[1]!.body["provider"], {
    data_collection: "deny",
    zdr: true,
  });
  assert.equal(sent[1]!.body["model"], "openai/gpt-image-2.6-sunburst");
  assert.equal((sent[1]!.body["input_references"] as unknown[]).length, 1);
  assert.doesNotMatch(JSON.stringify(sent), /Holiday with Sam/u);
});

test("a paid Teyrin plan makes new pictures, and says so when it cannot change one", async () => {
  const sent: { body: Record<string, unknown>; init: RequestInit }[] = [];
  let refuse = false;
  const [tool] = buildMediaTools({
    fetchImplementation: async (input, init) => {
      assert.equal(String(input), "https://billing.example/v1/images");
      sent.push({
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        init: init!,
      });
      return refuse
        ? Response.json(
            { error: "allowance_used", message: "Resets for test-licence" },
            { status: 402 },
          )
        : Response.json({ imageBase64: png(64, 64).toString("base64") });
    },
    findPicture: find,
    getTeyrinPlan: async () => ({
      bearerToken: "test-licence",
      serviceUrl: "https://billing.example",
    }),
    saveImageArtifact: async () => ({ artifactId: "artifact_new" }),
  });
  const made = await tool!.execute(
    { aspectRatio: "3:2", prompt: "A red bicycle" },
    undefined,
  );
  assert.equal(made.status, "success");
  assert.deepEqual(sent[0]!.body, {
    aspectRatio: "4:3",
    model: "flux-schnell",
    prompt: "A red bicycle",
  });
  assert.equal(sent[0]!.init.redirect, "error");

  const changed = await tool!.execute(
    { imageIds: ["file_1"], prompt: "Make it sunny" },
    undefined,
  );
  assert.equal(changed.status, "error");
  assert.match(changed.content, /cannot change one/u);
  assert.equal(sent.length, 1);

  refuse = true;
  const refused = await tool!.execute({ prompt: "A lighthouse" }, undefined);
  assert.match(refused.content, /status 402.*Resets for/u);
  assert.doesNotMatch(refused.content, /test-licence/u);
});

test("a picture that must stay on this computer is never sent", async () => {
  const { requests, run } = mediaTool();
  const refused = await run({ imageIds: ["file_private"], prompt: "Brighten" });
  assert.equal(refused.status, "error");
  assert.equal(refused.classification, "restricted");
  const missing = await run({ imageIds: ["file_9"], prompt: "Brighten" });
  assert.match(missing.content, /no picture file_9/u);
  assert.equal(requests.length, 0);
});

test("the service's own reason is passed on, without the key", async () => {
  const { run } = mediaTool({
    answer: () =>
      Response.json(
        { error: { message: "Billing limit reached for test-key-value" } },
        { status: 429 },
      ),
  });
  const failed = await run({ prompt: "A lighthouse" });
  assert.match(failed.content, /status 429.*Billing limit reached/u);
  assert.doesNotMatch(failed.content, /test-key-value/u);
});

test("a document gets the picture itself from its id", () => {
  const { classifications, request } = placePictures(
    {
      blocks: [
        { text: "Hello", type: "paragraph" },
        { caption: "Us", imageId: "file_1", type: "image" },
      ],
      slides: [{ image: { imageId: "artifact_1" }, title: "One" }],
    },
    find,
  );
  assert.deepEqual(classifications, ["confidential", "internal"]);
  const [plain, image] = request["blocks"] as JsonObject[];
  assert.deepEqual(plain, { text: "Hello", type: "paragraph" });
  assert.match(String(image!["dataUrl"]), /^data:image\/jpeg;base64,/u);
  assert.equal("imageId" in image!, false);
  const slide = (request["slides"] as JsonObject[])[0]!["image"] as JsonObject;
  assert.match(String(slide["dataUrl"]), /^data:image\/png;base64,/u);
  const swapped = placePictures(
    { operations: [{ imageId: "file_1", op: "replace_image", picture: 2 }] },
    find,
  ).request["operations"] as JsonObject[];
  assert.equal(swapped[0]!["picture"], 2);
  assert.ok((swapped[0]!["image"] as JsonObject)["dataUrl"]);
  assert.throws(
    () => placePictures({ blocks: [{ imageId: "nope", type: "image" }] }, find),
    /no picture nope/u,
  );
  assert.throws(
    () =>
      placePictures(
        { blocks: [{ imageId: "file_webp", type: "image" }] },
        find,
      ),
    /WebP/u,
  );
});

test("the document tools offer pictures by id, never as typed-out data", () => {
  const tools = documentTools({} as never, 10_000);
  const schemas = JSON.stringify(tools.map((tool) => tool.definition));
  assert.match(schemas, /imageId/u);
  assert.match(schemas, /replace_image/u);
  assert.doesNotMatch(schemas, /base64|dataUrl/u);
});

test("asking for a picture in everyday words keeps the picture tool", () => {
  for (const prompt of [
    "Draw me a cat in a hat",
    "make a logo for my bakery",
    "Change this photo so the sky is blue",
    "turn this picture into a watercolour",
  ])
    assert.equal(requestsPicture(prompt), true, prompt);
  for (const prompt of ["Fix the failing test", "What's the weather?"])
    assert.equal(requestsPicture(prompt), false, prompt);
  // A change to the picture just made, however it is put.
  const made = [
    { content: "Design a logo for my dog walking business", role: "user" },
    { content: "Here's your new logo!", role: "assistant" },
  ] as const;
  for (const prompt of [
    "Make the background dark green",
    "ok now add a hat",
    "Bigger please",
    "Can you use blue instead?",
  ]) {
    assert.equal(requestsPicture(prompt, made), true, prompt);
    assert.equal(requestsPicture(prompt), false, prompt);
  }
  assert.equal(requestsPicture("What's the weather?", made), false);
  const tools = [
    ...Array.from({ length: 40 }, (_, index) => ({ name: `other.${index}` })),
    { name: "media.generate_image" },
  ];
  const kept = filterToolsForProfile(
    tools as never,
    { chatMode: "auto", isLocalModel: true, profileId: "full" } as never,
    { maxLocalTools: 8, prompt: "Draw me a cat in a hat" },
  );
  assert.ok(
    kept.some((tool: { name: string }) => tool.name === "media.generate_image"),
  );
});

/** The start of a JPEG with a note saying which way up it goes. */
function phonePhoto(orientation: number, little: boolean): Uint8Array {
  const tiff = Buffer.alloc(26);
  tiff.write(little ? "II" : "MM", 0, "latin1");
  const u16 = (value: number, at: number) =>
    little ? tiff.writeUInt16LE(value, at) : tiff.writeUInt16BE(value, at);
  const u32 = (value: number, at: number) =>
    little ? tiff.writeUInt32LE(value, at) : tiff.writeUInt32BE(value, at);
  u16(42, 2);
  u32(8, 4);
  u16(1, 8);
  u16(0x0112, 10);
  u16(3, 12);
  u32(1, 14);
  u16(orientation, 18);
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(body.length + 2);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe1]),
      length,
      body,
      Buffer.from([0xff, 0xda, 0, 2]),
    ]),
  );
}

test("a phone photo is turned the right way up", () => {
  for (const little of [true, false]) {
    assert.equal(quarterTurns(phonePhoto(1, little)), 0);
    assert.equal(quarterTurns(phonePhoto(6, little)), 1);
    assert.equal(quarterTurns(phonePhoto(3, little)), 2);
    assert.equal(quarterTurns(phonePhoto(8, little)), 3);
  }
  assert.equal(quarterTurns(png(2, 2)), 0);
  // Two wide, one high: A B. Turned clockwise it is A above B.
  const row = Buffer.from([1, 1, 1, 1, 2, 2, 2, 2]);
  const turned = turnPixels(row, 2, 1, 1);
  assert.deepEqual([turned.width, turned.height], [1, 2]);
  assert.deepEqual([...turned.pixels], [1, 1, 1, 1, 2, 2, 2, 2]);
  assert.deepEqual(
    [...turnPixels(row, 2, 1, 3).pixels],
    [2, 2, 2, 2, 1, 1, 1, 1],
  );
  assert.deepEqual(
    [...turnPixels(row, 2, 1, 2).pixels],
    [2, 2, 2, 2, 1, 1, 1, 1],
  );
  const image = (width: number, height: number): NativeImageLikeV1 => ({
    getSize: () => ({ height, width }),
    isEmpty: () => false,
    resize: () => image(width, height),
    toBitmap: () => Buffer.alloc(width * height * 4),
    toJPEG: () => Buffer.from(`${width}x${height}`),
  });
  const factory = {
    createFromBitmap: (
      _pixels: Buffer,
      size: { readonly height: number; readonly width: number },
    ) => image(size.width, size.height),
    createFromBuffer: () => image(4, 3),
  };
  assert.equal(
    Buffer.from(uprightPhoto(factory, phonePhoto(6, true))!).toString(),
    "3x4",
  );
  assert.equal(uprightPhoto(factory, phonePhoto(1, true)), undefined);
});
