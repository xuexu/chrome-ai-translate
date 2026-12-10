const CONFIG_KEY = "aitrans_config";
const PROFILES_KEY = "aitrans_profiles";
const ACTIVE_PROFILE_ID_KEY = "aitrans_active_profile_id";
const DEFAULT_PROFILE_ID = "default";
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
const profileSelect = document.querySelector("#profileSelect");
const profileNameInput = document.querySelector("#profileName");
const activateProfileButton = document.querySelector("#activateProfileButton");
const saveAsProfileButton = document.querySelector("#saveAsProfileButton");
const deleteProfileButton = document.querySelector("#deleteProfileButton");

let profiles = [];
let activeProfileId = DEFAULT_PROFILE_ID;
let saveTimer = 0;
let suppressAutoSave = false;

init();

async function init() {
  populateLanguageSelects();
  await loadProfiles();

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    await saveCurrentProfile("当前配置已保存并激活。");
  });

  form.addEventListener("input", scheduleAutoSave);
  form.addEventListener("change", scheduleAutoSave);

  profileSelect.addEventListener("change", async () => {
    await activateProfile(profileSelect.value, "已切换并激活所选配置。");
  });

  activateProfileButton.addEventListener("click", async () => {
    await activateProfile(profileSelect.value, "已激活所选配置。");
  });

  saveAsProfileButton.addEventListener("click", async () => {
    await saveAsNewProfile();
  });

  deleteProfileButton.addEventListener("click", async () => {
    await deleteSelectedProfile();
  });

  resetButton.addEventListener("click", async () => {
    fillForm(DEFAULT_CONFIG, profileNameInput.value || currentProfile()?.name || "默认配置");
    await saveCurrentProfile("当前配置已恢复为默认值并激活。");
  });

  testButton.addEventListener("click", testConnection);
  setupGlobalUiOptions();
}

const SITE_RULES_KEY = "aitrans_site_rules";

async function setupGlobalUiOptions() {
  const showDefault = document.querySelector("#showButtonDefault");
  const clearCacheButton = document.querySelector("#clearCacheButton");

  const items = await getLocal(SITE_RULES_KEY);
  showDefault.checked = items[SITE_RULES_KEY]?.showButtonDefault !== false;

  showDefault.addEventListener("change", async () => {
    const current = (await getLocal(SITE_RULES_KEY))[SITE_RULES_KEY] || {};
    await setLocal({ [SITE_RULES_KEY]: { ...current, showButtonDefault: showDefault.checked } });
    setStatus(showDefault.checked ? "所有网站默认显示悬浮球（可在弹窗里按站点隐藏）。" : "默认隐藏悬浮球，只在弹窗里勾选过的网站显示。", "success");
  });

  clearCacheButton.addEventListener("click", async () => {
    try {
      const response = await sendRuntimeMessage({ type: "AITRANS_CLEAR_CACHE" });
      if (!response?.ok) {
        throw new Error(response?.error?.message || "清空失败。");
      }
      setStatus("翻译缓存已清空。", "success");
    } catch (error) {
      setStatus(error.message, "error");
    }
  });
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

async function loadProfiles() {
  const items = await getLocal([CONFIG_KEY, PROFILES_KEY, ACTIVE_PROFILE_ID_KEY]);
  const activeConfig = normalizeConfig(items[CONFIG_KEY] || DEFAULT_CONFIG);
  profiles = normalizeProfiles(items[PROFILES_KEY], activeConfig);
  activeProfileId = pickActiveProfileId(items[ACTIVE_PROFILE_ID_KEY], profiles);

  const activeProfile = profiles.find((profile) => profile.id === activeProfileId) || profiles[0];
  activeProfileId = activeProfile.id;

  await persistProfiles(activeProfile.config);
  renderProfiles();
  fillForm(activeProfile.config, activeProfile.name);
  setStatus(`当前激活配置：${activeProfile.name}`, "success");
}

function normalizeProfiles(rawProfiles, fallbackConfig) {
  const now = Date.now();
  const list = Array.isArray(rawProfiles) ? rawProfiles : [];
  const normalized = list
    .filter((profile) => profile && typeof profile === "object")
    .map((profile, index) => ({
      id: String(profile.id || makeProfileId()),
      name: String(profile.name || `配置 ${index + 1}`),
      config: normalizeConfig(profile.config || fallbackConfig),
      createdAt: Number(profile.createdAt) || now,
      updatedAt: Number(profile.updatedAt) || now
    }));

  if (normalized.length) {
    return dedupeProfiles(normalized);
  }

  return [{
    id: DEFAULT_PROFILE_ID,
    name: "默认配置",
    config: fallbackConfig,
    createdAt: now,
    updatedAt: now
  }];
}

function dedupeProfiles(list) {
  const seen = new Set();
  return list.map((profile) => {
    if (!seen.has(profile.id)) {
      seen.add(profile.id);
      return profile;
    }
    const replacement = makeProfileId();
    seen.add(replacement);
    return { ...profile, id: replacement };
  });
}

function pickActiveProfileId(candidate, list) {
  if (candidate && list.some((profile) => profile.id === candidate)) {
    return candidate;
  }
  return list[0]?.id || DEFAULT_PROFILE_ID;
}

function renderProfiles() {
  profileSelect.innerHTML = profiles
    .map((profile) => {
      const selected = profile.id === activeProfileId ? " selected" : "";
      return `<option value="${escapeHtml(profile.id)}"${selected}>${escapeHtml(profile.name)}</option>`;
    })
    .join("");
  deleteProfileButton.disabled = profiles.length <= 1;
}

function fillForm(config, profileName) {
  suppressAutoSave = true;
  profileNameInput.value = profileName || "";

  for (const [key, value] of Object.entries(normalizeConfig(config))) {
    const field = form.elements.namedItem(key);
    if (field) {
      field.value = value ?? "";
    }
  }

  requestAnimationFrame(() => {
    suppressAutoSave = false;
  });
}

function readForm() {
  return normalizeConfig({
    provider: form.provider.value,
    baseUrl: form.baseUrl.value.trim(),
    apiKey: form.apiKey.value.trim(),
    model: form.model.value.trim(),
    concurrency: normalizeConcurrency(form.concurrency.value),
    systemPrompt: form.systemPrompt.value.trim(),
    sourceLanguage: form.sourceLanguage.value,
    targetLanguage: form.targetLanguage.value
  });
}

function scheduleAutoSave(event) {
  if (suppressAutoSave || event?.target === profileSelect) {
    return;
  }

  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveCurrentProfile("当前配置已自动保存。").catch((error) => setStatus(error.message, "error"));
  }, 650);
}

