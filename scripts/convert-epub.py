#!/usr/bin/env python3

import html
import pathlib
import sys
import zipfile
from html.parser import HTMLParser
from xml.etree import ElementTree


class TextExtractor(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = []

    def handle_data(self, data):
        text = " ".join(data.split())
        if text:
            self.parts.append(text)


def text_from_html(raw):
    parser = TextExtractor()
    parser.feed(html.unescape(raw))
    return "\n\n".join(parser.parts)


def local_name(tag):
    return tag.rsplit("}", 1)[-1]


def convert(epub_path, output_dir):
    epub_path = pathlib.Path(epub_path)
    output_dir = pathlib.Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    with zipfile.ZipFile(epub_path) as archive:
        container = ElementTree.fromstring(archive.read("META-INF/container.xml"))
        rootfile = next(
            element for element in container.iter()
            if local_name(element.tag) == "rootfile"
        )
        opf_path = rootfile.attrib["full-path"]
        opf = ElementTree.fromstring(archive.read(opf_path))

        manifest = {}
        for element in opf.iter():
            if local_name(element.tag) == "item":
                item_id = element.attrib.get("id")
                href = element.attrib.get("href")
                if item_id and href:
                    manifest[item_id] = href

        opf_dir = pathlib.PurePosixPath(opf_path).parent
        chapters = []
        for element in opf.iter():
            if local_name(element.tag) != "itemref":
                continue
            href = manifest.get(element.attrib.get("idref"))
            if href:
                path = str(opf_dir / href) if str(opf_dir) != "." else href
                chapters.append(path)

        sections = []
        for index, chapter in enumerate(chapters, 1):
            try:
                raw = archive.read(chapter).decode("utf-8", errors="replace")
            except KeyError:
                continue
            text = text_from_html(raw)
            if text:
                sections.append(f"## Chapter {index}\n\n{text}")

    title = epub_path.stem
    markdown = f"# {title}\n\n" + "\n\n".join(sections)
    output_path = output_dir / f"{title}.md"
    output_path.write_text(markdown, encoding="utf-8")
    print(f"Created {output_path.name} ({len(sections)} chapters)")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("Usage: convert-epub.py <input.epub> <output-dir>")
    convert(sys.argv[1], sys.argv[2])
