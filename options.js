const CONFIG_KEY = "aitrans_config";
const DEFAULT_CONCURRENCY = 3;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 12;

const DEFAULT_CONFIG = {
  provider: "openai",
  baseUrl: "https://api-xjp.1314510.xyz/v1",
  apiKey: "",
  model: "gpt-5.4-mini",
  concurrency: DEFAULT_CONCURRENCY,
  systemPrompt: "请自然、准确地翻译网页文本，同时保留语气、标点、占位符、行内代码、URL、数字以及首尾空白。",
  sourceLanguage: "auto",
  targetLanguage: "zh-CN"
};

const LANGUAGES = [
  ["auto", "自动识别"],
  ["zh-CN", "中文（简体）"],
  ["zh-TW", "中文（繁体）"],
  ["en", "英语"],
  ["ja", "日语"],
  ["ko", "韩语"],
  ["fr", "法语"],
  ["de", "德语"],
  ["es", "西班牙语"],
  ["ru", "俄语"],
  ["it", "意大利语"],
  ["pt", "葡萄牙语"],
  ["ar", "阿拉伯语"],
  ["hi", "印地语"],
  ["vi", "越南语"],
  ["th", "泰语"]
];

const form = document.querySelector("#optionsForm");
const statusEl = document.querySelector("#status");
const saveButton = document.querySelector("#saveButton");
const testButton = document.querySelector("#testButton");
const resetButton = document.querySelector("#resetButton");
let saveTimer = 0;

init();

async function init() {
  populateLanguageSelects();
  await loadConfig();

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    await saveConfig("设置已保存。");
  });

  form.addEventListener("input", scheduleAutoSave);
  form.addEventListener("change", scheduleAutoSave);

  resetButton.addEventListener("click", async () => {
    fillForm(DEFAULT_CONFIG);
    await setLocal({ [CONFIG_KEY]: DEFAULT_CONFIG });
    setStatus("已恢复默认设置。", "success");
  });

  testButton.addEventListener("click", testConnection);
}

function populateLanguageSelects() {
  const source = document.querySelector("#sourceLanguage");
  const target = document.querySelector("#targetLanguage");
  const html = LANGUAGES
    .map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`)
    .join("");

  source.innerHTML = html;
  target.innerHTML = LANGUAGES
    .filter(([value]) => value !== "auto")
    .map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`)
    .join("");
}

async function loadConfig() {
  const items = await getLocal(CONFIG_KEY);
  fillForm({
    ...DEFAULT_CONFIG,
    ...(items[CONFIG_KEY] || {})
  });
}

function fillForm(config) {
  for (const [key, value] of Object.entries(config)) {
    const field = form.elements.namedItem(key);
    if (field) {
      field.value = value ?? "";
    }
  }
}

function readForm() {
  return {
    provider: form.provider.value,
    baseUrl: form.baseUrl.value.trim(),
    apiKey: form.apiKey.value.trim(),
    model: form.model.value.trim(),
    concurrency: normalizeConcurrency(form.concurrency.value),
    systemPrompt: form.systemPrompt.value.trim(),
    sourceLanguage: form.sourceLanguage.value,
    targetLanguage: form.targetLanguage.value
  };
}

function scheduleAutoSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveConfig("设置已自动保存。").catch((error) => setStatus(error.message, "error"));
  }, 550);
}

async function saveConfig(message) {
  const config = readForm();
  await setLocal({ [CONFIG_KEY]: config });
  setStatus(message, "success");
}

async function testConnection() {
  testButton.disabled = true;
  saveButton.disabled = true;
  setStatus("正在测试连接...", "");

  try {
    const config = readForm();
    await setLocal({ [CONFIG_KEY]: config });
    const response = await sendRuntimeMessage({
      type: "AITRANS_TEST_CONFIG",
      payload: { config }
    });

    if (!response?.ok) {
      throw new Error(response?.error?.message || "连接测试失败。");
    }

    setStatus(`连接成功。样例：${response.sample || "未返回样例。"}`, "success");
  } catch (error) {
    setStatus(error.message || "连接测试失败。", "error");
  } finally {
    testButton.disabled = false;
    saveButton.disabled = false;
  }
}

function setStatus(message, type) {
  statusEl.textContent = message;
  statusEl.className = `status ${type || ""}`.trim();
}

function normalizeConcurrency(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_CONCURRENCY;
  }
  return Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, parsed));
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getLocal(keys) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(keys, (items) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
      } else {
        resolve(items);
      }
    });
  });
}

function setLocal(items) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set(items, () => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
      } else {
        resolve();
      }
    });
  });
}

function sendRuntimeMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
      } else {
        resolve(response);
      }
    });
  });
}
