"""Lumen Python Pipelines — Module 1: Document Parsing Engine (core).

Pure parsing functions — no web framework imports, heavy libraries
(pdfplumber / python-docx / openpyxl / pandas) load lazily per call, and
only the ones the file type needs. Runs in two ways:
  1. In-process: the Node worker spawns parse_once.py per document (the
     production path — one service, zero configuration).
  2. Via the FastAPI harness in main.py (optional local dev HTTP service).

Output contract mirrors the Node ParsedDoc shape exactly:
{
  "pageCount": int|null, "ocrRequired": bool,
  "sections": [{"kind": "HEADING"|"PARAGRAPH", "headingPath": [...], "page": int|null, "order": int, "text": str}],
  "tables":   [{"page": int|null, "order": int, "title": str|null, "sheet": str|null, "header": [...]|null,
                "rows": [{"rowIndex": int, "cells": [str | {"v": str, "ref": str, "f": str}]}]}]
}
PDF responses additionally carry geometry (all additive keys, ignored by
older Node callers):
  "pages": [{"page": int, "width": float, "height": float, "headerText": str|null,
             "lines": [{"text": str, "bbox": {"x0","top","x1","bottom"}}]}]
  tables gain "pageWidth", "pageHeight", "bbox", "contextAbove" (the ~3
  nearest text lines above the table — where "(in thousands)" lives), and each
  row gains "bbox" + "cellBboxes" (aligned per-cell rects; null when the
  detected grid does not align 1:1 with the extracted cells — never guessed).
"""

import io
import statistics
from typing import Any


def parse_dispatch(data: bytes, name: str) -> dict[str, Any]:
    """Dispatch by the original file name's extension."""
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    base_name = name.rsplit(".", 1)[0]
    if ext == "pdf":
        return parse_pdf(data, base_name)
    if ext in ("docx", "doc"):
        return parse_docx(data)
    if ext == "xlsx":
        return parse_xlsx(data, base_name)
    if ext == "csv":
        return parse_csv(data, base_name)
    if ext == "pptx":
        return parse_pptx(data, base_name)
    if ext == "rtf":
        return parse_rtf(data)
    if ext == "msg":
        return parse_msg(data, base_name)
    if ext == "eml":
        return parse_eml(data, base_name)
    if ext in ("html", "htm"):
        return parse_html(data, base_name)
    if ext == "epub":
        return parse_epub(data, base_name)
    if ext == "zip":
        return parse_zip(data, base_name)
    if ext in IMAGE_EXTS:
        return parse_image(data, base_name)
    raise ValueError(f"Unsupported type: {ext or 'unknown'}")


# Extensions parsed as single images (OCR).
IMAGE_EXTS = {"png", "jpg", "jpeg", "tif", "tiff", "bmp", "webp"}
# Formats a ZIP archive's members may recursively use.
ZIP_MEMBER_EXTS = IMAGE_EXTS | {
    "pdf", "docx", "xlsx", "csv", "txt", "rtf", "msg", "eml",
    "html", "htm", "epub", "pptx",
}
# Page budget for the whole parse process — OCR is the only expensive step
# and the free tier is 512MB shared with the Node service, so rasterized
# OCR is bounded per document (and per ZIP, across all members).
OCR_PAGE_BUDGET = 25


