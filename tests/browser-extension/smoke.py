"""Run from any folder with NuKa closed (the stub uses its loopback port).

python -m pip install playwright
python -m playwright install chromium
python tests/browser-extension/smoke.py
"""

import json
import tempfile
import threading
import time
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright


EXTENSION = Path(__file__).resolve().parents[2] / "browser-extension"
ORIGIN = "chrome-extension://mpcdacdfihfcfcdncjmphdohekadomeb"
PAGE = b"""<!doctype html><body>
  <a href="/destination">First link</a><p id="second">Second</p><p id="last">Third</p>
  <textarea>form</textarea><p style="display:none">hidden</p>
  <div style="opacity:0"><b>invisible</b></div><pre>code</pre>
  <div contenteditable>editable</div><p translate=no>opted out</p>
  <script>window.originalLink = document.querySelector('a')</script>
</body>"""


class Stub(BaseHTTPRequestHandler):
    requests = []
    gates = {}
    error = None

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(PAGE)

    def do_POST(self):
        assert self.path == "/translate"
        assert self.headers["Origin"] == ORIGIN
        assert self.headers["Host"] == "127.0.0.1:38571"
        assert self.headers["Content-Type"] == "application/json"
        assert not self.headers.get("Referer")
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert set(payload) == {"text", "target_lang"} and payload["target_lang"] == "ja"
        text = payload["text"]
        self.requests.append(text)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b" ")
        self.wfile.flush()
        if gate := self.gates.get(text):
            gate.wait(timeout=60)
        result = {"error": self.error} if self.error else {"text": "JA " + text}
        try:
            self.wfile.write(json.dumps(result).encode())
        except ConnectionError:
            pass  # Cancel or navigation can close an in-flight request.

    def log_message(self, *args):
        pass


def wait_for_request(text):
    deadline = time.monotonic() + 10
    while text not in Stub.requests and time.monotonic() < deadline:
        time.sleep(0.05)
    assert text in Stub.requests, Stub.requests


def open_popup(context, tab):
    # Chromium headless has no toolbar click. Open the real popup pointed at the
    # fixture tab. Its loopback URL already has the manifest's host permission.
    popup = context.new_page()
    popup.add_init_script(f"chrome.tabs.query = async () => [{{id: {tab}}}]")
    popup.goto(f"{ORIGIN}/popup.html")
    return popup


def check(context):
    worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")
    assert worker.url == f"{ORIGIN}/background.js"
    page = context.pages[0]
    page.goto("http://127.0.0.1:38571/fixture")
    page.locator("textarea").fill("private user input")
    tab = worker.evaluate("async () => (await chrome.tabs.query({active: true, lastFocusedWindow: true}))[0].id")
    popup = open_popup(context, tab)
    assert popup.locator("#language option").count() == 53

    gate = Stub.gates["Second"] = threading.Event()
    popup.locator("#translate").click()
    wait_for_request("Second")
    assert Stub.requests == ["First link", "Second"]
    page.evaluate("document.querySelector('#second').firstChild.data = 'site edit'")
    popup.close()
    time.sleep(33)  # A cold response exceeds the worker's 30-second idle interval.
    gate.set()
    page.wait_for_function("document.querySelector('#last').textContent === 'JA Third'")
    assert Stub.requests == ["First link", "Second", "Third"]
    page.evaluate("document.querySelector('#last').firstChild.data = 'new site text'")
    popup = open_popup(context, tab)
    translate = popup.locator("#translate")
    restore = popup.locator("#restore")
    restore.click()
    assert page.locator("a").text_content() == "First link"
    assert page.locator("#second").text_content() == "site edit"
    assert page.locator("#last").text_content() == "new site text"
    assert page.locator("textarea").input_value() == "private user input"
    assert page.evaluate("document.querySelector('a') === window.originalLink")
    assert page.locator("a").get_attribute("href") == "/destination"

    gate = Stub.gates["site edit"] = threading.Event()
    translate.click()
    wait_for_request("site edit")
    restore.click()
    gate.set()
    page.wait_for_function("document.querySelector('a').textContent === 'First link'")
    assert page.locator("#second").text_content() == "site edit"
    Stub.error = "Test error"
    translate.click()
    popup.locator("#status").filter(has_text=Stub.error).wait_for()
    Stub.error = None

    Stub.requests.clear()
    original = "  " + "界" * 798 + "𠮷" + "語" * 1600 + "  "
    page.evaluate("""value => {
      document.body.replaceChildren(document.createElement('p'));
      document.body.firstChild.textContent = value;
    }""", original)
    translate.click()
    page.wait_for_function("document.querySelector('p').textContent.startsWith('  JA ')")
    assert "".join(Stub.requests) == original.strip()
    assert all(len(s.encode("utf-16-le")) <= 1600 for s in Stub.requests)
    restore.click()
    assert page.locator("p").text_content() == original

    gate = Stub.gates["Navigation pending"] = threading.Event()
    page.evaluate("document.body.firstChild.textContent = 'Navigation pending'")
    translate.click()
    wait_for_request("Navigation pending")
    page.evaluate("""() => {
      history.pushState(null, '', '/other');
      document.body.firstChild.textContent = 'New route';
    }""")
    gate.set()
    popup.locator("#restore:disabled").wait_for()
    assert page.locator("p").text_content() == "New route"


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 38571), Stub) as server, ExitStack() as cleanup:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        cleanup.callback(server.shutdown)
        with sync_playwright() as playwright, tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as profile:
            context = playwright.chromium.launch_persistent_context(
                profile, channel="chromium", headless=True,
                args=[f"--disable-extensions-except={EXTENSION}", f"--load-extension={EXTENSION}"],
            )
            try:
                check(context)
            finally:
                context.close()
    print("NuKa browser extension smoke test passed.")
