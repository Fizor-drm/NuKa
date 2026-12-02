const endpoint = "http://127.0.0.1:38571/translate";

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "page-translation" || !port.sender.tab || port.sender.frameId !== 0) {
    port.disconnect();
    return;
  }
  const controller = new AbortController();
  port.onDisconnect.addListener(() => controller.abort());
  let pending = false;

  port.onMessage.addListener(async ({ text, target_lang }) => {
    if (pending) return;
    pending = true;
    // The desktop sends headers before loading the model. Keep the MV3 worker
    // alive while its response body is pending, even after the popup closes.
    const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(), 20_000);
    let result;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, target_lang }),
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        cache: "no-store",
        signal: controller.signal,
      });
      const body = await response.json();
      if (typeof body?.error === "string") {
        result = { error: body.error };
      } else if (!response.ok || typeof body?.text !== "string" || !body.text.trim()) {
        result = { error: chrome.i18n.getMessage("invalidResponse", String(response.status)) };
      } else {
        result = { text: body.text };
      }
    } catch {
      result = { error: chrome.i18n.getMessage("connectionFailed") };
    } finally {
      clearInterval(keepAlive);
      pending = false;
    }
    if (!controller.signal.aborted) port.postMessage(result);
  });
});