# ── PDF ────────────────────────────────────────────────────────────────
def parse_pdf(data: bytes, base_name: str) -> dict[str, Any]:
    import pdfplumber

    sections: list[dict[str, Any]] = []
    tables: list[dict[str, Any]] = []
    pages_out: list[dict[str, Any]] = []
    order = 0
    t_order = 0
    page_count = 0
    total_chars = 0
    heading_path: list[str] = []
    ocr_applied = False

    with pdfplumber.open(io.BytesIO(data)) as pdf:
        page_count = len(pdf.pages)
        for pno, page in enumerate(pdf.pages, start=1):
            # Find tables FIRST: their bounding boxes let us (a) title each
            # table from the nearest heading ABOVE it — never one from below
            # or from a later table, which would be a wrong citation — and
            # (b) keep table content out of the section text stream so it is
            # never double-reported (it is already chunked as table rows).
            found = page.find_tables()
            boxes = [t.bbox for t in found]  # (x0, top, x1, bottom)

            def in_table(w: dict) -> bool:
                cx, cy = (w["x0"] + w["x1"]) / 2, (w["top"] + w["bottom"]) / 2
                return any(b[0] <= cx <= b[2] and b[1] <= cy <= b[3] for b in boxes)

            # Font-size-aware heading detection: a line rendered clearly
            # larger than the page's median text size is a heading. The median
            # is taken over ALL words (tables included — cell text is body-
            # sized) so a page that is mostly table still detects its title
            # heading; the section stream itself excludes table words.
            all_words = page.extract_words(extra_attrs=["size"])
            sizes_all = [w["size"] for w in all_words]
            body_size = statistics.median(sizes_all) if sizes_all else 0
            words = [w for w in all_words if not in_table(w)]
            raw: dict[int, list[tuple[float, float, str, float, float, float]]] = {}
            for w in words:
                key = round(w["top"] / 3)
                raw.setdefault(key, []).append((w["x0"], w["top"], w["text"], w["size"], w["x1"], w["bottom"]))

            # Text lines with bboxes — geometry for the evidence regions,
            # the section bboxes and the contextAbove scale detection reads.
            page_lines: list[dict[str, Any]] = []
            for key in sorted(raw):
                # Order words by x0 (reading order) — never by their text.
                ws = sorted(raw[key], key=lambda x: x[0])
                text = " ".join(t for _, _, t, _, _, _ in ws).strip()
                if not text:
                    continue
                total_chars += len(text)
                max_size = max(s for _, _, _, s, _, _ in ws)
                line = {
                    "text": text,
                    "size": max_size,
                    "bbox": {"x0": min(w[0] for w in ws), "top": min(w[1] for w in ws),
                             "x1": max(w[4] for w in ws), "bottom": max(w[5] for w in ws)},
                }
                is_heading = body_size and max_size >= body_size * 1.15 and len(text) <= 120
                if is_heading:
                    level = 2 if max_size < body_size * 1.5 else 1
                    heading_path = heading_path[: level - 1] + [text]
                    sections.append({"kind": "HEADING", "level": level, "headingPath": list(heading_path),
                                     "page": pno, "order": order, "text": text})
                else:
                    sections.append({"kind": "PARAGRAPH", "headingPath": list(heading_path),
                                     "page": pno, "order": order, "text": text})
                page_lines.append(line)
                order += 1

            for tbl in found:
                rows = [[(c or "").strip() for c in row] for row in (tbl.extract() or [])]
                rows = [r for r in rows if any(c for c in r)]
                if not rows:
                    continue
                # A first row with exactly one non-empty cell is the table's
                # own title ("Balance Sheets (In thousands)"), not a column
                # header — financial statements label their tables this way.
                title: str | None = None
                if len(rows[0]) > 0 and len([c for c in rows[0] if c]) == 1 and len(rows) > 1:
                    title_row = rows.pop(0)
                    title = next(c for c in title_row if c)
                # Title fallback chain, in order: the table's own title row;
                # the nearest text line above the table on this page (a
                # statement's label sits directly above its table); the last
                # heading seen on an earlier page; the file name. Never a
                # heading from below the table.
                tb = tbl.bbox
                above = [l for l in page_lines if l["bbox"]["bottom"] <= tb[1]]
                if title is None:
                    title = above[-1]["text"] if above else (heading_path[-1] if heading_path else base_name)
                # ~3 nearest lines above the table — where "(in thousands)"
                # and similar scale headers live.
                context_above = [l["text"] for l in above[-3:]]
                header, body = rows[0], rows[1:]

                # Per-cell bboxes from the detected grid, grouped by row top.
                # Null for rows whose grid does not align 1:1 with the
                # extracted cells — geometry is reported or absent, never
                # guessed.
                grid: dict[float, list[tuple[float, float, float, float]]] = {}
                for (x0, top, x1, bottom) in tbl.cells:
                    grid.setdefault(round(top, 1), []).append((x0, top, x1, bottom))
                tops = sorted(grid)
                rows_out = []
                for i, r in enumerate(body):
                    cell_bboxes = None
                    gi = i + 1  # grid row 0 corresponds to the header row
                    if gi < len(tops):
                        grp = sorted(grid[tops[gi]], key=lambda c: c[0])
                        if len(grp) == len(r):
                            cell_bboxes = [{"x0": c[0], "top": c[1], "x1": c[2], "bottom": c[3]} for c in grp]
                    rows_out.append({"rowIndex": i, "cells": r,
                                     "bbox": {"x0": tb[0], "top": tb[1], "x1": tb[2], "bottom": tb[3]},
                                     "cellBboxes": cell_bboxes})

                tables.append({"page": pno, "order": t_order,
                               "title": title,
                               "sheet": None, "header": header,
                               "pageWidth": float(page.width), "pageHeight": float(page.height),
                               "bbox": {"x0": tb[0], "top": tb[1], "x1": tb[2], "bottom": tb[3]},
                               "contextAbove": context_above,
                               "rows": rows_out})
                t_order += 1

            pages_out.append({"page": pno, "width": float(page.width), "height": float(page.height),
                              "headerText": page_lines[0]["text"] if page_lines else None,
                              "lines": [{"text": l["text"], "bbox": l["bbox"]} for l in page_lines]})

        # Scanned PDF: no text layer anywhere. Rasterize + OCR the pages
        # (bounded by OCR_PAGE_BUDGET) so scanned contracts become
        # extractable instead of a permanent NEEDS_REVIEW dead-end. Page
        # numbers stay citable; line geometry does not exist for OCR text,
        # so no bboxes are reported (geometry is reported or absent — never
        # guessed).
        if total_chars == 0:
            for pno, page in enumerate(pdf.pages, start=1):
                text = "\n".join(_ocr_lines(page.to_image(resolution=150).original))
                if not text:
                    continue
                sections.append({"kind": "PARAGRAPH", "headingPath": [], "page": pno,
                                 "order": order, "text": text})
                order += 1
                ocr_applied = True

    return {"pageCount": page_count, "ocrRequired": total_chars == 0 and not ocr_applied,
            "ocrApplied": ocr_applied,
            "sections": sections, "tables": tables, "pages": pages_out}


