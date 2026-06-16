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
  const translations = await requestTranslations(config, cleanTexts);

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

  return parseTranslations(content, texts);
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
    "如果某一项不应翻译，请按原文返回该 index 的 text。"
  ].join("\n");
}

async function requestOpenAICompatible(config, systemPrompt, userPayload) {
  const endpoint = resolveEndpoint(config.baseUrl, "openai");
  const response = await fetchJson(endpoint, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${config.apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: config.model,
      temperature: 0.1,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPayload }
      ]
    })
  });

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
      max_tokens: 4096,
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

async function fetchJson(url, init) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);

  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal
    });
    const text = await response.text();
    const data = text ? parseJsonSafe(text) : null;

    if (!response.ok) {
      throw new Error(formatHttpError(response.status, data, text));
    }

    if (!data) {
      throw new Error("AI 服务返回了空响应。");
    }

    return data;
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error("AI 请求超时。");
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
