(() => {
  // executeScript can run repeatedly in the same isolated world as the popup reopens.
  if (globalThis.nukaPageTranslator) return;
  globalThis.nukaPageTranslator = true;

  const excluded = [
    "script", "style", "noscript", "template", "pre", "code", "kbd", "samp",
    "input", "textarea", "select", "button", "datalist", "iframe", "canvas",
    "svg", "math", "[contenteditable]", "[role=textbox]", "[hidden]", "[inert]",
    "[aria-hidden=true i]", "[translate=no i]", ".notranslate",
  ].join(",");
  const originalNodes = new Map();
  let currentJob = null;
  let status = "";

  function hidden(element) {
    const style = getComputedStyle(element);
    return style.display === "none" || style.opacity === "0" || style.contentVisibility === "hidden";
  }

  function hasLayout(node) {
    if (getComputedStyle(node.parentElement).visibility !== "visible") return false;
    const range = document.createRange();
    range.selectNodeContents(node);
    return [...range.getClientRects()].some(rect => rect.width > 0 && rect.height > 0);
  }

  function collect() {
    const entries = [];
    if (!document.body || document.designMode === "on" || document.body.closest(excluded)) return entries;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          return node.matches(excluded) || hidden(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
        }
        return /\p{L}/u.test(node.data) && hasLayout(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    let node;
    while ((node = walker.nextNode())) entries.push({ node, original: node.data });
    return entries;
  }

  function unchanged(node, expected) {
    if (!node.isConnected || node.ownerDocument !== document || node.data !== expected) return false;
    const parent = node.parentElement;
    if (!parent || parent.closest(excluded) || document.designMode === "on") return false;
    for (let el = parent; el; el = el.parentElement) {
      if (hidden(el)) return false;
    }
    return hasLayout(node);
  }

  // Break long runs at punctuation or whitespace when possible, keeping surrounding
  // whitespace and surrogate pairs intact. 800 UTF-16 units fit the bridge's 4 KiB limit.
  function* chunks(text) {
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + 800, text.length);
      if (end < text.length) {
        const tail = text.slice(start + 400, end);
        const breaks = [...tail.matchAll(/[\s.!?。！？]/gu)];
        if (breaks.length) end = start + 400 + breaks.at(-1).index + 1;
        if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      }
      yield text.slice(start, end);
      start = end;
    }
  }

  function stop() {
    const job = currentJob;
    currentJob = null;
    if (!job) return;
    job.reply?.({ cancelled: true });
    job.port.disconnect();
  }

  function restore() {
    stop();
    for (const [node, { original, translated }] of originalNodes) {
      // A site may have reused this node, or turned it into an editor.
      if (node.isConnected && node.ownerDocument === document && node.data === translated &&
          !node.parentElement?.closest("[contenteditable], [role=textbox]") && document.designMode !== "on") {
        node.data = original;
      }
    }
    originalNodes.clear();
    status = "";
  }

  async function translate(language) {
    restore();
    const entries = collect();
    if (!entries.length) {
      status = chrome.i18n.getMessage("noText");
      return;
    }
    const port = chrome.runtime.connect({ name: "page-translation" });
    const job = { port, reply: null };
    currentJob = job;
    const url = location.href;
    port.onMessage.addListener(response => job.reply?.(response));
    port.onDisconnect.addListener(() => {
      // Reading lastError also consumes the browser's message if the worker exited.
      const error = chrome.runtime.lastError?.message || chrome.i18n.getMessage("disconnected");
      job.reply?.({ error });
    });
    let completed = 0;
    try {
      for (const [index, { node, original }] of entries.entries()) {
        status = chrome.i18n.getMessage("progress", [String(index + 1), String(entries.length)]);
        if (!unchanged(node, original)) continue;
        let translated = "";
        for (const chunk of chunks(original)) {
          const text = chunk.trim();
          if (!/\p{L}/u.test(text)) {
            translated += chunk;
            continue;
          }
          const answer = await new Promise(resolve => {
            job.reply = resolve;
            port.postMessage({ text, target_lang: language });
          });
          job.reply = null;
          if (currentJob !== job || location.href !== url) return;
          if (answer.error) throw new Error(answer.error);
          if (!unchanged(node, original)) break;
          const first = chunk.indexOf(text);
          translated += chunk.slice(0, first) + answer.text.trim() + chunk.slice(first + text.length);
        }
        if (!unchanged(node, original)) continue;
        if (original !== translated) {
          originalNodes.set(node, { original, translated });
          node.data = translated;
        }
        completed++;
      }
      status = completed ? chrome.i18n.getMessage("complete", String(completed)) : chrome.i18n.getMessage("noText");
    } catch (error) {
      if (currentJob === job) status = error.message;
    } finally {
      if (currentJob === job) {
        if (location.href !== url) status = "";
        stop();
      }
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message.type === "translate" && !currentJob) {
      translate(message.language).catch(error => { status = error.message; });
    } else if (message.type === "restore") {
      restore();
    }
    respond({ running: !!currentJob, canRestore: originalNodes.size > 0, message: status });
  });
  window.addEventListener("pagehide", restore);
  window.navigation?.addEventListener("navigate", event => {
    if (!event.hashChange && event.destination.url !== location.href) restore();
  });
})();