# ── DOCX ───────────────────────────────────────────────────────────────
def parse_docx(data: bytes) -> dict[str, Any]:
    import docx
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    doc = docx.Document(io.BytesIO(data))
    sections: list[dict[str, Any]] = []
    tables: list[dict[str, Any]] = []
    order = 0
    t_order = 0
    heading_path: list[str] = []

    # Walk the body in true document order (paragraphs and tables interleaved).
    for child in doc.element.body.iterchildren():
        if child.tag.endswith("}p"):
            para = Paragraph(child, doc)
            text = para.text.strip()
            if not text:
                continue
            style = (para.style.name or "") if para.style is not None else ""
            level = 0
            if style.lower().startswith("heading"):
                try:
                    level = int(style.split()[-1])
                except ValueError:
                    level = 1
            if 1 <= level <= 4:
                heading_path = heading_path[: level - 1] + [text]
                sections.append({"kind": "HEADING", "level": level, "headingPath": list(heading_path),
                                 "page": None, "order": order, "text": text})
            else:
                sections.append({"kind": "PARAGRAPH", "headingPath": list(heading_path),
                                 "page": None, "order": order, "text": text})
            order += 1
        elif child.tag.endswith("}tbl"):
            table = Table(child, doc)
            rows = [[cell.text.strip() for cell in row.cells] for row in table.rows]
            rows = [r for r in rows if any(c for c in r)]
            if not rows:
                continue
            header, body = rows[0], rows[1:]
            tables.append({"page": None, "order": t_order,
                           "title": heading_path[-1] if heading_path else None,
                           "sheet": None, "header": header,
                           "rows": [{"rowIndex": i, "cells": r} for i, r in enumerate(body)]})
            t_order += 1

    return {"pageCount": None, "ocrRequired": len(sections) == 0,
            "sections": sections, "tables": tables}


