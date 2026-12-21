"""Contract guardrails between the vanilla frontend and the FastAPI routers.

Run with:  python -m unittest backend.tests.test_frontend_contract -v
       or: cd backend && python -m unittest tests.test_frontend_contract -v

These tests do not exercise HTTP. They fail loudly when the dashboard drifts
away from the backend or from its own markup:

1. no duplicate top-level function declarations in app.js
2. every inline on* handler resolves to a real function in app.js
3. every getElementById() target exists as an id in index.html
4. every /api/... URL in app.js exists in one of the API routers
5. every sec-* section exists in index.html and carries an <h2> heading
6. the login call still posts OAuth2 form data
"""

import os
import re
import unittest
from pathlib import Path

# Importing the routers pulls in app.core.security, which refuses to load
# without a signing key. A throwaway key keeps this check runnable standalone.
os.environ.setdefault("SECRET_KEY", "contract-test-secret")

from app.api import auth, devices, monitoring, ponds, species  # noqa: E402


REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND = REPO_ROOT / "frontend"
APP_JS = FRONTEND / "app.js"
INDEX_HTML = FRONTEND / "index.html"

ROUTERS = (auth.router, ponds.router, devices.router, monitoring.router, species.router)

SECTION_KEYS = [
    "overview",
    "monitoring",
    "manual-entry",
    "ponds-manage",
    "staff-manage",
    "references",
    "notifications",
    "security-events",
]

FUNCTION_PATTERN = re.compile(r"^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(", re.MULTILINE)
HANDLER_PATTERN = re.compile(r"on[a-z]+\s*=\s*\"([A-Za-z_$][\w$]*)\s*\(")
GET_ELEMENT_PATTERN = re.compile(r"getElementById\(\s*(['\"`])(.*?)\1\s*\)")
HTML_ID_PATTERN = re.compile(r"\bid=\"([^\"]+)\"")
API_PATH_PATTERN = re.compile(r"(['\"`])(/api/[^'\"`]*)\1")


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def placeholder_to_wildcard(identifier: str) -> str:
    """Turn `provision-panel-${index}` into a regex matching real ids."""
    return re.escape(identifier).replace(r"\$\{", "\0").split("\0")[0] + ".*"


class FrontendContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app_js = read(APP_JS)
        cls.index_html = read(INDEX_HTML)
        cls.html_ids = set(HTML_ID_PATTERN.findall(cls.index_html))

    def test_no_duplicate_function_declarations(self):
        names = FUNCTION_PATTERN.findall(self.app_js)
        duplicates = sorted({name for name in names if names.count(name) > 1})
        self.assertEqual(duplicates, [], f"duplicate function declarations in app.js: {duplicates}")
        self.assertGreater(len(names), 20, "app.js should declare the dashboard functions")

    def test_every_inline_handler_exists(self):
        declared = set(FUNCTION_PATTERN.findall(self.app_js))
        handlers = set(HANDLER_PATTERN.findall(self.index_html))
        handlers |= set(HANDLER_PATTERN.findall(self.app_js))
        missing = sorted(handler for handler in handlers if handler not in declared)
        self.assertEqual(missing, [], f"handlers referenced but never declared: {missing}")

    def test_every_get_element_by_id_target_exists(self):
        missing = []
        for _quote, identifier in GET_ELEMENT_PATTERN.findall(self.app_js):
            if "${" in identifier:
                pattern = re.compile(placeholder_to_wildcard(identifier))
                if not any(pattern.fullmatch(html_id) for html_id in self.html_ids):
                    missing.append(identifier)
                continue
            if identifier not in self.html_ids:
                missing.append(identifier)
        self.assertEqual(missing, [], f"getElementById targets missing from index.html: {missing}")

    def test_every_api_url_exists_in_a_router(self):
        def normalize(path: str) -> str:
            path = path.split("?", 1)[0]
            path = re.sub(r"\$\{[^}]*\}", "{}", path)
            path = re.sub(r"\{[^}]*\}", "{}", path)
            return path.rstrip("/")

        router_paths = {
            normalize(route.path)
            for router in ROUTERS
            for route in router.routes
        }
        used = {normalize(path) for _quote, path in API_PATH_PATTERN.findall(self.app_js)}
        self.assertTrue(used, "expected /api/ URLs in app.js")
        invented = sorted(path for path in used if path not in router_paths)
        self.assertEqual(
            invented,
            [],
            f"app.js calls endpoints that do not exist in the routers: {invented}",
        )

    def test_every_section_has_a_heading(self):
        missing = []
        for key in SECTION_KEYS:
            marker = f'<section id="sec-{key}"'
            start = self.index_html.find(marker)
            if start == -1:
                missing.append(f"sec-{key} (no <section>)")
                continue
            end = len(self.index_html)
            for other in SECTION_KEYS:
                other_start = self.index_html.find(f'<section id="sec-{other}"', start + len(marker))
                if other_start != -1:
                    end = min(end, other_start)
            nested = self.index_html.find('<section id="sec-scale-ripple-hero"', start + len(marker))
            if nested != -1:
                end = min(end, nested)
            block = self.index_html[start:end]
            if "<h2" not in block:
                missing.append(f"sec-{key} (no <h2> heading)")
        self.assertEqual(missing, [], f"sections without a heading: {missing}")

    def test_login_posts_oauth2_form_data(self):
        self.assertIn("application/x-www-form-urlencoded", self.app_js)
        self.assertIn("new URLSearchParams({ username, password })", self.app_js)

    def test_errors_are_isolated_per_section(self):
        for target in (
            "devices-error",
            "manual-entry-feedback",
            "ponds-feedback",
            "staff-feedback",
            "device-feedback",
        ):
            self.assertIn(target, self.html_ids, f"missing per-section feedback target #{target}")
        self.assertIn('getElementById("devices-error")', self.app_js)


if __name__ == "__main__":
    unittest.main()
