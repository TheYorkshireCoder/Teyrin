import type {
  CanonicalScopeV2,
  TemplateDefinitionV1,
} from "@teyrin/contracts" with { "resolution-mode": "import" };

const PROJECT_BRIEF_TEMPLATE_BASE64 =
  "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";

export function projectBriefTemplateBytes(): Uint8Array {
  return Buffer.from(PROJECT_BRIEF_TEMPLATE_BASE64, "base64");
}

export function projectBriefTemplateDefinition(
  scope: CanonicalScopeV2,
): TemplateDefinitionV1 {
  return {
    approvedAt: "2026-08-13T19:00:00.000Z",
    contractVersion: "2026-08-13",
    fields: [
      {
        fieldId: "project_name",
        kind: "text",
        label: "Project name",
        maximumCharacters: 200,
        required: true,
      },
      {
        fieldId: "overview",
        kind: "multiline",
        label: "Overview",
        maximumCharacters: 2_000,
        required: true,
      },
      {
        fieldId: "priorities",
        kind: "list",
        label: "Priorities",
        maximumCharacters: 2_000,
        required: true,
      },
      {
        fieldId: "next_steps",
        kind: "multiline",
        label: "Next steps",
        maximumCharacters: 2_000,
        required: true,
      },
    ],
    name: "Teyrin project brief",
    protectedParts: [
      {
        partName: "word/styles.xml",
        sha256:
          "ed8b3e70585cc53156c708c08880108bf2b34b6ed2571e8d9963c70f15babb52",
      },
      {
        partName: "word/header1.xml",
        sha256:
          "3ac5efa3c4bd264dc3e1f7b8edb8ecdf5fe82dbc565df02a6906c417487e88e6",
      },
      {
        partName: "word/footer1.xml",
        sha256:
          "e44c21fd7881f8bc1f57cac77fef6119c34fa3eecb691fac810973c6321f4d05",
      },
    ],
    scope,
    sourceSha256:
      "60d836c5575b711ebd872c46ff32703290c565eca45106fd7a54ed8c4799e4f7",
    status: "approved",
    templateId: "teyrin_project_brief_v1",
  };
}