# ── XLSX / CSV ─────────────────────────────────────────────────────────
def parse_xlsx(data: bytes, base_name: str) -> dict[str, Any]:
    import openpyxl

    wb_values = openpyxl.load_workbook(io.BytesIO(data), data_only=True, read_only=True)
    wb_formulas = openpyxl.load_workbook(io.BytesIO(data), data_only=False, read_only=True)
    tables: list[dict[str, Any]] = []
    t_order = 0

    for sheet_name in wb_values.sheetnames:
        ws_v = wb_values[sheet_name]
        ws_f = wb_formulas[sheet_name]
        rows_out: list[dict[str, Any]] = []
        header: list[str] | None = None
        first_data_row = 0

        for r_idx, row in enumerate(ws_v.iter_rows(), start=1):
            cells: list[Any] = []
            for c_idx, cell in enumerate(row, start=1):
                value = cell.value
                formula = None
                try:
                    f_cell = ws_f.cell(row=r_idx, column=c_idx)
                    if isinstance(f_cell.value, str) and f_cell.value.startswith("="):
                        formula = f_cell.value
                except Exception:
                    pass
                if value is None and formula is None:
                    cells.append("")
                elif formula:
                    cells.append({"v": "" if value is None else str(value),
                                   "ref": cell.coordinate, "f": formula})
                else:
                    cells.append(str(value))
            # Trim fully-empty trailing cells.
            while cells and cells[-1] in ("", None):
                cells.pop()
            if not cells:
                continue
            if header is None:
                header = [c if isinstance(c, str) else c.get("v", "") for c in cells]
                first_data_row = r_idx
                continue
            rows_out.append({"rowIndex": r_idx - first_data_row - 1, "cells": cells})

        if header is not None:
            tables.append({"page": None, "order": t_order,
                           "title": f"{base_name} — {sheet_name}", "sheet": sheet_name,
                           "header": header, "rows": rows_out})
            t_order += 1

    wb_values.close()
    wb_formulas.close()
    sections = [{"kind": "HEADING", "headingPath": [t["sheet"]], "page": None, "order": t["order"],
                 "text": f"Sheet: {t['sheet']}"} for t in tables]
    return {"pageCount": None, "ocrRequired": len(tables) == 0,
            "sections": sections, "tables": tables}


def parse_csv(data: bytes, base_name: str) -> dict[str, Any]:
    import pandas as pd

    df = pd.read_csv(io.BytesIO(data), dtype=str, keep_default_na=False, nrows=5000)
    header = list(df.columns)
    rows = [{"rowIndex": i, "cells": [str(v) for v in row]} for i, row in enumerate(df.itertuples(index=False, name=None))]
    table = {"page": None, "order": 0, "title": base_name, "sheet": None,
             "header": header, "rows": rows}
    section = {"kind": "HEADING", "headingPath": [base_name], "page": None, "order": 0, "text": base_name}
    return {"pageCount": 1, "ocrRequired": len(rows) == 0, "sections": [section], "tables": [table]}


# ── OCR engine (RapidOCR — the only OCR that ships on the free tier: it is
# pip-installable (Tesseract would need apt-get, and Render's build image
# cannot run apt). The ONNX session (~150MB) loads lazily — only when a
# scanned PDF or image actually needs it — and dies with this short-lived
# parse process, so the 512MB box never holds two engines at once.) ──
_OCR_ENGINE: Any = None
_OCR_UNAVAILABLE: str | None = None
_ocr_pages_used = 0


