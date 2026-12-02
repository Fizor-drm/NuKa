const language = document.querySelector("#language");
const translate = document.querySelector("#translate");
const restore = document.querySelector("#restore");
const status = document.querySelector("#status");
const locale = chrome.i18n.getUILanguage();
const uiLocale = /^(ja|zh)\b/i.test(locale) ? locale : "en";
document.documentElement.lang = uiLocale;
for (const element of document.querySelectorAll("[data-message]")) {
  element.textContent = chrome.i18n.getMessage(element.dataset.message);
}
const codes = "ja en zh-hans zh-hant ko ar az be bg bn ca ceb de es et eu fa fr gu he hi hr hu hy id it jv ka kk km lt lv ml mr ms my ne nl pa pl ru si sk sl sr sw ta te th tl ur uz vi".split(" ");
const names = new Intl.DisplayNames([uiLocale], { type: "language" });
for (const code of codes) language.add(new Option(names.of(code), code));
language.value = localStorage.getItem("targetLanguage") || "ja";
language.addEventListener("change", () => localStorage.setItem("targetLanguage", language.value));

let tabId;
let documentId;
let poll;

function unavailable() {
  clearTimeout(poll);
  translate.disabled = restore.disabled = language.disabled = true;
  status.textContent = chrome.i18n.getMessage("unavailable");
}

async function command(type) {
  clearTimeout(poll);
  try {
    const state = await chrome.tabs.sendMessage(tabId, { type, language: language.value }, { documentId });
    translate.disabled = language.disabled = state.running;
    restore.disabled = !state.running && !state.canRestore;
    restore.textContent = chrome.i18n.getMessage(state.running ? "cancelRestore" : "restore");
    if (status.textContent !== state.message) status.textContent = state.message;
    if (state.running) poll = setTimeout(() => command("status"), 500);
  } catch {
    unavailable();
  }
}

translate.addEventListener("click", () => command("translate"));
restore.addEventListener("click", () => command("restore"));

(async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab.id;
    const [frame] = await chrome.scripting.executeScript({ target: { tabId }, files: ["page.js"] });
    documentId = frame.documentId;
    await command("status");
  } catch {
    unavailable();
  }
})();
