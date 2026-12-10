const CONFIG_KEY = "aitrans_config";
const DEFAULT_CONCURRENCY = 3;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 12;

const DEFAULT_CONFIG = {
  provider: "openai",
  baseUrl: "",
  apiKey: "",
  model: "gpt-5.4-mini",
  concurrency: DEFAULT_CONCURRENCY,
  systemPrompt: "请自然、准确地翻译网页文本，同时保留语气、标点、占位符、行内代码、URL、数字以及首尾空白。",
  sourceLanguage: "auto",
  targetLanguage: "zh-CN"
};

const LANGUAGE_NAMES = {
  auto: "自动识别语言",
  "zh-CN": "简体中文",
  "zh-TW": "繁体中文",
  en: "英语",
  ja: "日语",
  ko: "韩语",
  fr: "法语",
  de: "德语",
  es: "西班牙语",
  ru: "俄语",
  it: "意大利语",
  pt: "葡萄牙语",
  ar: "阿拉伯语",
  hi: "印地语",
  vi: "越南语",
  th: "泰语"
};

chrome.runtime.onInstalled.addListener(() => {
  getLocal(CONFIG_KEY)
    .then((items) => {
      if (!items[CONFIG_KEY]) {
        return setLocal({ [CONFIG_KEY]: DEFAULT_CONFIG });
      }
      return undefined;
    })
    .catch(() => undefined);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") {
    return false;
  }

  if (message.type === "AITRANS_TEST_CONFIG") {
    respond(sendResponse, testConfig(message.payload?.config));
    return true;
  }

  if (message.type === "AITRANS_TRANSLATE_BATCH") {
    respond(sendResponse, translateBatch(message.payload));
    return true;
  }

  if (message.type === "AITRANS_FRAME_BROADCAST") {
    // 顶层页面切换翻译后，通知同一标签页里的所有 iframe
    if (sender.tab?.id !== undefined) {
      chrome.tabs.sendMessage(sender.tab.id, { type: "AITRANS_FRAME_SET", enabled: Boolean(message.enabled) }, () => {
        void chrome.runtime.lastError;
      });
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "AITRANS_FRAME_QUERY") {
    // iframe 加载时询问顶层页面当前是否处于翻译状态
    if (sender.tab?.id === undefined) {
      sendResponse({ ok: true, enabled: false });
      return false;
    }
    chrome.tabs.sendMessage(sender.tab.id, { type: "AITRANS_POPUP_STATUS" }, { frameId: 0 }, (response) => {
      void chrome.runtime.lastError;
      sendResponse({ ok: true, enabled: Boolean(response?.enabled) });
    });
    return true;
  }

  if (message.type === "AITRANS_CLEAR_CACHE") {
    respond(sendResponse, clearCache().then(() => ({ ok: true })));
    return true;
  }

  if (message.type === "AITRANS_GET_CONFIG") {
    respond(sendResponse, getConfig().then((config) => ({ ok: true, config: safeConfig(config) })));
    return true;
  }

  return false;
});

function respond(sendResponse, promise) {
  promise
    .then((payload) => sendResponse(payload))
    .catch((error) => {
      sendResponse({
        ok: false,
        error: normalizeError(error)
      });
    });
}

async function testConfig(configOverride) {
  const config = normalizeConfig(configOverride);
  const translations = await requestTranslations(config, [
    "Connection test. Return a short translated sentence."
  ]);

  return {
    ok: true,
    message: "连接测试成功。",
    sample: translations[0] || ""
  };
}

async function translateBatch(payload) {
  const texts = Array.isArray(payload?.texts) ? payload.texts : [];
  const cleanTexts = texts.map((text) => String(text ?? ""));

  if (!cleanTexts.length) {
    return { ok: true, translations: [] };
  }

  const config = await getConfig();
  const keys = await Promise.all(cleanTexts.map((text) => cacheKeyFor(config, text)));
  const cached = await cacheGetMany(keys);
  const translations = cleanTexts.map((text, index) => cached[index]);
  const missingIndexes = [];
  translations.forEach((value, index) => {
    if (typeof value !== "string") {
      missingIndexes.push(index);
    }
  });

  if (missingIndexes.length) {
    const missingTexts = missingIndexes.map((index) => cleanTexts[index]);
    const fresh = await requestTranslationsWithRetry(config, missingTexts);
    const toStore = [];

    missingIndexes.forEach((originalIndex, i) => {
      const value = fresh[i];
      translations[originalIndex] = value;
      // 只缓存确实翻译过、且标记结构完整的结果
      if (typeof value === "string" && value !== missingTexts[i] && markersIntact(missingTexts[i], value)) {
        toStore.push([keys[originalIndex], value]);
      }
    });

    cachePutMany(toStore).catch(() => undefined);
  }

  return {
    ok: true,
    translations
  };
}

