import { isAbsolute, sep } from "node:path";

import type {
  ChatRunArtifactLocatorV1,
  DataClassification,
  JsonObject,
} from "@teyrin/contracts" with { "resolution-mode": "import" };

import type { CheckpointActorV1, CodeWorkspaces } from "./code-workspaces.js";
import { pathInside, withoutFolderName } from "./code-tools.js";

/*
 * Puts finished documents in the folder a chat has open, when the person asks
 * for them there. The checked copy always stays in the chat as well.
 */

export interface FolderDocumentV1 {
  readonly bytes: Uint8Array;
  readonly fileName: string;
}

/** Saves the files a tool just made, and says in words where they went. */
export type SaveToFolderV1 = (
  locators: readonly ChatRunArtifactLocatorV1[],
  saveTo: string,
  classification: DataClassification | undefined,
) => Promise<string>;

/** How a save that did not happen begins, for the model to pass on. */
export const NOT_SAVED = "Not saved in the project folder";

const DOCUMENT_EXTENSION =
  /\.(?:csv|docx|html|jsonl?|md|mmd|pdf|png|pptx|svg|toml|tsv|txt|xer|xlsx|xml|xsd|ya?ml)$/iu;

const extensionOf = (name: string) =>
  name.slice(name.lastIndexOf(".") + 1).toLowerCase();

/** The type of file a requested name asks for, such as docx. */
export function documentTypeOf(saveTo: string): string | undefined {
  const match = DOCUMENT_EXTENSION.exec(saveTo.trim());
  return match ? extensionOf(match[0]) : undefined;
}

/** Asks for the type the name calls for, when a tool can make several. */
export function withTypeOf(
  args: JsonObject,
  saveTo: string,
  offered: readonly string[],
): JsonObject {
  const type = documentTypeOf(saveTo);
  const format = offered.find(
    (entry) => entry === type || entry.endsWith(`_${type}`),
  );
  const formats = Array.isArray(args["formats"]) ? args["formats"] : [];
  return format && !formats.includes(format)
    ? { ...args, formats: [...formats, format] }
    : args;
}

/**
 * Saves documents into the workspace. When the name asks for one type and
 * that type was made, only that file is saved; otherwise all of them are,
 * each with its own ending.
 */
export async function saveDocumentsToFolder(input: {
  readonly actor?: CheckpointActorV1;
  /** The highest label of the chat so far and of the files. */
  readonly classification: DataClassification;
  readonly documents: readonly FolderDocumentV1[];
  /** The chat, so a later version can take the place of its own earlier one. */
  readonly owner: string;
  /** Where the folder is on this computer, if it is. */
  readonly root?: string;
  readonly saveTo: string;
  readonly workspaceId: string;
  readonly workspaces: Pick<CodeWorkspaces, "saveDocument">;
}): Promise<{ readonly message: string; readonly paths: readonly string[] }> {
  // Online models may read the folder later, so what must stay on this
  // computer is only put there by the person, with Save as (F01).
  if (input.classification === "restricted")
    return {
      message: `${NOT_SAVED}: it holds restricted material. The file is in the chat, where the person can choose Save as.`,
      paths: [],
    };
  const given = input.saveTo.trim();
  const inside = !input.root
    ? undefined
    : isAbsolute(given)
      ? pathInside(input.root, given)
      : withoutFolderName(input.root, given);
  const path = (inside ?? given).replaceAll(sep, "/");
  const wantedType = documentTypeOf(path);
  const matching = input.documents.filter(
    (file) => extensionOf(file.fileName) === wantedType,
  );
  const paths: string[] = [];
  const said: string[] = [];
  for (const file of matching.length > 0 ? matching : input.documents) {
    const saved = await input.workspaces.saveDocument(
      input.workspaceId,
      {
        bytes: file.bytes,
        extension: extensionOf(file.fileName),
        fileName: file.fileName,
        path:
          wantedType && matching.length === 0
            ? path.replace(DOCUMENT_EXTENSION, "")
            : path,
      },
      input.owner,
      input.actor,
    );
    paths.push(saved.path);
    said.push(
      saved.replaced
        ? `Saved in the project folder as "${saved.path}", in place of the version you saved there before.`
        : saved.path === saved.wanted
          ? `Saved in the project folder as "${saved.path}".`
          : `The project folder already has a file called "${saved.wanted}", which was left alone, so this one is saved as "${saved.path}". Tell the person.`,
    );
  }
  if (wantedType && matching.length === 0)
    said.push(`No .${wantedType} file was made.`);
  return { message: said.join(" "), paths };
}
