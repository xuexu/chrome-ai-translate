const statusEl = document.querySelector("#status");
const toggleButton = document.querySelector("#toggleButton");
const optionsButton = document.querySelector("#optionsButton");

init();

function init() {
  toggleButton.addEventListener("click", async () => {
    toggleButton.disabled = true;
    try {
      const response = await sendToActiveTab({ type: "AITRANS_POPUP_TOGGLE" });
      if (!response?.ok) {
        throw new Error(response?.error?.message || "无法切换翻译状态。");
      }
      statusEl.textContent = response.enabled ? "当前标签页已开启翻译。" : "当前标签页已还原原文。";
    } catch (error) {
      statusEl.textContent = error.message;
    } finally {
      toggleButton.disabled = false;
    }
  });

  optionsButton.addEventListener("click", () => {
    chrome.runtime.openOptionsPage();
  });

  refreshStatus();
  setupSiteRules();
}

const SITE_RULES_KEY = "aitrans_site_rules";

async function setupSiteRules() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || !canInject(tab.url)) {
    return;
  }

  const host = new URL(tab.url).hostname;
  const section = document.querySelector("#siteSection");
  const showBox = document.querySelector("#siteShowButton");
  const autoBox = document.querySelector("#siteAutoTranslate");
  document.querySelector("#siteHost").textContent = host;
  section.hidden = false;

  const rules = await readRules();
  showBox.checked = rules.showButtonDefault ? !rules.hideButton.includes(host) : rules.showButton.includes(host);
  autoBox.checked = rules.autoTranslate.includes(host);

  showBox.addEventListener("change", async () => {
    const next = await readRules();
    const listName = next.showButtonDefault ? "hideButton" : "showButton";
    const shouldInclude = next.showButtonDefault ? !showBox.checked : showBox.checked;
    next[listName] = toggleInList(next[listName], host, shouldInclude);
    await chrome.storage.local.set({ [SITE_RULES_KEY]: next });
  });

  autoBox.addEventListener("change", async () => {
    const next = await readRules();
    next.autoTranslate = toggleInList(next.autoTranslate, host, autoBox.checked);
    await chrome.storage.local.set({ [SITE_RULES_KEY]: next });
  });
}

async function readRules() {
  const items = await chrome.storage.local.get(SITE_RULES_KEY);
  const raw = items[SITE_RULES_KEY] || {};
  return {
    ...raw,
    showButtonDefault: raw.showButtonDefault !== false,
    hideButton: Array.isArray(raw.hideButton) ? raw.hideButton : [],
    showButton: Array.isArray(raw.showButton) ? raw.showButton : [],
    autoTranslate: Array.isArray(raw.autoTranslate) ? raw.autoTranslate : []
  };
}

function toggleInList(list, value, include) {
  const set = new Set(list);
  if (include) {
    set.add(value);
  } else {
    set.delete(value);
  }
  return Array.from(set);
}

async function refreshStatus() {
  try {
    const response = await sendToActiveTab({ type: "AITRANS_POPUP_STATUS" });
    if (!response?.ok) {
      throw new Error("当前页面不可用。");
    }
    statusEl.textContent = response.enabled ? `当前状态：${modeText(response.mode)}` : "准备就绪。也可以使用页面右侧的悬浮翻译按钮。";
  } catch (error) {
    statusEl.textContent = "请打开 http 或 https 网页后使用翻译。";
  }
}

async function sendToActiveTab(message) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    throw new Error("没有找到活动标签页。");
  }

  try {
    return await sendTabMessage(tab.id, message);
  } catch (error) {
    if (!canInject(tab.url)) {
      throw error;
    }

    await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      files: ["content.js"]
    });

    return sendTabMessage(tab.id, message);
  }
}

function sendTabMessage(tabId, message) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, { frameId: 0 }, (response) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
      } else {
        resolve(response);
      }
    });
  });
}

function canInject(url = "") {
  return /^https?:\/\//i.test(url);
}

function modeText(mode) {
  const labels = {
    idle: "待翻译",
    translating: "翻译中",
    translated: "已翻译",
    error: "出错"
  };
  return labels[mode] || mode || "未知";
}
