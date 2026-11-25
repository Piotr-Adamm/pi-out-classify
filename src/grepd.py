# Text of PDFs, page by page, for grepd (see grepd.ts). Takes the PDFs' paths as arguments and prints
# one JSON line per PDF, in the order given:
#   {"file": "<path>", "pages": ["<text of page 1>", ...]}
#   {"file": "<path>", "error": "<why it could not be read>"}
# Uses pypdfium2, which comes with Docling: fast, no models, no layout analysis. Several PDFs are read
# at once, one process per CPU core.
import json
import os
import sys
from concurrent.futures import ProcessPoolExecutor

import pypdfium2 as pdfium


def page_texts(path: str) -> list[str]:
    document = pdfium.PdfDocument(path)
    try:
        pages = []
        for page in document:
            text_page = page.get_textpage()
            pages.append(text_page.get_text_range().replace("\r\n", "\n").replace("\r", "\n"))
            text_page.close()
            page.close()
        return pages
    finally:
        document.close()


def read_pdf(path: str) -> dict:
    try:
        return {"file": path, "pages": page_texts(path)}
    except Exception as error:  # pypdfium2 raises PdfiumError, but any failure is one bad PDF
        return {"file": path, "error": str(error) or type(error).__name__}


def main():
    paths = sys.argv[1:]
    workers = min(os.cpu_count() or 1, len(paths))
    if workers <= 1:
        results = map(read_pdf, paths)
    else:
        results = ProcessPoolExecutor(workers).map(read_pdf, paths)
    for result in results:
        print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
