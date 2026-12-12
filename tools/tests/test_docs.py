"""Check the local inline links and explicit anchors used by the repository."""
import pathlib
import re
import unittest
import urllib.parse
import xml.etree.ElementTree as ET

ROOT = pathlib.Path(__file__).resolve().parents[2]
LINK = re.compile(r'\]\(([^)\s]+)\)|(?:href|src)="([^"]+)"')


class DocumentationTests(unittest.TestCase):
    def test_local_links(self):
        for path in ROOT.rglob('*.md'):
            if {'.git', 'node_modules', 'dist', '.sites-runtime', '.wrangler'} & set(path.parts):
                continue
            for md, html in LINK.findall(path.read_text(encoding='utf-8')):
                link = urllib.parse.urlsplit(md or html)
                if link.scheme or link.netloc:
                    continue
                with self.subTest(file=str(path.relative_to(ROOT)), link=md or html):
                    target = (path.parent / urllib.parse.unquote(link.path)).resolve() if link.path else path
                    self.assertTrue(target.is_relative_to(ROOT) and target.exists(), str(target))
                    if link.fragment:
                        self.assertIn(f'id="{link.fragment}"', target.read_text(encoding='utf-8'))

    def test_cover_is_standalone(self):
        svg = ET.parse(ROOT/'docs/assets/tg2dot.svg').getroot()
        self.assertEqual(svg.tag, '{http://www.w3.org/2000/svg}svg')
        for element in svg.iter():
            self.assertNotIn(element.tag.split('}')[-1], ('script', 'foreignObject'))
            for attr, value in element.attrib.items():
                if attr.split('}')[-1] == 'href':
                    self.assertTrue(value.startswith('#'))
