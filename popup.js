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
      target: { tabId: tab.id },
      files: ["content.js"]
    });

    return sendTabMessage(tab.id, message);
  }
}

function sendTabMessage(tabId, message) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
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