async function saveCurrentProfile(message) {
  const profile = currentProfile();
  if (!profile) {
    throw new Error("没有可保存的配置档案。");
  }

  const config = readForm();
  const name = normalizedProfileName(profileNameInput.value, profile.name);
  const now = Date.now();

  profiles = profiles.map((item) => item.id === profile.id
    ? { ...item, name, config, updatedAt: now }
    : item);
  activeProfileId = profile.id;

  await persistProfiles(config);
  renderProfiles();
  profileSelect.value = activeProfileId;
  setStatus(message, "success");
}

async function saveAsNewProfile() {
  const config = readForm();
  const name = uniqueProfileName(normalizedProfileName(profileNameInput.value, "新配置"));
  const now = Date.now();
  const profile = {
    id: makeProfileId(),
    name,
    config,
    createdAt: now,
    updatedAt: now
  };

  profiles = [...profiles, profile];
  activeProfileId = profile.id;
  await persistProfiles(config);
  renderProfiles();
  fillForm(config, name);
  profileSelect.value = activeProfileId;
  setStatus(`已另存并激活配置：${name}`, "success");
}

async function activateProfile(profileId, message) {
  const profile = profiles.find((item) => item.id === profileId);
  if (!profile) {
    setStatus("所选配置不存在。", "error");
    return;
  }

  clearTimeout(saveTimer);
  activeProfileId = profile.id;
  await persistProfiles(profile.config);
  renderProfiles();
  fillForm(profile.config, profile.name);
  profileSelect.value = activeProfileId;
  setStatus(message, "success");
}

async function deleteSelectedProfile() {
  const profile = currentProfile();
  if (!profile) {
    return;
  }

  if (profiles.length <= 1) {
    setStatus("至少需要保留一份配置。", "error");
    return;
  }

  const confirmed = window.confirm(`确定删除配置“${profile.name}”吗？此操作不可撤销。`);
  if (!confirmed) {
    return;
  }

  const oldIndex = profiles.findIndex((item) => item.id === profile.id);
  profiles = profiles.filter((item) => item.id !== profile.id);
  const nextProfile = profiles[Math.max(0, Math.min(oldIndex, profiles.length - 1))];
  activeProfileId = nextProfile.id;

  await persistProfiles(nextProfile.config);
  renderProfiles();
  fillForm(nextProfile.config, nextProfile.name);
  profileSelect.value = activeProfileId;
  setStatus(`已删除配置，并激活：${nextProfile.name}`, "success");
}

async function testConnection() {
  testButton.disabled = true;
  saveButton.disabled = true;
  setStatus("正在测试连接...", "");

  try {
    const config = readForm();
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

async function persistProfiles(activeConfig) {
  await setLocal({
    [PROFILES_KEY]: profiles,
    [ACTIVE_PROFILE_ID_KEY]: activeProfileId,
    [CONFIG_KEY]: activeConfig
  });
}

function currentProfile() {
  return profiles.find((profile) => profile.id === activeProfileId) || profiles[0] || null;
}

function normalizeConfig(config = {}) {
  return {
    ...DEFAULT_CONFIG,
    ...config,
    provider: config.provider === "anthropic" ? "anthropic" : "openai",
    baseUrl: String(config.baseUrl || DEFAULT_CONFIG.baseUrl).trim(),
    apiKey: String(config.apiKey || "").trim(),
    model: String(config.model || DEFAULT_CONFIG.model).trim(),
    concurrency: normalizeConcurrency(config.concurrency),
    systemPrompt: String(config.systemPrompt || DEFAULT_CONFIG.systemPrompt).trim(),
    sourceLanguage: String(config.sourceLanguage || DEFAULT_CONFIG.sourceLanguage),
    targetLanguage: String(config.targetLanguage || DEFAULT_CONFIG.targetLanguage)
  };
}

function normalizeConcurrency(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_CONCURRENCY;
  }
  return Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, parsed));
}

function normalizedProfileName(value, fallback) {
  const name = String(value || "").trim();
  return name || fallback || "未命名配置";
}

function uniqueProfileName(baseName) {
  const existing = new Set(profiles.map((profile) => profile.name));
  if (!existing.has(baseName)) {
    return baseName;
  }

  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${baseName} ${index}`;
    if (!existing.has(candidate)) {
      return candidate;
    }
  }

  return `${baseName} ${Date.now()}`;
}

function makeProfileId() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  return `profile_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

function setStatus(message, type) {
  statusEl.textContent = message;
  statusEl.className = `status ${type || ""}`.trim();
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