def _ocr_memory_ok() -> bool:
    """Skip OCR on tiny boxes rather than OOM-kill the whole service: the
    cgroup memory limit must be at least ~400MB (Render free = 512MB).
    Unknown/unlimited → allowed."""
    try:
        with open("/sys/fs/cgroup/memory.max") as f:  # cgroup v2
            raw = f.read().strip()
        if raw.isdigit():
            return int(raw) >= 400 * 1024 * 1024
        return True  # "max" = unlimited
    except OSError:
        pass
    try:
        with open("/sys/fs/cgroup/memory/memory.limit_in_bytes") as f:  # v1
            raw = f.read().strip()
        if raw.isdigit():
            return int(raw) >= 400 * 1024 * 1024
        return True
    except OSError:
        return True  # no cgroup info (local dev) — allow


def _ocr_engine() -> Any:
    global _OCR_ENGINE, _OCR_UNAVAILABLE
    if _OCR_UNAVAILABLE is not None:
        raise RuntimeError(_OCR_UNAVAILABLE)
    if _OCR_ENGINE is None:
        if not _ocr_memory_ok():
            _OCR_UNAVAILABLE = "OCR skipped: this machine has less than 400MB of memory."
            raise RuntimeError(_OCR_UNAVAILABLE)
        try:
            from rapidocr import RapidOCR

            _OCR_ENGINE = RapidOCR()
        except Exception as exc:  # noqa: BLE001 — unavailable ≠ crash: the
            # caller degrades to ocrRequired (NEEDS_REVIEW), never a failure
            _OCR_UNAVAILABLE = f"OCR engine unavailable: {exc}"
            raise RuntimeError(_OCR_UNAVAILABLE)
    return _OCR_ENGINE


def _ocr_lines(image: Any) -> list[str]:
    """OCR a PIL image → text lines in reading order. Empty on failure.
    Never raises: any error degrades to an empty result (the caller keeps
    ocrRequired set → NEEDS_REVIEW, the honest outcome for unreadable scans)."""
    global _ocr_pages_used
    if _ocr_pages_used >= OCR_PAGE_BUDGET:
        return []
    _ocr_pages_used += 1
    try:
        res = _ocr_engine()(image)
    except Exception:  # noqa: BLE001
        return []
    # rapidocr v3 returns a RapidOCROutput with .txts; the 1.x line returned
    # (list[[box, text, score]], elapse) — handle both so the pin can move.
    if res is None:
        return []
    txts = getattr(res, "txts", None)
    if txts is not None:
        return [t.strip() for t in txts if t and t.strip()]
    if isinstance(res, tuple) and res and isinstance(res[0], list):
        return [str(item[1]).strip() for item in (res[0] or []) if item and item[1]]
    return []


# ── Images (OCR — page = the image) ────────────────────────────────
def parse_image(data: bytes, base_name: str) -> dict[str, Any]:
    from PIL import Image

    with Image.open(io.BytesIO(data)) as img:
        rgb = img.convert("RGB")
        lines = _ocr_lines(rgb)
    sections = [{"kind": "PARAGRAPH", "headingPath": [], "page": 1, "order": i, "text": t}
                for i, t in enumerate(lines)]
    return {"pageCount": 1, "ocrRequired": not sections, "ocrApplied": bool(sections),
            "sections": sections, "tables": []}


