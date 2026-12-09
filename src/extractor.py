# Docling side of out-classify's document extraction (see extractor.ts):
#   extractor.py <pdf> <image_dir> <models_dir> [--pages 124-127,140]
# prints the requested pages as Markdown plus figures (JSON), together with the PDF's total page count.
# Docling and its models are installed by setup.py.
import argparse
import json
import re
import sys
from contextlib import redirect_stdout
from pathlib import Path

# Placeholder text for formula <page>-<n>, replaced by its figure link after the Markdown export.
FORMULA_TOKEN = "OUTCLASSIFYFORMULA"


def pdf_page_count(path: Path) -> int:
    import pypdfium2 as pdfium

    pdf = pdfium.PdfDocument(str(path))
    try:
        return len(pdf)
    finally:
        pdf.close()


def parse_page_ranges(spec: str | None, page_count: int) -> list[tuple[int, int]]:
    if page_count <= 0:
        return []
    if not spec:
        return [(1, page_count)]

    ranges: list[tuple[int, int]] = []
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            start_text, end_text = part.split("-", 1)
            start = int(start_text)
            end = int(end_text) if end_text else page_count
        else:
            start = end = int(part)
        if start < 1 or end < start:
            raise ValueError(f"Invalid page range: {part}")
        if start > page_count:
            continue
        ranges.append((start, min(end, page_count)))

    ranges.sort()
    merged: list[tuple[int, int]] = []
    for start, end in ranges:
        if merged and start <= merged[-1][1] + 1:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    return merged


def extract(path: Path, image_dir: Path, models_dir: Path, pages_spec: str | None) -> dict:
    page_count = pdf_page_count(path)
    ranges = parse_page_ranges(pages_spec, page_count)
    if not ranges:
        return {"pageCount": page_count, "pages": {}, "figures": []}

    from docling.datamodel.base_models import InputFormat
    from docling.datamodel.pipeline_options import PdfPipelineOptions
    from docling.document_converter import DocumentConverter, PdfFormatOption
    from docling_core.types.doc import DocItemLabel, ImageRefMode, PictureItem

    pipeline_options = PdfPipelineOptions(artifacts_path=models_dir)
    pipeline_options.do_ocr = False  # Native-text PDFs first; enable OCR when needed.
    pipeline_options.generate_picture_images = True
    # Formulas are cropped from the page images.
    pipeline_options.generate_page_images = True
    pipeline_options.images_scale = 2.0

    # One converter for all requested ranges so Docling loads its models only once.
    converter = DocumentConverter(
        allowed_formats=[InputFormat.PDF],
        format_options={
            InputFormat.PDF: PdfFormatOption(pipeline_options=pipeline_options),
        },
    )

    pages: dict[str, str] = {}
    figures: list[dict] = []

    for start, end in ranges:
        document = converter.convert(path, page_range=(start, end)).document
        formula_counts: dict[int, int] = {}
        figure_counts: dict[int, int] = {}
        unextracted_formulas: dict[str, int | None] = {}

        for item, _level in document.iterate_items():
            page = item.prov[0].page_no if item.prov else None
            page_key = page if page is not None else 0

            if item.label == DocItemLabel.FORMULA:
                # Docling would write <!-- formula-not-decoded --> (no formula model) or the PDF's text layer,
                # which flattens exponents and fractions (s2 for s^2). Instead, each formula becomes an image
                # linked like a figure; the token marks its place in the Markdown. The text layer is kept
                # for the classifier, which judges a section by its formulas too.
                count = formula_counts.get(page_key, 0) + 1
                formula_counts[page_key] = count
                formula_id = f"formula-{page_key}-{count}"
                text_layer = " ".join((item.orig or item.text or "").split())
                item.text = f"{FORMULA_TOKEN}{page_key}X{count}"
                image = item.get_image(document)
                if image is None:
                    unextracted_formulas[formula_id] = page
                    continue
                formula_path = image_dir / f"{formula_id}.png"
                image.save(formula_path)
                figures.append({
                    "id": formula_id,
                    "kind": "formula",
                    "path": str(formula_path),
                    "caption": "",
                    "page": page,
                    "textLayer": text_layer,
                })
                continue

            if not isinstance(item, PictureItem) or item.image is None:
                continue
            image = item.get_image(document)
            if image is None:
                continue

            count = figure_counts.get(page_key, 0) + 1
            figure_counts[page_key] = count
            figure_id = f"fig-{page_key}-{count}"
            figure_path = image_dir / f"{figure_id}.png"
            image.save(figure_path)
            # Link the figure by ID; the caller deletes the image files after reading them.
            item.image.uri = Path(figure_id)
            figures.append({
                "id": figure_id,
                "kind": "figure",
                "path": str(figure_path),
                "caption": item.caption_text(document),
                "page": page,
            })

        def formula_link(match: re.Match) -> str:
            formula_id = f"formula-{match.group(1)}-{match.group(2)}"
            if formula_id in unextracted_formulas:
                page_no = unextracted_formulas[formula_id]
                return (
                    f"[formula on page {page_no} could not be extracted]"
                    if page_no
                    else "[formula could not be extracted]"
                )
            return f"![Formula]({formula_id})"

        # Export each page separately so empty pages remain empty strings at their exact page number.
        for page_no in range(start, end + 1):
            markdown = document.export_to_markdown(image_mode=ImageRefMode.REFERENCED, page_no=page_no)
            pages[str(page_no)] = re.sub(rf"\$\${FORMULA_TOKEN}(\d+)X(\d+)\$\$", formula_link, markdown)

    return {"pageCount": page_count, "pages": pages, "figures": figures}


def main():
    parser = argparse.ArgumentParser(description="Docling extraction for out-classify")
    parser.add_argument("path", type=Path, help="Path to the PDF")
    parser.add_argument("image_dir", type=Path, help="Existing directory for figure images")
    parser.add_argument("models_dir", type=Path, help="Directory with the model weights")
    parser.add_argument(
        "--pages",
        help="Comma-separated 1-indexed page ranges to extract (e.g. 124-127,140 or 21-)",
    )
    args = parser.parse_args()

    if not args.path.is_file():
        parser.error(f"File not found: {args.path}")
    # Only the JSON belongs on stdout; Docling's own output goes to stderr.
    with redirect_stdout(sys.stderr):
        result = extract(args.path, args.image_dir, args.models_dir, args.pages)
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    main()