async function getConfig() {
  const items = await getLocal(CONFIG_KEY);
  return normalizeConfig(items[CONFIG_KEY]);
}

function normalizeConfig(rawConfig = {}) {
  const config = {
    ...DEFAULT_CONFIG,
    ...rawConfig
  };

  config.provider = inferProvider(config);
  config.baseUrl = String(config.baseUrl || "").trim().replace(/\/+$/, "");
  config.apiKey = String(config.apiKey || "").trim();
  config.model = String(config.model || "").trim();
  config.concurrency = normalizeConcurrency(config.concurrency);
  config.systemPrompt = String(config.systemPrompt || "").trim() || DEFAULT_CONFIG.systemPrompt;
  config.sourceLanguage = String(config.sourceLanguage || "auto");
  config.targetLanguage = String(config.targetLanguage || DEFAULT_CONFIG.targetLanguage);

  if (!config.baseUrl) {
    throw new Error("请填写 BaseURL。");
  }

  if (!config.apiKey) {
    throw new Error("请填写 API Key。");
  }

  if (!config.model) {
    throw new Error("请填写模型名称。");
  }

  return config;
}

function normalizeConcurrency(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_CONCURRENCY;
  }
  return Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, parsed));
}

function inferProvider(config) {
  if (config.provider === "anthropic" || config.provider === "openai") {
    return config.provider;
  }

  const baseUrl = String(config.baseUrl || "").toLowerCase();
  const model = String(config.model || "").toLowerCase();
  return baseUrl.includes("anthropic") || model.startsWith("claude") ? "anthropic" : "openai";
}

async function requestTranslationsWithRetry(config, texts) {
  try {
    return await requestTranslations(config, texts);
  } catch (error) {
    // 模型偶尔返回非法 JSON，重试一次
    if (error?.retryableParse) {
      return requestTranslations(config, texts);
    }
    throw error;
  }
}

async function requestTranslations(config, texts) {
  const prompt = buildSystemPrompt(config);
  const userPayload = JSON.stringify({
    sourceLanguage: languageName(config.sourceLanguage),
    targetLanguage: languageName(config.targetLanguage),
    items: texts.map((text, index) => ({ index, text }))
  });

  const content = config.provider === "anthropic"
    ? await requestAnthropic(config, prompt, userPayload)
    : await requestOpenAICompatible(config, prompt, userPayload);

  try {
    return parseTranslations(content, texts);
  } catch (error) {
    error.retryableParse = true;
    throw error;
  }
}

function buildSystemPrompt(config) {
  const source = languageName(config.sourceLanguage);
  const target = languageName(config.targetLanguage);

  return [
    config.systemPrompt,
    "",
    "你是 Chrome 扩展的网页翻译引擎。",
    `请将每一项从${source}翻译为${target}。`,
    "只返回严格 JSON，不要返回 Markdown 代码块或解释说明。",
    '必需 JSON 结构：{"translations":[{"index":0,"text":"translated text"}]}',
    "translations 数组必须为每个输入项精确返回一条结果。",
    "保持每个 index 不变。不要合并、拆分、添加、删除或重排条目。",
    "保留每一项文本的首尾空白。",
    "如果某一项不应翻译，请按原文返回该 index 的 text。",
    "部分条目包含形如 ⟦0⟧…⟦/0⟧ 的成对标记，表示原文里带链接、加粗等格式的片段。",
    "译文必须保留每一对标记且编号不变，不得新增、删除或合并标记；可以按目标语言语序调整各标记的先后位置，标记内只放对应片段的译文。"
  ].join("\n");
}

const jsonModeUnsupported = new Set();

