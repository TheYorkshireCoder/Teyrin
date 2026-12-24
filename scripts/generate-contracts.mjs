import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const schemaPath = join(
  repositoryRoot,
  "packages",
  "contracts",
  "schemas",
  "health.schema.json",
);
const outputPath = join(
  repositoryRoot,
  "packages",
  "contracts",
  "src",
  "generated",
  "health.ts",
);
const checkOnly = process.argv.includes("--check");

const schema = JSON.parse(await readFile(schemaPath, "utf8"));
const properties = Object.entries(schema.properties ?? {});

function toType(property) {
  if (property.enum) {
    return property.enum.map((value) => JSON.stringify(value)).join(" | ");
  }
  if (property.type === "string") {
    return "string";
  }
  throw new Error(`Unsupported schema property: ${JSON.stringify(property)}`);
}

const contents = `/**\n * Generated from packages/contracts/schemas/health.schema.json.\n * Do not edit manually; run pnpm generate.\n */\nexport interface ${schema.title} {\n${properties.map(([name, property]) => `  ${name}${schema.required?.includes(name) ? "" : "?"}: ${toType(property)};`).join("\n")}\n}\n`;

if (checkOnly) {
  const existing = await readFile(outputPath, "utf8").catch(() => null);
  if (existing !== contents) {
    throw new Error("Generated contracts are stale. Run pnpm generate.");
  }
} else {
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, contents, "utf8");
}
