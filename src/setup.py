# Python side of out-classify's Docling setup (see setup.ts). Two modes:
#   version                print the installed Docling version
#   models <models_dir>    download the model weights, if missing or for another Docling version
# Docling is imported only where it is needed, so `version` stays fast.
import argparse
import shutil
import sys
from contextlib import redirect_stdout
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

# Written last into the models directory, holding the Docling version the models were downloaded with.
INSTALLED_MARKER = ".installed"


def docling_version() -> str:
    try:
        return version("docling")
    except PackageNotFoundError:
        sys.exit(f"Docling is not installed for {sys.executable}.")


# Downloads the layout and table models (about 670 MB); OCR is off, so no OCR models. The download goes
# into a temporary directory that replaces the old one only when complete, so an interrupted download
# leaves the previous models untouched.
def download(models_dir: Path) -> None:
    from docling.utils.model_downloader import download_models

    current = docling_version()
    marker = models_dir / INSTALLED_MARKER
    if marker.is_file() and marker.read_text().strip() == current:
        return

    partial = models_dir.with_name(models_dir.name + ".partial")
    shutil.rmtree(partial, ignore_errors=True)
    download_models(
        output_dir=partial,
        with_layout=True,
        with_tableformer=True,
        with_code_formula=False,
        with_picture_classifier=False,
        with_rapidocr=False,
    )
    (partial / INSTALLED_MARKER).write_text(current)
    shutil.rmtree(models_dir, ignore_errors=True)
    partial.rename(models_dir)


def main():
    parser = argparse.ArgumentParser(description="Docling setup for out-classify")
    modes = parser.add_subparsers(dest="mode", required=True)
    modes.add_parser("version", help="Print the installed Docling version")
    models = modes.add_parser("models", help="Download the model weights")
    models.add_argument("models_dir", type=Path)
    args = parser.parse_args()

    if args.mode == "version":
        print(docling_version())
        return

    # Docling's own output goes to stderr, so stdout stays free for results.
    with redirect_stdout(sys.stderr):
        download(args.models_dir)


if __name__ == "__main__":
    main()