async function requestOpenAICompatible(config, systemPrompt, userPayload) {
  const endpoint = resolveEndpoint(config.baseUrl, "openai");
  const useJsonMode = !jsonModeUnsupported.has(endpoint);
  const body = {
    model: config.model,
    temperature: 0.1,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPayload }
    ]
  };
  if (useJsonMode) {
    body.response_format = { type: "json_object" };
  }

  const init = (payload) => ({
    method: "POST",
    headers: {
      "Authorization": `Bearer ${config.apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  let response;
  try {
    response = await fetchJson(endpoint, init(body));
  } catch (error) {
    // 部分兼容接口不支持 response_format，记住后去掉重发
    if (useJsonMode && error?.status === 400 && /response_format|json/i.test(error.message)) {
      jsonModeUnsupported.add(endpoint);
      delete body.response_format;
      response = await fetchJson(endpoint, init(body));
    } else {
      throw error;
    }
  }

  const content = response?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("AI 响应中没有可用内容。");
  }

  return content;
}

async function requestAnthropic(config, systemPrompt, userPayload) {
  const endpoint = resolveEndpoint(config.baseUrl, "anthropic");
  const response = await fetchJson(endpoint, {
    method: "POST",
    headers: {
      "x-api-key": config.apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: config.model,
      max_tokens: 8192,
      temperature: 0.1,
      system: systemPrompt,
      messages: [
        { role: "user", content: userPayload }
      ]
    })
  });

  const content = Array.isArray(response?.content)
    ? response.content.map((part) => part?.text || "").join("")
    : "";

  if (!content.trim()) {
    throw new Error("Anthropic 响应中没有可用文本内容。");
  }

  return content;
}

function resolveEndpoint(baseUrl, provider) {
  const trimmed = baseUrl.replace(/\/+$/, "");

  if (provider === "anthropic") {
    if (/\/messages$/i.test(trimmed)) {
      return trimmed;
    }
    if (/\/v\d+$/i.test(trimmed)) {
      return `${trimmed}/messages`;
    }
    if (hostnameOf(trimmed).includes("anthropic.com")) {
      return `${trimmed}/v1/messages`;
    }
    return `${trimmed}/messages`;
  }

  if (/\/chat\/completions$/i.test(trimmed)) {
    return trimmed;
  }
  if (/\/v\d+$/i.test(trimmed)) {
    return `${trimmed}/chat/completions`;
  }
  if (hostnameOf(trimmed).includes("openai.com")) {
    return `${trimmed}/v1/chat/completions`;
  }
  return `${trimmed}/chat/completions`;
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);
const MAX_HTTP_RETRIES = 2;

async function fetchJson(url, init) {
  let lastError;
  for (let attempt = 0; attempt <= MAX_HTTP_RETRIES; attempt += 1) {
    try {
      return await fetchJsonOnce(url, init);
    } catch (error) {
      lastError = error;
      const retryable = error?.network || error?.timeout || RETRYABLE_STATUS.has(error?.status);
      if (!retryable || attempt === MAX_HTTP_RETRIES) {
        throw error;
      }
      const waitMs = error.retryAfterMs ?? 800 * 2 ** attempt;
      await sleep(Math.min(waitMs, 15000));
    }
  }
  throw lastError;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJsonOnce(url, init) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);

  try {
    let response;
    try {
      response = await fetch(url, {
        ...init,
        signal: controller.signal
      });
    } catch (error) {
      if (error?.name === "AbortError") {
        throw error;
      }
      const networkError = new Error(`网络请求失败：${error?.message || "未知错误"}`);
      networkError.network = true;
      throw networkError;
    }
    const text = await response.text();
    const data = text ? parseJsonSafe(text) : null;

    if (!response.ok) {
      const httpError = new Error(formatHttpError(response.status, data, text));
      httpError.status = response.status;
      const retryAfter = Number(response.headers.get("retry-after"));
      if (Number.isFinite(retryAfter) && retryAfter > 0) {
        httpError.retryAfterMs = retryAfter * 1000;
      }
      throw httpError;
    }

    if (!data) {
      throw new Error("AI 服务返回了空响应。");
    }

    return data;
  } catch (error) {
    if (error?.name === "AbortError") {
      const timeoutError = new Error("AI 请求超时。");
      timeoutError.timeout = true;
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function parseTranslations(content, originalTexts) {
  const jsonText = extractJson(content);
  const parsed = JSON.parse(jsonText);
  const entries = Array.isArray(parsed) ? parsed : parsed.translations;

  if (!Array.isArray(entries)) {
    throw new Error("AI 响应 JSON 必须包含 translations 数组。");
  }

  const output = originalTexts.slice();

  entries.forEach((entry, fallbackIndex) => {
    if (typeof entry === "string") {
      output[fallbackIndex] = entry;
      return;
    }

    if (!entry || typeof entry !== "object") {
      return;
    }

    const index = Number(entry.index);
    const text = typeof entry.text === "string" ? entry.text : entry.translation;

    if (Number.isInteger(index) && index >= 0 && index < output.length && typeof text === "string") {
      output[index] = text;
    }
  });

  return output.map((text, index) => typeof text === "string" ? text : originalTexts[index]);
}

function extractJson(content) {
  const trimmed = String(content || "")
    .trim()
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/i, "")
    .trim();

  try {
    JSON.parse(trimmed);
    return trimmed;
  } catch {
    const arrayStart = trimmed.indexOf("[");
    const arrayEnd = trimmed.lastIndexOf("]");
    const objectStart = trimmed.indexOf("{");
    const objectEnd = trimmed.lastIndexOf("}");

    if (arrayStart !== -1 && arrayEnd > arrayStart && (objectStart === -1 || arrayStart < objectStart)) {
      return trimmed.slice(arrayStart, arrayEnd + 1);
    }

    if (objectStart !== -1 && objectEnd > objectStart) {
      return trimmed.slice(objectStart, objectEnd + 1);
    }
  }

  throw new Error("AI 响应不是有效 JSON。");
}

function formatHttpError(status, data, fallbackText) {
  const message = data?.error?.message || data?.message || fallbackText || "未知服务错误。";
  return `AI 服务请求失败，HTTP ${status}: ${String(message).slice(0, 300)}`;
}

function parseJsonSafe(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function hostnameOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function languageName(code) {
  return LANGUAGE_NAMES[code] || code || "auto-detected language";
}

function safeConfig(config) {
  return {
    ...config,
    apiKey: config.apiKey ? "configured" : ""
  };
}

function normalizeError(error) {
  return {
    message: error?.message || "未知错误"
  };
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

// -----------------------------------------------------------------------------
// 译文缓存（IndexedDB，按 接口+模型+语言+提示词+原文 的 SHA-256 作为键）
// -----------------------------------------------------------------------------

const DB_NAME = "aitrans_cache";
const STORE_NAME = "translations";
const CACHE_MAX_ENTRIES = 20000;
let dbPromise = null;
let putsSincePrune = 0;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(STORE_NAME, { keyPath: "key" });
        store.createIndex("time", "time");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        dbPromise = null;
        reject(request.error);
      };
    });
  }
  return dbPromise;
}

async function cacheKeyFor(config, text) {
  const raw = [config.provider, config.baseUrl, config.model, config.sourceLanguage, config.targetLanguage, config.systemPrompt, text].join("\u0000");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function cacheGetMany(keys) {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const results = new Array(keys.length);
      keys.forEach((key, index) => {
        const request = store.get(key);
        request.onsuccess = () => {
          results[index] = request.result?.value;
        };
      });
      tx.oncomplete = () => resolve(results);
      tx.onerror = () => resolve(new Array(keys.length));
    });
  } catch {
    return new Array(keys.length);
  }
}

async function cachePutMany(entries) {
  if (!entries.length) {
    return;
  }
  const db = await openDb();
  const now = Date.now();
  await new Promise((resolve) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    entries.forEach(([key, value]) => store.put({ key, value, time: now }));
    tx.oncomplete = resolve;
    tx.onerror = resolve;
  });

  putsSincePrune += entries.length;
  if (putsSincePrune > 500) {
    putsSincePrune = 0;
    pruneCache().catch(() => undefined);
  }
}

async function pruneCache() {
  const db = await openDb();
  await new Promise((resolve) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const countRequest = store.count();
    countRequest.onsuccess = () => {
      let excess = countRequest.result - CACHE_MAX_ENTRIES;
      if (excess <= 0) {
        return;
      }
      // 删除最旧的条目
      store.index("time").openCursor().onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor && excess > 0) {
          cursor.delete();
          excess -= 1;
          cursor.continue();
        }
      };
    };
    tx.oncomplete = resolve;
    tx.onerror = resolve;
  });
}

async function clearCache() {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).clear();
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

function markersIntact(source, translated) {
  const pattern = /\u27E6(\/?)(\d+)\u27E7/g;
  const collect = (text) => (String(text).match(pattern) || []).sort().join(",");
  return collect(source) === collect(translated);
}
