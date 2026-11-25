# Docling side of out-classify's document extraction (see extractor.ts):
#   extractor.py <pdf> <image_dir> <models_dir>
# prints the PDF as Markdown plus figures (JSON). Docling and its models are installed by setup.py.
import argparse
import json
import re
import sys
from contextlib import redirect_stdout
from pathlib import Path

# Placeholder text for formula n, replaced by its figure link after the Markdown export.
FORMULA_TOKEN = "OUTCLASSIFYFORMULA"


def extract(path: Path, image_dir: Path, models_dir: Path) -> dict:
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

    converter = DocumentConverter(
        allowed_formats=[InputFormat.PDF],
        format_options={
            InputFormat.PDF: PdfFormatOption(pipeline_options=pipeline_options),
        },
    )
    document = converter.convert(path).document

    figures = []
    formula_count = 0
    unextracted_formulas = {}  # formula number -> page, for formulas without an image
    for item, _level in document.iterate_items():
        if item.label == DocItemLabel.FORMULA:
            # Docling would write <!-- formula-not-decoded --> (no formula model) or the PDF's text layer,
            # which flattens exponents and fractions (s2 for s^2). Instead, each formula becomes an image
            # linked like a figure; the token marks its place in the Markdown. The text layer is kept
            # for the classifier, which judges a section by its formulas too.
            formula_count += 1
            text_layer = " ".join((item.orig or item.text or "").split())
            item.text = f"{FORMULA_TOKEN}{formula_count}"
            page = item.prov[0].page_no if item.prov else None
            image = item.get_image(document)
            if image is None:
                unextracted_formulas[formula_count] = page
                continue
            formula_id = f"formula-{formula_count}"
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

        figure_id = f"fig-{len(figures) + 1}"
        figure_path = image_dir / f"{figure_id}.png"
        image.save(figure_path)
        # Link the figure by ID; the caller deletes the image files after reading them.
        item.image.uri = Path(figure_id)
        figures.append({
            "id": figure_id,
            "kind": "figure",
            "path": str(figure_path),
            "caption": item.caption_text(document),
            "page": item.prov[0].page_no if item.prov else None,
        })

    # Page by page: with page_break_placeholder, Docling writes no break for a page without content, so
    # every later page would be counted one too low. Here an empty page is an empty string between breaks.
    page_count = max(document.pages, default=0)
    markdown = "\n\n<!-- page break -->\n\n".join(
        document.export_to_markdown(image_mode=ImageRefMode.REFERENCED, page_no=page_no)
        for page_no in range(1, page_count + 1)
    )

    def formula_link(match: re.Match) -> str:
        number = int(match.group(1))
        if number in unextracted_formulas:
            page = unextracted_formulas[number]
            return f"[formula on page {page} could not be extracted]" if page else "[formula could not be extracted]"
        return f"![Formula](formula-{number})"

    markdown = re.sub(rf"\$\${FORMULA_TOKEN}(\d+)\$\$", formula_link, markdown)
    return {"markdown": markdown, "figures": figures}


def main():
    parser = argparse.ArgumentParser(description="Docling extraction for out-classify")
    parser.add_argument("path", type=Path, help="Path to the PDF")
    parser.add_argument("image_dir", type=Path, help="Existing directory for figure images")
    parser.add_argument("models_dir", type=Path, help="Directory with the model weights")
    args = parser.parse_args()

    if not args.path.is_file():
        parser.error(f"File not found: {args.path}")
    # Only the JSON belongs on stdout; Docling's own output goes to stderr.
    with redirect_stdout(sys.stderr):
        result = extract(args.path, args.image_dir, args.models_dir)
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    main()
