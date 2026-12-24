from __future__ import annotations

import hashlib
import importlib.util
import io
import unittest
import zipfile
from pathlib import Path


WORKER_PATH = Path(__file__).with_name("document-worker.py")
SPEC = importlib.util.spec_from_file_location("teyrin_document_worker", WORKER_PATH)
assert SPEC is not None and SPEC.loader is not None
worker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(worker)


def make_docx(*, external: bool = False, active_name: str | None = None) -> bytes:
    relationship = (
        '<Relationship Id="rId9" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" '
        'Target="https://example.test" TargetMode="External"/>'
        if external
        else ""
    )
    document = b"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:sdt><w:sdtPr><w:tag w:val="teyrin:field:project_name"/></w:sdtPr>
  <w:sdtContent><w:p><w:r><w:t>PLACEHOLDER</w:t></w:r></w:p></w:sdtContent></w:sdt>
  <w:sectPr/></w:body>
</w:document>"""
    content_types = b"""<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>"""
    root_rels = b"""<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"""
    document_rels = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        f"{relationship}</Relationships>"
    ).encode()
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", content_types)
        archive.writestr("_rels/.rels", root_rels)
        archive.writestr("word/document.xml", document)
        archive.writestr("word/_rels/document.xml.rels", document_rels)
        archive.writestr("word/styles.xml", b"<styles>teyrin-brand</styles>")
        if active_name:
            archive.writestr(active_name, b"active")
    return output.getvalue()


class DocumentWorkerValidationTest(unittest.TestCase):
    def test_builds_bounded_spreadsheet_and_presentation_sources(self) -> None:
        spreadsheet = worker.spreadsheet_fods(
            {
                "kind": "spreadsheet",
                "title": "Gapton & Hall",
                "sheetName": "Plan",
                "columns": ["Action", "Owner"],
                "rows": [["Review <scope>", "Alex"]],
            }
        )
        self.assertIn(b"Gapton &amp; Hall", spreadsheet)
        self.assertIn(b"Review &lt;scope&gt;", spreadsheet)
        presentation = worker.presentation_fodp(
            {
                "kind": "presentation",
                "title": "Gapton Hall",
                "subtitle": "Delivery plan",
                "slides": [{"title": "Priorities", "bullets": ["Safety", "Programme"]}],
            }
        )
        self.assertIn(b"Gapton Hall", presentation)
        self.assertIn("• Safety".encode(), presentation)

    def test_rejects_generated_content_over_policy(self) -> None:
        with self.assertRaisesRegex(worker.WorkerDenied, "spreadsheet_columns"):
            worker.spreadsheet_fods(
                {
                    "kind": "spreadsheet",
                    "title": "Plan",
                    "sheetName": "Plan",
                    "columns": [],
                    "rows": [],
                }
            )

    def test_accepts_bounded_content_control_template(self) -> None:
        data = make_docx()
        _, parts = worker.validate_docx(data, 1_000_000)
        self.assertEqual(worker.content_control_fields(parts["word/document.xml"]), ["project_name"])

    def test_maps_only_declared_content_and_preserves_brand_part(self) -> None:
        data = make_docx()
        styles_hash = hashlib.sha256(b"<styles>teyrin-brand</styles>").hexdigest()
        request = {
            "limits": {"maximumExpandedBytes": 1_000_000},
            "fieldValues": [{"fieldId": "project_name", "value": "Westfield House"}],
            "templateDefinition": {
                "fields": [
                    {
                        "fieldId": "project_name",
                        "kind": "text",
                        "required": True,
                    }
                ],
                "protectedParts": [
                    {"partName": "word/styles.xml", "sha256": styles_hash}
                ],
                "sourceSha256": hashlib.sha256(data).hexdigest(),
            },
        }
        mapped = worker.map_docx(data, request)
        _, parts = worker.validate_docx(mapped, 1_000_000)
        self.assertIn(b"Westfield House", parts["word/document.xml"])
        self.assertNotIn(b"PLACEHOLDER", parts["word/document.xml"])
        self.assertEqual(hashlib.sha256(parts["word/styles.xml"]).hexdigest(), styles_hash)

    def test_rejects_external_relationships_and_active_parts(self) -> None:
        with self.assertRaisesRegex(worker.WorkerDenied, "external_relationship"):
            worker.validate_docx(make_docx(external=True), 1_000_000)
        with self.assertRaisesRegex(worker.WorkerDenied, "active_part"):
            worker.validate_docx(make_docx(active_name="word/vbaProject.bin"), 1_000_000)

    def test_rejects_zip_traversal_and_compression_bombs(self) -> None:
        traversal = io.BytesIO()
        with zipfile.ZipFile(traversal, "w") as archive:
            archive.writestr("../escape", b"bad")
        with self.assertRaisesRegex(worker.WorkerDenied, "entry_name"):
            worker.validate_docx(traversal.getvalue(), 1_000_000)

        bomb = io.BytesIO()
        with zipfile.ZipFile(bomb, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("[Content_Types].xml", b"x" * 1_100_000)
            archive.writestr("_rels/.rels", b"<Relationships/>")
            archive.writestr("word/document.xml", b"<document/>")
        with self.assertRaises(worker.WorkerDenied):
            worker.validate_docx(bomb.getvalue(), 2_000_000)


    def test_render_input_allows_hyperlinks_but_not_other_external_parts(self) -> None:
        # A plain hyperlink is allowed in a file Teyrin renders; nothing follows it.
        worker.validate_office_input(make_docx(external=True), "docx", 1_000_000)
        linked_image = make_docx(external=True)
        archive = io.BytesIO()
        with zipfile.ZipFile(io.BytesIO(linked_image)) as source, zipfile.ZipFile(archive, "w") as target:
            for item in source.infolist():
                content = source.read(item)
                if item.filename == "word/_rels/document.xml.rels":
                    content = content.replace(b"relationships/hyperlink", b"relationships/image")
                target.writestr(item, content)
        with self.assertRaisesRegex(worker.WorkerDenied, "office_external_relationship"):
            worker.validate_office_input(archive.getvalue(), "docx", 1_000_000)
        with self.assertRaisesRegex(worker.WorkerDenied, "office_active_part"):
            worker.validate_office_input(make_docx(active_name="word/vbaProject.bin"), "docx", 1_000_000)
        with self.assertRaisesRegex(worker.WorkerDenied, "office_required_part"):
            worker.validate_office_input(make_docx(), "xlsx", 1_000_000)
        with self.assertRaisesRegex(worker.WorkerDenied, "office_format"):
            worker.validate_office_input(make_docx(), "docm", 1_000_000)

    def test_render_input_allows_only_a_chart_data_workbook_as_an_embedding(self) -> None:
        def deck(embedded_name: str, embedded: bytes) -> bytes:
            output = io.BytesIO()
            with zipfile.ZipFile(output, "w") as archive:
                archive.writestr("[Content_Types].xml", b'<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
                archive.writestr("_rels/.rels", b'<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>')
                archive.writestr("ppt/presentation.xml", b"<p:presentation xmlns:p=\"p\"/>")
                archive.writestr(embedded_name, embedded)
            return output.getvalue()

        def workbook(extra: str | None = None) -> bytes:
            output = io.BytesIO()
            with zipfile.ZipFile(output, "w") as archive:
                archive.writestr("[Content_Types].xml", b'<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
                archive.writestr("xl/workbook.xml", b"<workbook/>")
                if extra:
                    archive.writestr(extra, b"active")
            return output.getvalue()

        worker.validate_office_input(deck("ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx", workbook()), "pptx", 1_000_000)
        with self.assertRaisesRegex(worker.WorkerDenied, "office_active_part"):
            worker.validate_office_input(deck("ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx", workbook("xl/vbaProject.bin")), "pptx", 1_000_000)
        with self.assertRaisesRegex(worker.WorkerDenied, "office_active_part"):
            worker.validate_office_input(deck("ppt/embeddings/oleObject1.bin", b"ole"), "pptx", 1_000_000)

    def test_render_recipe_is_bound_to_its_contract_version(self) -> None:
        request = {
            "artifactId": "artifact_1",
            "contractVersion": "2026-08-14",
            "format": "docx",
            "idempotencyKey": "job_1",
            "inputBytesBase64": "",
            "limits": {},
            "recipe": "office.render-v3",
            "taskId": "task_1",
            "versionId": "version_1",
        }
        with self.assertRaisesRegex(worker.WorkerDenied, "request_contract"):
            worker.execute(request)

    def test_missing_renderer_is_reported_as_renderer_missing(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(worker.WorkerDenied, "renderer_missing"):
                worker.run_fixed(
                    ["/nonexistent/teyrin/libreoffice", "--version"],
                    Path(directory),
                    5,
                )


if __name__ == "__main__":
    unittest.main()
