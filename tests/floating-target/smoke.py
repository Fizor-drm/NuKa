"""Run after npm run build in desktop, with Playwright Chromium installed."""

from pathlib import Path

from playwright.sync_api import expect, sync_playwright


DIST = Path(__file__).resolve().parents[2] / "desktop" / "dist"
BRIDGE = """
const callbacks = new Map();
const listeners = new Map();
let nextId = 0;
window.savedTarget = "ja";
window.failSave = true;
window.requests = [];
window.capture = text => callbacks.get(listeners.get("floating:capture"))({
  payload: {text, engine_role: "main"}
});
window.__TAURI_INTERNALS__ = {
  transformCallback: fn => { callbacks.set(++nextId, fn); return nextId; },
  invoke: async (name, args) => {
    switch (name) {
      case "plugin:event|listen":
        listeners.set(args.event, args.handler);
        return args.handler;
      case "get_settings":
        return {floating_window: {target_lang: window.savedTarget}, theme: "light", ui_language: "en"};
      case "set_floating_target_lang":
        if (window.failSave) throw new Error("disk full");
        window.savedTarget = args.code;
        return;
      case "get_engine_status":
        return {role: "main", state: "ready"};
      case "translate":
        window.requests.push(args.req);
        return window.requests.length;
    }
  }
};
"""


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page()
        page.route("http://nuka.test/**", lambda r: r.fulfill(path=DIST / r.request.url.split("nuka.test/")[1]))
        page.add_init_script(BRIDGE)
        page.goto("http://nuka.test/floating.html")
        picker = page.locator("#floating-lang-button")
        english = page.locator('#floating-lang-popover [data-code="en"]')
        message = page.locator("#floating-message")
        page.evaluate("capture('initial')")
        page.wait_for_function("requests.length === 1")
        picker.click()
        english.click()
        expect(message).to_contain_text("disk full")
        page.evaluate("capture('first')")
        page.wait_for_function("requests.some(r => r.text === 'first')")
        assert page.evaluate("requests.at(-1).target_lang") == "en"
        expect(message).to_contain_text("disk full")
        page.evaluate("window.failSave = false")
        picker.click()
        english.click()
        page.evaluate("capture('second')")
        page.wait_for_function("requests.some(r => r.text === 'second')")
        assert page.evaluate("requests.at(-1).target_lang") == "en"
        expect(message).not_to_contain_text("disk full")
        assert page.evaluate("window.savedTarget") == "en"
        browser.close()
    print("Floating language save failure and retry passed.")


if __name__ == "__main__":
    main()