# ── PPTX (page = slide number) ────────────────────────────────────
def parse_pptx(data: bytes, base_name: str) -> dict[str, Any]:
    from pptx import Presentation

    prs = Presentation(io.BytesIO(data))
    sections: list[dict[str, Any]] = []
    tables: list[dict[str, Any]] = []
    order = 0
    t_order = 0

    for sno, slide in enumerate(prs.slides, start=1):
        slide_title: str | None = None
        for shape in slide.shapes:
            if getattr(shape, "has_table", False) and shape.has_table:
                rows = [[(c.text or "").strip() for c in row.cells] for row in shape.table.rows]
                rows = [r for r in rows if any(r)]
                if not rows:
                    continue
                header, body = rows[0], rows[1:]
                tables.append({"page": sno, "order": t_order,
                               "title": slide_title or f"{base_name} — slide {sno}",
                               "sheet": None, "header": header,
                               "rows": [{"rowIndex": i, "cells": r} for i, r in enumerate(body)]})
                t_order += 1
                continue
            if not getattr(shape, "has_text_frame", False):
                continue
            text = shape.text_frame.text.strip()
            if not text:
                continue
            is_title = False
            try:
                from pptx.enum.shapes import PP_PLACEHOLDER

                is_title = shape.is_placeholder and shape.placeholder_format.type in (
                    PP_PLACEHOLDER.TITLE, PP_PLACEHOLDER.CENTER_TITLE,
                )
            except Exception:  # noqa: BLE001 — placeholder metadata varies
                pass
            if is_title and slide_title is None:
                slide_title = text
                sections.append({"kind": "HEADING", "level": 1, "headingPath": [text],
                                 "page": sno, "order": order, "text": text})
            else:
                sections.append({"kind": "PARAGRAPH", "headingPath": [slide_title] if slide_title else [],
                                 "page": sno, "order": order, "text": text})
            order += 1

    return {"pageCount": len(prs.slides._sldIdLst) if hasattr(prs.slides, "_sldIdLst") else None,
            "ocrRequired": len(sections) == 0 and len(tables) == 0,
            "sections": sections, "tables": tables}


# ── RTF ───────────────────────────────────────────────────────────
def parse_rtf(data: bytes) -> dict[str, Any]:
    from striprtf.striprtf import rtf_to_text

    text = rtf_to_text(data.decode("utf-8", errors="replace"), errors="ignore")
    sections: list[dict[str, Any]] = []
    order = 0
    for line in (ln.strip() for ln in text.splitlines()):
        if not line:
            continue
        # Short ALL-CAPS lines are section labels in legal/financial RTFs.
        is_heading = len(line) <= 100 and line == line.upper() and any(c.isalpha() for c in line)
        if is_heading:
            sections.append({"kind": "HEADING", "level": 2, "headingPath": [line],
                             "page": None, "order": order, "text": line})
        else:
            sections.append({"kind": "PARAGRAPH", "headingPath": [],
                             "page": None, "order": order, "text": line})
        order += 1
    return {"pageCount": None, "ocrRequired": len(sections) == 0,
            "sections": sections, "tables": []}


# ── MSG (Outlook) / EML (standard email) ──────────────────────────
def _email_sections(subject: str | None, meta: list[tuple[str, str]], body: str) -> list[dict[str, Any]]:
    sections: list[dict[str, Any]] = []
    order = 0
    if subject:
        sections.append({"kind": "HEADING", "level": 1, "headingPath": [subject],
                         "page": None, "order": order, "text": subject})
        order += 1
    for label, value in meta:
        if value:
            sections.append({"kind": "PARAGRAPH", "headingPath": [subject] if subject else [],
                             "page": None, "order": order, "text": f"{label}: {value}"})
            order += 1
    for para in (p.strip() for p in body.splitlines()):
        if para:
            sections.append({"kind": "PARAGRAPH", "headingPath": [subject] if subject else [],
                             "page": None, "order": order, "text": para})
            order += 1
    return sections


def parse_msg(data: bytes, base_name: str) -> dict[str, Any]:
    import extract_msg

    msg = extract_msg.openMsg(data)
    try:
        body = msg.body or ""
        if not body:
            html = msg.htmlBody
            if html:
                body = _html_to_text(html)
        meta = [("From", getattr(msg, "sender", None)),
                ("To", getattr(msg, "to", None)),
                ("Cc", getattr(msg, "cc", None)),
                ("Date", str(getattr(msg, "date", "") or ""))]
        meta = [(l, str(v)) for l, v in meta if v]
        sections = _email_sections(getattr(msg, "subject", None), meta, body)
    finally:
        close = getattr(msg, "close", None)
        if callable(close):
            close()
    return {"pageCount": 1, "ocrRequired": len(sections) == 0,
            "sections": sections, "tables": []}


