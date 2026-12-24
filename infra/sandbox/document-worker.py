#!/usr/bin/python3
"""Teyrin Epic 10 fixed-recipe document worker.

The process runs as the dedicated non-root `teyrin` user in a new network and
PID namespace. It accepts one versioned JSON request on stdin and emits one
versioned JSON result on stdout. No command, path, environment or destination
is caller controlled.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zipfile
from xml.sax.saxutils import escape
from pathlib import Path, PurePosixPath
from typing import Any
from xml.etree import ElementTree as ET

CONTRACT_VERSION = "2026-08-13"
GENERATED_CONTRACT_VERSION = "2026-08-14"
RENDER_CONTRACT_VERSION = "2026-10-22"
WORKER_VERSION = "1.2.0"
HYPERLINK_RELATIONSHIP = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink"
OFFICE_REQUIRED_PART = {
    "docx": "word/document.xml",
    "pptx": "ppt/presentation.xml",
    "xlsx": "xl/workbook.xml",
}
MAX_REQUEST_BYTES = 12_000_000
MAX_ZIP_ENTRIES = 2_048
MAX_XML_BYTES = 16_777_216
MAX_STDERR_BYTES = 65_536
W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
NS = {"w": W_NS}
FIELD_PREFIX = "teyrin:field:"
SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
ACTIVE_PDF_MARKERS = (
    b"/JavaScript",
    b"/JS",
    b"/Launch",
    b"/EmbeddedFile",
    b"/Filespec",
    b"/OpenAction",
    b"/AA",
)
GENERATED_PDF_ACTIVE_MARKERS = tuple(
    marker for marker in ACTIVE_PDF_MARKERS if marker not in (b"/OpenAction", b"/AA")
)


class WorkerDenied(Exception):
    pass


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def decode_request() -> dict[str, Any]:
    raw = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
    if not raw or len(raw) > MAX_REQUEST_BYTES:
        raise WorkerDenied("request_size")
    try:
        value = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise WorkerDenied("request_json") from exc
    if not isinstance(value, dict) or value.get("contractVersion") not in (
        CONTRACT_VERSION,
        GENERATED_CONTRACT_VERSION,
        RENDER_CONTRACT_VERSION,
    ):
        raise WorkerDenied("request_contract")
    return value


def require_identifier(value: Any, label: str) -> str:
    if not isinstance(value, str) or SAFE_NAME.fullmatch(value) is None:
        raise WorkerDenied(label)
    return value


def decode_input(request: dict[str, Any]) -> bytes:
    encoded = request.get("inputBytesBase64")
    if not isinstance(encoded, str):
        raise WorkerDenied("input_shape")
    try:
        data = base64.b64decode(encoded, validate=True)
    except ValueError as exc:
        raise WorkerDenied("input_base64") from exc
    maximum = int(request.get("limits", {}).get("maximumInputBytes", 0))
    if not data or maximum <= 0 or len(data) > maximum:
        raise WorkerDenied("input_limit")
    return data


def safe_zip_name(name: str) -> bool:
    if not name or "\\" in name or "\x00" in name or ":" in name:
        return False
    path = PurePosixPath(name)
    return not path.is_absolute() and all(part not in ("", ".", "..") for part in path.parts)


def validate_docx(data: bytes, maximum_expanded: int) -> tuple[zipfile.ZipFile, dict[str, bytes]]:
    try:
        archive = zipfile.ZipFile(io.BytesIO(data), "r")
    except zipfile.BadZipFile as exc:
        raise WorkerDenied("docx_zip") from exc
    infos = archive.infolist()
    if not infos or len(infos) > MAX_ZIP_ENTRIES:
        raise WorkerDenied("docx_entry_count")
    names: set[str] = set()
    total = 0
    parts: dict[str, bytes] = {}
    for info in infos:
        if info.filename in names or not safe_zip_name(info.filename):
            raise WorkerDenied("docx_entry_name")
        names.add(info.filename)
        if info.flag_bits & 0x1:
            raise WorkerDenied("docx_encrypted")
        total += info.file_size
        if total > maximum_expanded or info.file_size > maximum_expanded:
            raise WorkerDenied("docx_expanded_limit")
        if info.file_size > 1_048_576 and info.compress_size * 200 < info.file_size:
            raise WorkerDenied("docx_compression_ratio")
        part = archive.read(info)
        if len(part) != info.file_size:
            raise WorkerDenied("docx_entry_size")
        parts[info.filename] = part
    for required in ("[Content_Types].xml", "_rels/.rels", "word/document.xml"):
        if required not in parts:
            raise WorkerDenied("docx_required_part")
    reject_active_docx(parts)
    return archive, parts


def reject_active_docx(parts: dict[str, bytes]) -> None:
    lower_names = [name.lower() for name in parts]
    forbidden_names = ("vbaproject", "activex", "embeddings/", "oleobject", "customui/")
    if any(any(marker in name for marker in forbidden_names) for name in lower_names):
        raise WorkerDenied("docx_active_part")
    content_types = parts["[Content_Types].xml"].lower()
    for marker in (b"macroenabled", b"vbaproject", b"activex", b"oleobject"):
        if marker in content_types:
            raise WorkerDenied("docx_active_content_type")
    for name, content in parts.items():
        if name.endswith(".rels"):
            root = parse_xml(content, "docx_relationships")
            for relationship in root:
                if relationship.attrib.get("TargetMode", "").lower() == "external":
                    raise WorkerDenied("docx_external_relationship")
        if name.endswith(".xml"):
            lower = content.lower()
            if b"<w:altchunk" in lower or b"<o:oleobject" in lower or b"<w:object" in lower:
                raise WorkerDenied("docx_active_xml")
            root = parse_xml(content, "docx_xml")
            active_elements = {"altchunk", "object", "oleobject"}
            if any(element.tag.rsplit("}", 1)[-1].lower() in active_elements for element in root.iter()):
                raise WorkerDenied("docx_active_xml")
            for marker in (b"ddeauto", b" dde ", b"includetext", b"includepicture"):
                if marker in lower:
                    raise WorkerDenied("docx_active_field")


def parse_xml(content: bytes, label: str) -> ET.Element:
    if len(content) > MAX_XML_BYTES or b"<!DOCTYPE" in content.upper() or b"<!ENTITY" in content.upper():
        raise WorkerDenied(label)
    try:
        return ET.fromstring(content)
    except ET.ParseError as exc:
        raise WorkerDenied(label) from exc


def content_control_fields(document_xml: bytes) -> list[str]:
    root = parse_xml(document_xml, "docx_document_xml")
    fields: list[str] = []
    for control in root.findall(".//w:sdt", NS):
        tag = control.find("./w:sdtPr/w:tag", NS)
        value = tag.attrib.get(f"{{{W_NS}}}val", "") if tag is not None else ""
        if value.startswith(FIELD_PREFIX):
            field = value[len(FIELD_PREFIX) :]
            require_identifier(field, "docx_field_id")
            fields.append(field)
    if len(fields) != len(set(fields)):
        raise WorkerDenied("docx_duplicate_field")
    return fields


def text_node(text: str) -> ET.Element:
    run = ET.Element(f"{{{W_NS}}}r")
    segments = text.split("\n")
    for index, segment in enumerate(segments):
        if index:
            ET.SubElement(run, f"{{{W_NS}}}br")
        node = ET.SubElement(run, f"{{{W_NS}}}t")
        if segment.startswith(" ") or segment.endswith(" "):
            node.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
        node.text = segment
    return run


def mapped_text(value: Any, kind: str) -> str:
    if kind in ("text", "multiline") and isinstance(value, str):
        return value
    if kind == "list" and isinstance(value, list) and all(isinstance(item, str) for item in value):
        return "\n".join(f"\u2022 {item}" for item in value)
    if kind == "table" and isinstance(value, list):
        rows: list[str] = []
        for row in value:
            if not isinstance(row, list) or not all(isinstance(cell, str) for cell in row):
                raise WorkerDenied("docx_field_kind")
            rows.append("\t".join(row))
        return "\n".join(rows)
    raise WorkerDenied("docx_field_kind")


def map_docx(data: bytes, request: dict[str, Any]) -> bytes:
    limits = request["limits"]
    archive, parts = validate_docx(data, int(limits["maximumExpandedBytes"]))
    template = request.get("templateDefinition")
    if not isinstance(template, dict) or sha256(data) != template.get("sourceSha256"):
        raise WorkerDenied("template_source_hash")
    protected = template.get("protectedParts")
    if not isinstance(protected, list) or not protected:
        raise WorkerDenied("template_protected_parts")
    for entry in protected:
        if not isinstance(entry, dict) or entry.get("partName") not in parts:
            raise WorkerDenied("template_protected_part")
        if sha256(parts[entry["partName"]]) != entry.get("sha256"):
            raise WorkerDenied("template_protected_hash")

    fields = template.get("fields")
    values = request.get("fieldValues")
    if not isinstance(fields, list) or not isinstance(values, list):
        raise WorkerDenied("template_mapping")
    definitions = {field.get("fieldId"): field for field in fields if isinstance(field, dict)}
    mapped = {value.get("fieldId"): value.get("value") for value in values if isinstance(value, dict)}
    root = parse_xml(parts["word/document.xml"], "docx_document_xml")
    seen: set[str] = set()
    for control in root.findall(".//w:sdt", NS):
        tag = control.find("./w:sdtPr/w:tag", NS)
        tag_value = tag.attrib.get(f"{{{W_NS}}}val", "") if tag is not None else ""
        if not tag_value.startswith(FIELD_PREFIX):
            continue
        field_id = tag_value[len(FIELD_PREFIX) :]
        definition = definitions.get(field_id)
        if not isinstance(definition, dict):
            raise WorkerDenied("template_undeclared_field")
        value = mapped.get(field_id, "")
        if definition.get("required") is True and field_id not in mapped:
            raise WorkerDenied("template_required_field")
        content = control.find("./w:sdtContent", NS)
        if content is None:
            raise WorkerDenied("template_content_control")
        for child in list(content):
            content.remove(child)
        paragraph = ET.SubElement(content, f"{{{W_NS}}}p")
        paragraph.append(text_node(mapped_text(value, str(definition.get("kind")))))
        seen.add(field_id)
    if set(definitions) != seen:
        raise WorkerDenied("template_unresolved_field")
    document_xml = ET.tostring(root, encoding="utf-8", xml_declaration=True)
    if b"{{" in document_xml or b"}}" in document_xml:
        raise WorkerDenied("template_literal_placeholder")

    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as destination:
        for info in archive.infolist():
            content = document_xml if info.filename == "word/document.xml" else parts[info.filename]
            destination.writestr(info, content)
    rendered = output.getvalue()
    _, rendered_parts = validate_docx(rendered, int(limits["maximumExpandedBytes"]))
    for entry in protected:
        name = entry["partName"]
        if sha256(rendered_parts[name]) != entry["sha256"]:
            raise WorkerDenied("template_branding_changed")
    return rendered


def fixed_environment(job_dir: Path) -> dict[str, str]:
    return {
        "HOME": str(job_dir),
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "PATH": "/usr/bin:/bin",
        "TMPDIR": str(job_dir),
    }


def run_fixed(arguments: list[str], job_dir: Path, timeout_seconds: int) -> subprocess.CompletedProcess[bytes]:
    try:
        completed = subprocess.run(
            arguments,
            cwd=job_dir,
            env=fixed_environment(job_dir),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout_seconds,
            check=False,
        )
    except FileNotFoundError as exc:
        # LibreOffice or poppler-utils is not installed in the sandbox.
        raise WorkerDenied("renderer_missing") from exc
    except subprocess.TimeoutExpired as exc:
        raise WorkerDenied("tool_timeout") from exc
    except OSError as exc:
        raise WorkerDenied("tool_execution") from exc
    if completed.returncode != 0 or len(completed.stderr) > MAX_STDERR_BYTES:
        raise WorkerDenied("tool_rejected")
    return completed


def validate_pdf(
    data: bytes,
    job_dir: Path,
    maximum_pages: int,
    timeout_seconds: int,
    *,
    generated_by_worker: bool = False,
) -> int:
    active_markers = GENERATED_PDF_ACTIVE_MARKERS if generated_by_worker else ACTIVE_PDF_MARKERS
    if not data.startswith(b"%PDF-") or any(marker in data for marker in active_markers):
        raise WorkerDenied("pdf_active_or_invalid")
    pdf_path = job_dir / "document.pdf"
    pdf_path.write_bytes(data)
    info = run_fixed(["/usr/bin/pdfinfo", str(pdf_path)], job_dir, timeout_seconds).stdout.decode(
        "utf-8", "strict"
    )
    if re.search(r"^Encrypted:\s+yes", info, re.MULTILINE | re.IGNORECASE):
        raise WorkerDenied("pdf_encrypted")
    match = re.search(r"^Pages:\s+(\d+)$", info, re.MULTILINE)
    if match is None:
        raise WorkerDenied("pdf_page_count")
    pages = int(match.group(1))
    if pages < 1 or pages > maximum_pages:
        raise WorkerDenied("pdf_page_limit")
    attachments = run_fixed(["/usr/bin/pdfdetach", "-list", str(pdf_path)], job_dir, timeout_seconds)
    attachment_text = (attachments.stdout + attachments.stderr).decode("utf-8", "ignore")
    if "0 embedded files" not in attachment_text.lower():
        raise WorkerDenied("pdf_attachment")
    return pages


def convert_and_render(docx: bytes, request: dict[str, Any], job_dir: Path) -> tuple[bytes, list[bytes]]:
    timeout_seconds = max(1, min(120, int(request["limits"]["timeoutMs"]) // 1000))
    input_path = job_dir / "document.docx"
    input_path.write_bytes(docx)
    profile = job_dir / "libreoffice-profile"
    profile.mkdir(mode=0o700)
    run_fixed(
        [
            "/usr/bin/libreoffice",
            "--headless",
            "--nologo",
            "--nodefault",
            "--nolockcheck",
            "--nofirststartwizard",
            f"-env:UserInstallation=file://{profile}",
            "--convert-to",
            "pdf",
            "--outdir",
            str(job_dir),
            str(input_path),
        ],
        job_dir,
        timeout_seconds,
    )
    pdf = (job_dir / "document.pdf").read_bytes()
    page_count = validate_pdf(
        pdf,
        job_dir,
        int(request["limits"]["maximumPages"]),
        timeout_seconds,
        generated_by_worker=True,
    )
    run_fixed(
        [
            "/usr/bin/pdftoppm",
            "-png",
            "-r",
            "110",
            "-f",
            "1",
            "-l",
            str(page_count),
            str(job_dir / "document.pdf"),
            str(job_dir / "page"),
        ],
        job_dir,
        timeout_seconds,
    )
    pages = [(job_dir / f"page-{number}.png").read_bytes() for number in range(1, page_count + 1)]
    return pdf, pages


def bounded_string(value: Any, label: str, maximum: int, *, allow_empty: bool = False) -> str:
    if not isinstance(value, str) or len(value) > maximum or (not allow_empty and not value.strip()):
        raise WorkerDenied(label)
    if any(ord(character) < 32 and character not in "\t\n\r" for character in value):
        raise WorkerDenied(label)
    return value


def spreadsheet_fods(content: Any) -> bytes:
    if not isinstance(content, dict) or content.get("kind") != "spreadsheet":
        raise WorkerDenied("spreadsheet_content")
    title = bounded_string(content.get("title"), "spreadsheet_title", 160)
    sheet_name = bounded_string(content.get("sheetName"), "spreadsheet_sheet", 31)
    columns = content.get("columns")
    rows = content.get("rows")
    if not isinstance(columns, list) or not 1 <= len(columns) <= 24:
        raise WorkerDenied("spreadsheet_columns")
    safe_columns = [bounded_string(column, "spreadsheet_column", 120) for column in columns]
    if not isinstance(rows, list) or len(rows) > 500:
        raise WorkerDenied("spreadsheet_rows")
    safe_rows: list[list[str]] = []
    for row in rows:
        if not isinstance(row, list) or len(row) != len(safe_columns):
            raise WorkerDenied("spreadsheet_row_width")
        safe_rows.append(
            [bounded_string(cell, "spreadsheet_cell", 1000, allow_empty=True) for cell in row]
        )

    def cell(value: str, style: str = "") -> str:
        style_name = f' table:style-name="{style}"' if style else ""
        return (
            f'<table:table-cell{style_name} office:value-type="string">'
            f"<text:p>{escape(value)}</text:p></table:table-cell>"
        )

    title_row = (
        '<table:table-row table:style-name="title-row">'
        f'<table:table-cell table:style-name="title-cell" table:number-columns-spanned="{len(safe_columns)}" office:value-type="string">'
        f"<text:p>{escape(title)}</text:p></table:table-cell>"
        + '<table:covered-table-cell/>' * (len(safe_columns) - 1)
        + "</table:table-row>"
    )
    header_row = "<table:table-row>" + "".join(cell(value, "header-cell") for value in safe_columns) + "</table:table-row>"
    body_rows = "".join(
        "<table:table-row>" + "".join(cell(value, "body-cell") for value in row) + "</table:table-row>"
        for row in safe_rows
    )
    maximum_lengths = [
        max([len(safe_columns[index]), *[len(row[index]) for row in safe_rows]])
        for index in range(len(safe_columns))
    ]
    preferred_widths = [max(1.4, min(7.2, 1 + (length * 0.28))) for length in maximum_lengths]
    # LibreOffice's default portrait page reserves its own margins. Keep the
    # full table below the verified printable width so it cannot spill a final
    # column onto a second PDF page.
    preferred_total = sum(preferred_widths)
    if preferred_total > 16.5:
        scale = 16.5 / preferred_total
        preferred_widths = [max(1.4, width * scale) for width in preferred_widths]
    column_declarations = "".join(
        f'<table:table-column table:style-name="column-{index}"/>'
        for index in range(len(safe_columns))
    )
    column_styles = "".join(
        f'<style:style style:name="column-{index}" style:family="table-column"><style:table-column-properties style:column-width="{width:.2f}cm"/></style:style>'
        for index, width in enumerate(preferred_widths)
    )
    xml = f'''<?xml version="1.0" encoding="UTF-8"?>
<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.spreadsheet">
<office:automatic-styles>
{column_styles}
<style:style style:name="title-cell" style:family="table-cell"><style:table-cell-properties fo:background-color="#0B6E99" fo:padding="0.12cm"/><style:text-properties fo:font-family="Aptos" fo:color="#FFFFFF" fo:font-size="16pt" fo:font-weight="bold"/></style:style>
<style:style style:name="header-cell" style:family="table-cell"><style:table-cell-properties fo:background-color="#D9EFF8" fo:padding="0.08cm"/><style:text-properties fo:font-family="Aptos" fo:font-weight="bold"/></style:style>
<style:style style:name="body-cell" style:family="table-cell"><style:table-cell-properties fo:padding="0.06cm"/><style:text-properties fo:font-family="Aptos"/></style:style>
</office:automatic-styles><office:body><office:spreadsheet><table:table table:name="{escape(sheet_name)}">{column_declarations}{title_row}{header_row}{body_rows}</table:table></office:spreadsheet></office:body></office:document>'''
    return xml.encode("utf-8")


def presentation_fodp(content: Any) -> bytes:
    if not isinstance(content, dict) or content.get("kind") != "presentation":
        raise WorkerDenied("presentation_content")
    title = bounded_string(content.get("title"), "presentation_title", 160)
    subtitle = bounded_string(content.get("subtitle", ""), "presentation_subtitle", 240, allow_empty=True)
    slides = content.get("slides")
    if not isinstance(slides, list) or not 1 <= len(slides) <= 30:
        raise WorkerDenied("presentation_slides")

    safe_slides: list[tuple[str, list[str]]] = []
    for slide in slides:
        if not isinstance(slide, dict):
            raise WorkerDenied("presentation_slide")
        slide_title = bounded_string(slide.get("title"), "presentation_slide_title", 160)
        bullets = slide.get("bullets")
        if not isinstance(bullets, list) or len(bullets) > 12:
            raise WorkerDenied("presentation_bullets")
        safe_slides.append(
            (slide_title, [bounded_string(item, "presentation_bullet", 500) for item in bullets])
        )

    def frame(text: str, x: str, y: str, width: str, height: str, style: str) -> str:
        paragraphs = "".join(
            f"<text:p>{escape(line)}</text:p>" for line in text.split("\n")
        )
        return (
            f'<draw:frame draw:style-name="{style}" svg:x="{x}" svg:y="{y}" svg:width="{width}" svg:height="{height}">'
            f"<draw:text-box>{paragraphs}</draw:text-box></draw:frame>"
        )

    pages = [
        '<draw:page draw:name="Title" draw:master-page-name="Default">'
        + frame(title, "1.4cm", "4.3cm", "25cm", "2.5cm", "Title")
        + frame(subtitle, "1.5cm", "7.3cm", "24cm", "1.5cm", "Subtitle")
        + "</draw:page>"
    ]
    for index, (slide_title, bullets) in enumerate(safe_slides, start=1):
        body = "\n".join(f"\u2022 {item}" for item in bullets)
        pages.append(
            f'<draw:page draw:name="Slide {index}" draw:master-page-name="Default">'
            + frame(slide_title, "1.3cm", "1.1cm", "25cm", "1.8cm", "Heading")
            + frame(body, "1.5cm", "3.5cm", "24cm", "10.5cm", "Body")
            + "</draw:page>"
        )
    xml = f'''<?xml version="1.0" encoding="UTF-8"?>
<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.presentation">
<office:styles>
<style:style style:name="Title" style:family="graphic"><style:graphic-properties draw:fill="none" draw:stroke="none"/><style:text-properties fo:font-family="Aptos" fo:font-size="28pt" fo:font-weight="bold" fo:color="#0B6E99"/></style:style>
<style:style style:name="Subtitle" style:family="graphic"><style:graphic-properties draw:fill="none" draw:stroke="none"/><style:text-properties fo:font-family="Aptos" fo:font-size="15pt" fo:color="#4B6170"/></style:style>
<style:style style:name="Heading" style:family="graphic"><style:graphic-properties draw:fill="none" draw:stroke="none"/><style:text-properties fo:font-family="Aptos" fo:font-size="24pt" fo:font-weight="bold" fo:color="#0B6E99"/></style:style>
<style:style style:name="Body" style:family="graphic"><style:graphic-properties draw:fill="none" draw:stroke="none"/><style:text-properties fo:font-family="Aptos" fo:font-size="17pt" fo:color="#17232B"/></style:style>
</office:styles><office:master-styles><style:master-page style:name="Default"/></office:master-styles><office:body><office:presentation>{''.join(pages)}</office:presentation></office:body></office:document>'''
    return xml.encode("utf-8")


def convert_generated_office(
    source: bytes,
    source_extension: str,
    output_extension: str,
    request: dict[str, Any],
    job_dir: Path,
) -> tuple[bytes, bytes, list[bytes]]:
    timeout_seconds = max(1, min(120, int(request["limits"]["timeoutMs"]) // 1000))
    source_path = job_dir / f"source.{source_extension}"
    source_path.write_bytes(source)
    profile = job_dir / "libreoffice-profile"
    profile.mkdir(mode=0o700)
    common = [
        "/usr/bin/libreoffice",
        "--headless",
        "--nologo",
        "--nodefault",
        "--nolockcheck",
        "--nofirststartwizard",
        f"-env:UserInstallation=file://{profile}",
    ]
    run_fixed(common + ["--convert-to", output_extension, "--outdir", str(job_dir), str(source_path)], job_dir, timeout_seconds)
    output_path = job_dir / f"source.{output_extension}"
    office = output_path.read_bytes()
    run_fixed(common + ["--convert-to", "pdf", "--outdir", str(job_dir), str(output_path)], job_dir, timeout_seconds)
    pdf = (job_dir / "source.pdf").read_bytes()
    page_count = validate_pdf(pdf, job_dir, int(request["limits"]["maximumPages"]), timeout_seconds, generated_by_worker=True)
    run_fixed(["/usr/bin/pdftoppm", "-png", "-r", "110", "-f", "1", "-l", str(page_count), str(job_dir / "document.pdf"), str(job_dir / "page")], job_dir, timeout_seconds)
    pages = [(job_dir / f"page-{number}.png").read_bytes() for number in range(1, page_count + 1)]
    validate_generated_ooxml(office, output_extension, int(request["limits"]["maximumExpandedBytes"]))
    return office, pdf, pages


def validate_generated_ooxml(data: bytes, extension: str, maximum_expanded: int) -> None:
    required = "xl/workbook.xml" if extension == "xlsx" else "ppt/presentation.xml"
    try:
        archive = zipfile.ZipFile(io.BytesIO(data), "r")
    except zipfile.BadZipFile as exc:
        raise WorkerDenied("generated_ooxml_zip") from exc
    total = 0
    names: set[str] = set()
    for info in archive.infolist():
        if info.filename in names or not safe_zip_name(info.filename):
            raise WorkerDenied("generated_ooxml_name")
        names.add(info.filename)
        total += info.file_size
        if total > maximum_expanded or info.flag_bits & 0x1:
            raise WorkerDenied("generated_ooxml_limit")
        lower_name = info.filename.lower()
        if any(marker in lower_name for marker in ("vbaproject", "activex", "embeddings/", "oleobject", "customui/")):
            raise WorkerDenied("generated_ooxml_active")
        content = archive.read(info)
        if lower_name.endswith(".rels"):
            root = parse_xml(content, "generated_ooxml_relationship")
            if any(item.attrib.get("TargetMode", "").lower() == "external" for item in root):
                raise WorkerDenied("generated_ooxml_external")
    if "[Content_Types].xml" not in names or required not in names:
        raise WorkerDenied("generated_ooxml_required")


def validate_office_input(data: bytes, extension: str, maximum_expanded: int, *, nested: bool = False) -> None:
    """Checks an Office file Teyrin built or edited before it is rendered.

    Macros, ActiveX, OLE objects, alternative-format chunks and DDE fields are
    refused. An external relationship is allowed only as a plain hyperlink,
    which nothing follows while rendering. The only embedding allowed is a
    chart's data workbook (an .xlsx, checked the same way, one level deep).
    """
    required = OFFICE_REQUIRED_PART.get(extension)
    if required is None:
        raise WorkerDenied("office_format")
    try:
        archive = zipfile.ZipFile(io.BytesIO(data), "r")
    except zipfile.BadZipFile as exc:
        raise WorkerDenied("office_zip") from exc
    infos = archive.infolist()
    if not infos or len(infos) > MAX_ZIP_ENTRIES:
        raise WorkerDenied("office_entry_count")
    names: set[str] = set()
    total = 0
    for info in infos:
        if info.filename in names or not safe_zip_name(info.filename):
            raise WorkerDenied("office_entry_name")
        names.add(info.filename)
        if info.is_dir():
            # A directory entry carries no content.
            if info.file_size:
                raise WorkerDenied("office_entry_size")
            continue
        if info.flag_bits & 0x1:
            raise WorkerDenied("office_encrypted")
        total += info.file_size
        if total > maximum_expanded or info.file_size > maximum_expanded:
            raise WorkerDenied("office_expanded_limit")
        if info.file_size > 1_048_576 and info.compress_size * 200 < info.file_size:
            raise WorkerDenied("office_compression_ratio")
        lower_name = info.filename.lower()
        chart_data = (
            not nested
            and lower_name.startswith(("ppt/embeddings/", "word/embeddings/"))
            and lower_name.endswith(".xlsx")
        )
        if not chart_data and any(
            marker in lower_name for marker in ("vbaproject", "activex", "embeddings/", "oleobject", "customui/")
        ):
            raise WorkerDenied("office_active_part")
        content = archive.read(info)
        if len(content) != info.file_size:
            raise WorkerDenied("office_entry_size")
        if chart_data:
            validate_office_input(content, "xlsx", maximum_expanded, nested=True)
        elif lower_name.endswith(".rels"):
            root = parse_xml(content, "office_relationships")
            for relationship in root:
                external = relationship.attrib.get("TargetMode", "").lower() == "external"
                if external and relationship.attrib.get("Type") != HYPERLINK_RELATIONSHIP:
                    raise WorkerDenied("office_external_relationship")
        elif lower_name.endswith(".xml"):
            lower = content.lower()
            if b"<w:altchunk" in lower or b"<o:oleobject" in lower or b"<w:object" in lower:
                raise WorkerDenied("office_active_xml")
            for marker in (b"ddeauto", b" dde ", b"includetext", b"includepicture"):
                if marker in lower:
                    raise WorkerDenied("office_active_field")
            parse_xml(content, "office_xml")
            if info.filename == "[Content_Types].xml":
                for marker in (b"macroenabled", b"vbaproject", b"activex", b"oleobject"):
                    if marker in lower:
                        raise WorkerDenied("office_active_content_type")
    if "[Content_Types].xml" not in names or required not in names:
        raise WorkerDenied("office_required_part")


def render_office(data: bytes, extension: str, request: dict[str, Any], job_dir: Path) -> tuple[bytes, list[bytes]]:
    """Renders an Office file to PDF and page images; the file is not changed."""
    timeout_seconds = max(1, min(120, int(request["limits"]["timeoutMs"]) // 1000))
    input_path = job_dir / f"input.{extension}"
    input_path.write_bytes(data)
    profile = job_dir / "libreoffice-profile"
    profile.mkdir(mode=0o700)
    run_fixed(
        [
            "/usr/bin/libreoffice",
            "--headless",
            "--nologo",
            "--nodefault",
            "--nolockcheck",
            "--nofirststartwizard",
            f"-env:UserInstallation=file://{profile}",
            "--convert-to",
            "pdf",
            "--outdir",
            str(job_dir),
            str(input_path),
        ],
        job_dir,
        timeout_seconds,
    )
    pdf = (job_dir / "input.pdf").read_bytes()
    page_count = validate_pdf(
        pdf,
        job_dir,
        int(request["limits"]["maximumPages"]),
        timeout_seconds,
        generated_by_worker=True,
    )
    preview_pages = min(page_count, 12)
    run_fixed(
        ["/usr/bin/pdftoppm", "-png", "-r", "80", "-f", "1", "-l", str(preview_pages), str(job_dir / "document.pdf"), str(job_dir / "page")],
        job_dir,
        timeout_seconds,
    )
    # pdftoppm pads page numbers to the width of the last page number.
    pages = sorted(job_dir.glob("page-*.png"), key=lambda path: int(path.stem.rsplit("-", 1)[1]))
    return pdf, [page.read_bytes() for page in pages]


def output(logical_name: str, media_type: str, role: str, data: bytes) -> dict[str, Any]:
    return {
        "bytesBase64": base64.b64encode(data).decode("ascii"),
        "logicalName": logical_name,
        "mediaType": media_type,
        "role": role,
        "sha256": sha256(data),
        "sizeBytes": len(data),
    }


def tool_version(arguments: list[str], job_dir: Path) -> str:
    completed = subprocess.run(
        arguments,
        cwd=job_dir,
        env=fixed_environment(job_dir),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        timeout=10,
        check=False,
    )
    text = completed.stdout.decode("utf-8", "replace").strip().splitlines()
    return (text[0] if text else "unknown")[:120]


def execute(request: dict[str, Any]) -> dict[str, Any]:
    recipe = request.get("recipe")
    if recipe not in (
        "docx.import-template-v1",
        "docx.map-render-v1",
        "office.render-v3",
        "pdf.extract-v1",
        "pptx.create-render-v2",
        "xlsx.create-render-v2",
    ):
        raise WorkerDenied("recipe")
    if (recipe == "office.render-v3") != (request.get("contractVersion") == RENDER_CONTRACT_VERSION):
        raise WorkerDenied("request_contract")
    artifact_id = require_identifier(request.get("artifactId"), "artifact_id")
    version_id = require_identifier(request.get("versionId"), "version_id")
    require_identifier(request.get("taskId"), "task_id")
    require_identifier(request.get("idempotencyKey"), "idempotency_key")
    data = None if str(recipe).endswith("-v2") else decode_input(request)
    limits = request.get("limits")
    if not isinstance(limits, dict):
        raise WorkerDenied("limits")
    maximum_output = int(limits.get("maximumOutputBytes", 0))
    maximum_pages = int(limits.get("maximumPages", 0))
    timeout_seconds = max(1, min(120, int(limits.get("timeoutMs", 0)) // 1000))
    outputs: list[dict[str, Any]] = []

    base_jobs = Path("/var/lib/teyrin/jobs")
    base_jobs.mkdir(mode=0o700, exist_ok=True)
    job_dir = Path(tempfile.mkdtemp(prefix="document-", dir=base_jobs))
    try:
        if recipe == "office.render-v3":
            assert data is not None
            extension = request.get("format")
            if extension not in OFFICE_REQUIRED_PART:
                raise WorkerDenied("office_format")
            validate_office_input(data, str(extension), int(limits.get("maximumExpandedBytes", 0)))
            pdf, pages = render_office(data, str(extension), request, job_dir)
            outputs = [
                output("document.pdf", "application/pdf", "pdf", pdf),
                *[
                    output(f"preview-{number:03d}.png", "image/png", "preview", page)
                    for number, page in enumerate(pages, start=1)
                ],
            ]
        elif recipe == "pptx.create-render-v2":
            office, pdf, pages = convert_generated_office(
                presentation_fodp(request.get("content")),
                "fodp",
                "pptx",
                request,
                job_dir,
            )
            outputs = [
                output("presentation.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "document", office),
                output("presentation.pdf", "application/pdf", "pdf", pdf),
                *[
                    output(f"preview-{number:03d}.png", "image/png", "preview", page)
                    for number, page in enumerate(pages, start=1)
                ],
            ]
        elif recipe == "xlsx.create-render-v2":
            office, pdf, pages = convert_generated_office(
                spreadsheet_fods(request.get("content")),
                "fods",
                "xlsx",
                request,
                job_dir,
            )
            outputs = [
                output("workbook.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "document", office),
                output("workbook.pdf", "application/pdf", "pdf", pdf),
                *[
                    output(f"preview-{number:03d}.png", "image/png", "preview", page)
                    for number, page in enumerate(pages, start=1)
                ],
            ]
        elif recipe == "docx.import-template-v1":
            assert data is not None
            _, parts = validate_docx(data, int(limits.get("maximumExpandedBytes", 0)))
            fields = content_control_fields(parts["word/document.xml"])
            metadata = json.dumps({"fieldIds": fields}, separators=(",", ":")).encode("utf-8")
            outputs = [
                output("template.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "document", data),
                output("template-fields.txt", "text/plain", "extracted-text", metadata),
            ]
        elif recipe == "docx.map-render-v1":
            assert data is not None
            mapped = map_docx(data, request)
            pdf, pages = convert_and_render(mapped, request, job_dir)
            outputs = [
                output("document.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "document", mapped),
                output("document.pdf", "application/pdf", "pdf", pdf),
                *[
                    output(f"preview-{number:03d}.png", "image/png", "preview", page)
                    for number, page in enumerate(pages, start=1)
                ],
            ]
        else:
            assert data is not None
            page_count = validate_pdf(data, job_dir, maximum_pages, timeout_seconds)
            text_path = job_dir / "extracted.txt"
            run_fixed(
                [
                    "/usr/bin/pdftotext",
                    "-layout",
                    "-f",
                    "1",
                    "-l",
                    str(page_count),
                    str(job_dir / "document.pdf"),
                    str(text_path),
                ],
                job_dir,
                timeout_seconds,
            )
            text = text_path.read_bytes()
            if len(text) > 4_194_304:
                raise WorkerDenied("pdf_text_limit")
            text.decode("utf-8", "strict")
            outputs = [output("extracted.txt", "text/plain", "extracted-text", text)]
        if sum(item["sizeBytes"] for item in outputs) > maximum_output:
            raise WorkerDenied("output_limit")
        return {
            "artifactId": artifact_id,
            "contractVersion": request["contractVersion"],
            **({"inputSha256": sha256(data)} if recipe == "office.render-v3" and data is not None else {}),
            "outputs": outputs,
            "recipe": recipe,
            "status": "completed",
            "toolVersions": [
                {"tool": "document-worker", "version": WORKER_VERSION},
                {"tool": "python", "version": tool_version(["/usr/bin/python3", "--version"], job_dir)},
                {"tool": "libreoffice", "version": tool_version(["/usr/bin/libreoffice", "--version"], job_dir)},
                {"tool": "poppler", "version": tool_version(["/usr/bin/pdftotext", "-v"], job_dir)},
            ],
            "versionId": version_id,
        }
    finally:
        shutil.rmtree(job_dir, ignore_errors=True)


def main() -> int:
    if sys.argv != [sys.argv[0], "--run"] or os.geteuid() == 0:
        return 2
    try:
        result = execute(decode_request())
        encoded = json.dumps(result, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        sys.stdout.buffer.write(encoded)
        sys.stdout.buffer.flush()
        return 0
    except WorkerDenied as exc:
        sys.stderr.write(f"document-worker-denied:{exc}\n")
        return 3
    except Exception:
        sys.stderr.write("document-worker-failed\n")
        return 4


if __name__ == "__main__":
    raise SystemExit(main())
