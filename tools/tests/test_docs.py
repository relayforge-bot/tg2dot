"""Check the local inline links and explicit anchors used by the repository."""
import hashlib
import pathlib
import re
import unittest
import urllib.parse
import xml.etree.ElementTree as ET

ROOT = pathlib.Path(__file__).resolve().parents[2]
LINK = re.compile(r'\]\(([^)\s]+)\)|(?:href|src|srcset)="([^"]+)"')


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

    def test_readme_illustrations_are_standalone(self):
        for filename in ('tg2dot.svg', 'conversation.svg', 'conversation-mobile.svg'):
            with self.subTest(file=filename):
                path = ROOT/'docs/assets'/filename
                svg = ET.parse(path).getroot()
                self.assertEqual(svg.tag, '{http://www.w3.org/2000/svg}svg')
                self.assertTrue(svg.attrib.get('viewBox'))
                for element in svg.iter():
                    self.assertNotIn(element.tag.split('}')[-1], ('script', 'foreignObject'))
                    for attr, value in element.attrib.items():
                        self.assertFalse(attr.lower().startswith('on'))
                        if attr.split('}')[-1] == 'href':
                            self.assertTrue(value.startswith('#'))
                self.assertNotRegex(path.read_text(), r'@import|url\((?!#)')
                if filename.startswith('conversation'):
                    self.assertIn('prefers-reduced-motion', path.read_text())

    def test_local_demo_and_action_digest(self):
        html = (ROOT/'docs/demo.html').read_text()
        self.assertIn("default-src 'none'", html)
        self.assertIn("form-action 'none'", html)
        self.assertNotRegex(html, r'(?i)\b(?:href|src|action)\s*=|\b(?:fetch|WebSocket|EventSource|XMLHttpRequest)\s*\(')
        tabs = re.findall(r'data-demo="([a-z]+)"', html)
        self.assertCountEqual(tabs, ['chat', 'album', 'menu', 'approval'])
        ids = re.findall(r'\bid="([^"]+)"', html)
        self.assertEqual(len(ids), len(set(ids)))
        self.assertTrue(set(tabs).issubset(ids))
        text = re.search(r'<p id="action">([^<]+)</p>', html)[1]
        self.assertIn('SHA-256<br>' + hashlib.sha256(text.encode()).hexdigest(), html)