def parse_eml(data: bytes, base_name: str) -> dict[str, Any]:
    import email
    from email import policy
    from email.utils import getaddresses

    msg = email.message_from_bytes(data, policy=policy.default)
    subject = str(msg.get("subject") or "")
    meta = [
        ("From", " ".join(addr for _, addr in getaddresses(msg.get_all("from", [])))),
        ("To", " ".join(addr for _, addr in getaddresses(msg.get_all("to", [])))),
        ("Cc", " ".join(addr for _, addr in getaddresses(msg.get_all("cc", [])))),
        ("Date", str(msg.get("date") or "")),
    ]
    body = ""
    attachments: list[str] = []
    for part in msg.walk():
        if part.is_multipart():
            continue
        ctype = part.get_content_type()
        filename = part.get_filename()
        if filename:
            attachments.append(filename)
            continue
        if ctype == "text/plain" and not body:
            body = part.get_content()
        elif ctype == "text/html" and not body:
            body = _html_to_text(part.get_content())
    for name in attachments:
        body += f"\nAttachment: {name}"
    sections = _email_sections(subject or None, meta, body)
    return {"pageCount": 1, "ocrRequired": len(sections) == 0,
            "sections": sections, "tables": []}


# ── HTML / EPUB ───────────────────────────────────────────────────
def _html_sections(soup: Any, heading_path: list[str]) -> tuple[list[dict[str, Any]], list[dict[str, Any]], int, int]:
    """Shared HTML→(sections, tables) walker. Headings keep their path;
    tables are reported only at the top level (nested tables skipped)."""
    from bs4 import BeautifulSoup

    sections: list[dict[str, Any]] = []
    tables: list[dict[str, Any]] = []
    order = 0
    t_order = 0
    for el in soup.find_all(["h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "blockquote", "table"]):
        if el.name in ("h1", "h2", "h3", "h4", "h5", "h6"):
            text = el.get_text(" ", strip=True)
            if not text:
                continue
            level = min(int(el.name[1]), 4)
            heading_path[:] = heading_path[: level - 1] + [text]
            sections.append({"kind": "HEADING", "level": level, "headingPath": list(heading_path),
                             "page": None, "order": order, "text": text})
            order += 1
        elif el.name == "table":
            if el.find_parent("table") is not None:
                continue
            trs = el.find_all("tr")
            rows = [[(c.get_text(" ", strip=True) or "") for c in tr.find_all(["th", "td"])] for tr in trs]
            rows = [r for r in rows if any(r)]
            if not rows:
                continue
            header, body = rows[0], rows[1:]
            tables.append({"page": None, "order": t_order,
                           "title": heading_path[-1] if heading_path else None,
                           "sheet": None, "header": header,
                           "rows": [{"rowIndex": i, "cells": r} for i, r in enumerate(body)]})
            t_order += 1
        else:
            text = el.get_text(" ", strip=True)
            if not text:
                continue
            sections.append({"kind": "PARAGRAPH", "headingPath": list(heading_path),
                             "page": None, "order": order, "text": text})
            order += 1
    return sections, tables, order, t_order


def _html_to_text(html: bytes | str) -> str:
    from bs4 import BeautifulSoup

    soup = BeautifulSoup(html, "lxml")
    for tag in soup(["script", "style", "noscript"]):
        tag.decompose()
    return soup.get_text("\n", strip=True)


def parse_html(data: bytes, base_name: str) -> dict[str, Any]:
    from bs4 import BeautifulSoup

    soup = BeautifulSoup(data, "lxml")
    for tag in soup(["script", "style", "noscript"]):
        tag.decompose()
    heading_path: list[str] = []
    sections, tables, _, _ = _html_sections(soup, heading_path)
    return {"pageCount": None, "ocrRequired": len(sections) == 0 and len(tables) == 0,
            "sections": sections, "tables": tables}


def parse_epub(data: bytes, base_name: str) -> dict[str, Any]:
    from bs4 import BeautifulSoup

    sections: list[dict[str, Any]] = []
    tables: list[dict[str, Any]] = []
    order = 0
    t_order = 0
    heading_path: list[str] = []

    # Preferred path: ebooklib reads the OPF spine (true reading order).
    # ignore_ncx tolerates EPUB3 files that ship only a nav document. Some
    # real-world EPUBs are still malformed past that — degrade to walking
    # the container's XHTML members directly (name order) instead of failing
    # the whole document.
    chapters: list[bytes] = []
    try:
        import ebooklib
        from ebooklib import epub

        book = epub.read_epub(io.BytesIO(data), {"ignore_ncx": True})
        chapters = [item.get_content() for item in book.get_items_of_type(ebooklib.ITEM_DOCUMENT)]
    except Exception:  # noqa: BLE001 — malformed spine → raw container walk
        import zipfile

        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            chapters = [zf.read(n) for n in sorted(zf.namelist())
                        if n.lower().endswith((".xhtml", ".html", ".htm"))
                        and not n.startswith("META-INF/")]

    for content in chapters[:200]:
        soup = BeautifulSoup(content, "lxml")
        for tag in soup(["script", "style", "noscript"]):
            tag.decompose()
        doc_sections, doc_tables, o, t = _html_sections(soup, heading_path)
        for s in doc_sections:
            s["order"] = order + s["order"]
        for t_ in doc_tables:
            t_["order"] = t_order + t_["order"]
        sections.extend(doc_sections)
        tables.extend(doc_tables)
        order += o
        t_order += t
    return {"pageCount": None, "ocrRequired": len(sections) == 0 and len(tables) == 0,
            "sections": sections, "tables": tables}


# ── ZIP (recurse into members — the “upload a folder of statements” case)
def parse_zip(data: bytes, base_name: str) -> dict[str, Any]:
    import zipfile

    sections: list[dict[str, Any]] = []
    tables: list[dict[str, Any]] = []
    order = 0
    t_order = 0

    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        infos = [i for i in zf.infolist()
                 if not i.is_dir()
                 and i.file_size <= 10 * 1024 * 1024
                 and "__MACOSX/" not in i.filename
                 and not i.filename.endswith(".zip")]
        infos = sorted(infos, key=lambda i: i.filename)[:40]
        for info in infos:
            filename = info.filename.rsplit("/", 1)[-1]
            ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
            if ext not in ZIP_MEMBER_EXTS:
                continue
            member_base = filename.rsplit(".", 1)[0]
            try:
                parsed = parse_dispatch(zf.read(info), filename)
            except Exception as exc:  # noqa: BLE001 — one bad member never
                # sinks the archive; it is reported in the section stream
                sections.append({"kind": "PARAGRAPH", "headingPath": [], "page": None,
                                 "order": order, "text": f"Could not parse {filename}: {exc}"})
                order += 1
                continue
            sections.append({"kind": "HEADING", "level": 2, "headingPath": [filename],
                             "page": None, "order": order, "text": filename})
            order += 1
            for s in parsed.get("sections", []):
                s = dict(s)
                s["order"] = order + s["order"]
                sections.append(s)
            order += len(parsed.get("sections", []))
            for t in parsed.get("tables", []):
                t = dict(t)
                t["order"] = t_order + t["order"]
                t["title"] = f"{member_base} — {t['title']}" if t.get("title") else member_base
                tables.append(t)
            t_order += len(parsed.get("tables", []))

    return {"pageCount": None, "ocrRequired": len(sections) == 0 and len(tables) == 0,
            "sections": sections, "tables": tables}
