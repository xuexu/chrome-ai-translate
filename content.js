(() => {
  "use strict";

  if (window.__AITRANS_CONTENT_LOADED__) {
    return;
  }
  window.__AITRANS_CONTENT_LOADED__ = true;

  const IS_TOP = window === window.top;
  const CONFIG_KEY = "aitrans_config";
  const POSITION_KEY = "aitrans_floating_position";
  const SITE_RULES_KEY = "aitrans_site_rules";
  const HOST_ATTR = "data-aitrans-host";

  // 整个子树都不翻译的标签
  const SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "CODE", "PRE", "KBD", "SAMP", "VAR", "NOSCRIPT", "SVG", "CANVAS",
    "MATH", "TEXTAREA", "INPUT", "SELECT", "OPTION", "IFRAME", "TEMPLATE", "OBJECT", "EMBED"
  ]);
  // 这些元素自身的属性需要翻译（即使子树被跳过）
  const ATTR_TARGETS = {
    placeholder: (el) => el.tagName === "INPUT" || el.tagName === "TEXTAREA",
    title: () => true,
    alt: (el) => el.tagName === "IMG" || el.tagName === "AREA" || (el.tagName === "INPUT" && el.type === "image")
  };
  const ATTR_NAMES = Object.keys(ATTR_TARGETS);

  const MAX_BATCH_ITEMS = 24;
  const MAX_BATCH_CHARS = 3200;
  const MAX_UNIT_CHARS = 2400;
  const MAX_UNIT_SEGMENTS = 40;
  const MAX_RETRIES = 2;
  const DEFAULT_CONCURRENCY = 3;
  const MIN_CONCURRENCY = 1;
  const MAX_CONCURRENCY = 12;
  const VIEWPORT_MARGIN = 320;
  const MUTATION_DEBOUNCE_MS = 250;
  const WALK_CHUNK = 1500;
  const CLIENT_CACHE_LIMIT = 3000;
  const MARK_OPEN = (i) => `\u27E6${i}\u27E7`;
  const MARK_CLOSE = (i) => `\u27E6/${i}\u27E7`;
  const MARK_RE = /\u27E6(\d+)\u27E7([\s\S]*?)\u27E6\/\1\u27E7/g;

  // 文本节点：原文 / 当前写入的译文 / 状态（pending | inflight | translated | failed）
  const originalTextMap = new WeakMap();
  const translatedTextMap = new WeakMap();
  let nodeState = new WeakMap();
  const originalNodes = new Set();
  const failedNodes = new Set();
  // 属性：el -> Map(attr -> { original, translated, state })
  let attrInfo = new WeakMap();
  const attrElements = new Set();

  const clientCache = new Map();

  const state = {
    enabled: false,
    mode: "idle",
    activeRequests: 0,
    generation: 0
  };

  let config = { concurrency: DEFAULT_CONCURRENCY, targetLanguage: "zh-CN", model: "" };
  let pendingUnits = [];
  let ui = null;
  let intersectionObserver = null;
  let observedElements = new WeakSet();
  let mutationObservers = [];
  let observedShadowRoots = new WeakSet();
  let queueTimer = 0;
  let applyingOwnMutation = 0;
  let mutationTimer = 0;
  let mutationRoots = new Set();
  let mutationTextNodes = new Set();
  let mutationAttrElements = new Set();

  boot();

  function boot() {
    loadConfig();
    setupRuntimeMessages();

    if (IS_TOP) {
      setupFloatingButton();
    } else {
      // 子 frame 跟随顶层页面的翻译状态
      sendRuntimeMessage({ type: "AITRANS_FRAME_QUERY" })
        .then((response) => {
          if (response?.enabled) {
            whenDomReady(() => setEnabled(true));
          }
        })
        .catch(() => undefined);
    }
  }

  // ---------------------------------------------------------------------------
  // 配置与消息
  // ---------------------------------------------------------------------------

  function loadConfig() {
    getLocal(CONFIG_KEY)
      .then((items) => applyConfig(items[CONFIG_KEY]))
      .catch(() => undefined);

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") {
        return;
      }
      if (changes[CONFIG_KEY]) {
        applyConfig(changes[CONFIG_KEY].newValue);
        if (state.enabled) {
          scheduleQueue();
        }
      }
      if (changes[SITE_RULES_KEY] && IS_TOP) {
        applySiteRules(changes[SITE_RULES_KEY].newValue, false);
      }
    });
  }

  function applyConfig(raw) {
    const next = {
      concurrency: normalizeConcurrency(raw?.concurrency),
      targetLanguage: String(raw?.targetLanguage || "zh-CN"),
      model: String(raw?.model || "")
    };
    if (next.targetLanguage !== config.targetLanguage || next.model !== config.model) {
      clientCache.clear();
    }
    config = next;
  }

  function setupRuntimeMessages() {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (!IS_TOP) {
        if (message?.type === "AITRANS_FRAME_SET") {
          setEnabled(Boolean(message.enabled));
        }
        return false;
      }

      if (message?.type === "AITRANS_POPUP_TOGGLE") {
        toggleTranslation()
          .then(() => sendResponse({ ok: true, enabled: state.enabled, mode: state.mode }))
          .catch((error) => sendResponse({ ok: false, error: { message: error.message } }));
        return true;
      }

      if (message?.type === "AITRANS_POPUP_STATUS") {
        sendResponse({ ok: true, enabled: state.enabled, mode: state.mode });
        return false;
      }

      return false;
    });
  }

  function broadcastToFrames(enabled) {
    sendRuntimeMessage({ type: "AITRANS_FRAME_BROADCAST", enabled }).catch(() => undefined);
  }

  // ---------------------------------------------------------------------------
  // 开关
  // ---------------------------------------------------------------------------

  async function toggleTranslation() {
    if (state.enabled && state.mode === "error" && failedNodes.size) {
      retryFailed();
      return;
    }

    if (state.enabled) {
      setEnabled(false);
      broadcastToFrames(false);
      ui?.setMode("idle", "已还原原文。");
      return;
    }

    setEnabled(true);
    broadcastToFrames(true);
  }

  function setEnabled(enabled) {
    if (enabled === state.enabled) {
      return;
    }

    if (enabled) {
      const root = document.body || document.documentElement;
      if (!root) {
        ui?.setMode("error", "页面 DOM 尚未就绪。");
        return;
      }
      state.enabled = true;
      state.generation += 1;
      ui?.setMode("translating", "正在翻译可见文本...");
      startObservers(root);
    } else {
      state.enabled = false;
      state.generation += 1;
      stopObservers();
      restoreOriginal();
    }
  }

  function retryFailed() {
    for (const node of failedNodes) {
      if (nodeState.get(node) === "failed") {
        nodeState.delete(node);
      }
    }
    failedNodes.clear();
    for (const el of attrElements) {
      const info = attrInfo.get(el);
      info?.forEach((entry) => {
        if (entry.state === "failed") {
          entry.state = undefined;
        }
      });
    }
    ui?.setMode("translating", "正在重试失败的段落...");
    rescanViewport();
  }

  function restoreOriginal() {
    pendingUnits = [];
    clearTimeout(queueTimer);
    applyingOwnMutation += 1;

    for (const node of originalNodes) {
      if (node.isConnected && originalTextMap.has(node) && node.nodeValue === translatedTextMap.get(node)) {
        node.nodeValue = originalTextMap.get(node);
      }
      nodeState.delete(node);
      translatedTextMap.delete(node);
    }
    originalNodes.clear();
    failedNodes.clear();

    for (const el of attrElements) {
      const info = attrInfo.get(el);
      info?.forEach((entry, attr) => {
        if (el.isConnected && entry.translated !== undefined && el.getAttribute(attr) === entry.translated) {
          el.setAttribute(attr, entry.original);
        }
      });
      attrInfo.delete(el);
    }
    attrElements.clear();
    // 丢弃所有 pending / inflight 状态（包括尚未写回、不在 originalNodes 里的节点）
    nodeState = new WeakMap();
    attrInfo = new WeakMap();

    releaseOwnMutation();
  }

  function releaseOwnMutation() {
    // MutationObserver 回调是微任务，setTimeout 保证我们自己的改动不会被当成页面改动
    setTimeout(() => {
      applyingOwnMutation = Math.max(0, applyingOwnMutation - 1);
    }, 0);
  }

  // ---------------------------------------------------------------------------
  // 观察者：只在开启翻译后工作，关闭时全部断开
  // ---------------------------------------------------------------------------

  function startObservers(root) {
    observedElements = new WeakSet();
    observedShadowRoots = new WeakSet();

    intersectionObserver = new IntersectionObserver((entries) => {
      if (!state.enabled) {
        return;
      }
      const targets = [];
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          targets.push(entry.target);
        }
      });
      if (targets.length) {
        handleTargets(targets);
      }
    }, {
      root: null,
      rootMargin: `${VIEWPORT_MARGIN}px 0px`,
      threshold: 0
    });

    observeMutations(document.documentElement);
    walkAndObserve(root, state.generation).then(() => {
      if (state.enabled && !pendingUnits.length && !state.activeRequests && state.mode === "translating") {
        // IntersectionObserver 的首次回调可能还没到，稍后再判断
        setTimeout(updateIdleMode, 400);
      }
    });
  }

  function stopObservers() {
    intersectionObserver?.disconnect();
    intersectionObserver = null;
    mutationObservers.forEach((observer) => observer.disconnect());
    mutationObservers = [];
    clearTimeout(mutationTimer);
    mutationRoots = new Set();
    mutationTextNodes = new Set();
    mutationAttrElements = new Set();
  }

  function observeElement(el) {
    if (el && !observedElements.has(el) && intersectionObserver) {
      observedElements.add(el);
      intersectionObserver.observe(el);
    }
  }

  // 分片遍历，避免大页面长任务卡顿；只做廉价判断，不读样式
  async function walkAndObserve(root, generation) {
    if (!root) {
      return;
    }

    const shadowRoots = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.TEXT_NODE) {
          return isBlank(node.nodeValue) ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_ACCEPT;
        }
        if (node.hasAttribute(HOST_ATTR)) {
          return NodeFilter.FILTER_REJECT;
        }
        if (hasTranslatableAttr(node)) {
          observeElement(node);
        }
        if (isSkippedElement(node)) {
          return NodeFilter.FILTER_REJECT;
        }
        if (node.shadowRoot) {
          shadowRoots.push(node.shadowRoot);
        }
        return NodeFilter.FILTER_SKIP;
      }
    });

    if (root.nodeType === Node.ELEMENT_NODE) {
      if (root.hasAttribute(HOST_ATTR) || isInsideSkipped(root)) {
        return;
      }
      if (hasTranslatableAttr(root)) {
        observeElement(root);
      }
      if (root.shadowRoot) {
        shadowRoots.push(root.shadowRoot);
      }
    } else if (root.nodeType === Node.TEXT_NODE) {
      if (!isBlank(root.nodeValue) && root.parentElement && !isInsideSkipped(root.parentElement)) {
        observeElement(root.parentElement);
      }
      return;
    }

    let count = 0;
    while (state.enabled && generation === state.generation) {
      const node = walker.nextNode();
      if (!node) {
        break;
      }
      observeElement(node.parentElement);
      count += 1;
      if (count % WALK_CHUNK === 0) {
        await yieldToMain();
      }
    }

    for (const shadowRoot of shadowRoots) {
      if (!state.enabled || generation !== state.generation) {
        return;
      }
      if (!observedShadowRoots.has(shadowRoot)) {
        observedShadowRoots.add(shadowRoot);
        observeMutations(shadowRoot);
      }
      await walkAndObserve(shadowRoot, generation);
    }
  }

  function observeMutations(target) {
    if (!target) {
      return;
    }

    const observer = new MutationObserver((records) => {
      if (applyingOwnMutation || !state.enabled) {
        return;
      }

      records.forEach((record) => {
        if (record.type === "childList") {
          record.addedNodes.forEach((node) => {
            if (!isInsideExtensionHost(node)) {
              mutationRoots.add(node);
            }
          });
          record.removedNodes.forEach((node) => {
            if (node.nodeType === Node.ELEMENT_NODE && observedElements.has(node)) {
              intersectionObserver?.unobserve(node);
              observedElements.delete(node);
            }
          });
        } else if (record.type === "characterData") {
          markTextNodeChanged(record.target);
          mutationTextNodes.add(record.target);
        } else if (record.type === "attributes") {
          markAttrChanged(record.target, record.attributeName);
          mutationAttrElements.add(record.target);
        }
      });

      scheduleMutationFlush();
    });

    observer.observe(target, {
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ATTR_NAMES,
      subtree: true
    });
    mutationObservers.push(observer);
  }

  function scheduleMutationFlush() {
    clearTimeout(mutationTimer);
    mutationTimer = setTimeout(() => {
      if (!state.enabled) {
        return;
      }

      const roots = mutationRoots;
      const textNodes = mutationTextNodes;
      const attrEls = mutationAttrElements;
      mutationRoots = new Set();
      mutationTextNodes = new Set();
      mutationAttrElements = new Set();

      // 新插入的节点：登记到 IntersectionObserver，首次回调会处理可见部分
      roots.forEach((root) => {
        if (root.isConnected) {
          walkAndObserve(root, state.generation);
        }
      });

      // 已观察元素里的文本 / 属性被页面改写：如果在视口内直接处理
      const targets = new Set();
      textNodes.forEach((node) => {
        const parent = node.parentElement;
        if (node.isConnected && parent) {
          if (observedElements.has(parent)) {
            if (isRectNearViewport(parent.getBoundingClientRect())) {
              targets.add(parent);
            }
          } else {
            observeElement(parent);
          }
        }
      });
      attrEls.forEach((el) => {
        if (el.isConnected && isRectNearViewport(el.getBoundingClientRect())) {
          targets.add(el);
        }
      });

      if (targets.size) {
        handleTargets(Array.from(targets));
      }
    }, MUTATION_DEBOUNCE_MS);
  }

  function rescanViewport() {
    if (!state.enabled) {
      return;
    }
    const root = document.body || document.documentElement;
    const targets = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
      acceptNode(el) {
        if (el.hasAttribute(HOST_ATTR)) {
          return NodeFilter.FILTER_REJECT;
        }
        return observedElements.has(el) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      }
    });
    let el;
    while ((el = walker.nextNode())) {
      if (isRectNearViewport(el.getBoundingClientRect())) {
        targets.push(el);
      }
    }
    if (targets.length) {
      handleTargets(targets);
    } else {
      updateIdleMode();
    }
  }

  // ---------------------------------------------------------------------------
  // 翻译单元：同一个块级元素内的内联文本合并成一段，带标记发送，保留链接等样式
  // ---------------------------------------------------------------------------

  function handleTargets(targets) {
    const cache = new Map();
    const blocks = new Set();
    const units = [];

    targets.forEach((target) => {
      if (!target.isConnected || isInsideExtensionHost(target)) {
        return;
      }

      units.push(...buildAttrUnits(target, cache));

      if (isInsideSkipped(target)) {
        return;
      }

      let hasText = false;
      for (const child of target.childNodes) {
        if (child.nodeType === Node.TEXT_NODE && !isBlank(child.nodeValue) && !nodeState.has(child)) {
          hasText = true;
          break;
        }
      }
      if (hasText) {
        blocks.add(findBlock(target, cache));
      }
    });

    blocks.forEach((block) => {
      units.push(...buildTextUnits(block, cache));
    });

    enqueueUnits(units);
  }

  function findBlock(el, cache) {
    let current = el;
    while (current) {
      if (!isInlineDisplay(current, cache)) {
        return current;
      }
      if (!current.parentElement) {
        return current;
      }
      current = current.parentElement;
    }
    return el;
  }

  function buildTextUnits(block, cache) {
    const isPageRoot = block === document.body || block === document.documentElement;
    const nodes = [];

    const walker = document.createTreeWalker(block, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.TEXT_NODE) {
          if (isBlank(node.nodeValue) || nodeState.has(node)) {
            return NodeFilter.FILTER_SKIP;
          }
          return isElementVisible(node.parentElement, cache) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        }
        if (node.hasAttribute(HOST_ATTR) || isSkippedElement(node)) {
          return NodeFilter.FILTER_REJECT;
        }
        // 嵌套块级元素由它自己的单元负责
        if (node !== block && !isInlineDisplay(node, cache)) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_SKIP;
      }
    });

    let node;
    while ((node = walker.nextNode())) {
      nodes.push(node);
    }

    if (!nodes.length) {
      return [];
    }

    const combined = nodes.map((item) => item.nodeValue).join("");
    if (!isMeaningfulText(combined)) {
      return [];
    }

    if (nodes.length === 1) {
      return [makeSingleUnit(nodes[0])];
    }

    // 太大的块（或直接挂在 body 上的零散文本）退化为逐节点翻译，且只取视口附近的
    if (isPageRoot || combined.length > MAX_UNIT_CHARS || nodes.length > MAX_UNIT_SEGMENTS) {
      return nodes
        .filter((item) => isMeaningfulText(item.nodeValue) && isRectNearViewport(rectOf(item.parentElement, cache)))
        .map(makeSingleUnit);
    }

    return [{
      kind: "text",
      nodes,
      originals: nodes.map((item) => item.nodeValue),
      requestText: nodes.map((item, index) => `${MARK_OPEN(index)}${item.nodeValue}${MARK_CLOSE(index)}`).join(""),
      retries: 0
    }];
  }

  function makeSingleUnit(node) {
    return {
      kind: "text",
      nodes: [node],
      originals: [node.nodeValue],
      requestText: node.nodeValue,
      retries: 0
    };
  }

  function buildAttrUnits(el, cache) {
    const units = [];
    if (!hasTranslatableAttr(el) || !isElementVisible(el, cache)) {
      return units;
    }

    ATTR_NAMES.forEach((attr) => {
      if (!ATTR_TARGETS[attr](el) || !el.hasAttribute(attr)) {
        return;
      }
      const value = el.getAttribute(attr) || "";
      if (!isMeaningfulText(value)) {
        return;
      }
      const entry = attrInfo.get(el)?.get(attr);
      if (entry?.state) {
        return;
      }
      setAttrState(el, attr, "pending");
      units.push({ kind: "attr", el, attr, original: value, requestText: value, retries: 0 });
    });

    return units;
  }

  // ---------------------------------------------------------------------------
  // 队列与请求
  // ---------------------------------------------------------------------------

  function enqueueUnits(units) {
    if (!state.enabled) {
      return;
    }
    if (!units.length) {
      updateIdleMode();
      return;
    }

    units.forEach((unit) => {
      if (unit.kind === "text") {
        unit.nodes.forEach((node) => nodeState.set(node, "pending"));
      }
      pendingUnits.push(unit);
    });
    scheduleQueue();
  }

  function scheduleQueue(delay = 60) {
    clearTimeout(queueTimer);
    queueTimer = setTimeout(processQueue, delay);
  }

  function processQueue() {
    if (!state.enabled) {
      return;
    }

    while (state.enabled && pendingUnits.length && state.activeRequests < config.concurrency) {
      const batch = takeBatch();
      if (!batch.length) {
        break;
      }
      translateBatch(batch, state.generation);
    }

    updateIdleMode();
  }

  function takeBatch() {
    const batch = [];
    let chars = 0;

    while (pendingUnits.length) {
      const unit = pendingUnits[0];

      if (!isUnitStillValid(unit)) {
        pendingUnits.shift();
        releaseUnit(unit);
        continue;
      }

      const cached = clientCache.get(cacheKey(unit.requestText));
      if (cached !== undefined) {
        pendingUnits.shift();
        if (!applyUnit(unit, cached)) {
          splitOrFail(unit);
        }
        continue;
      }

      const size = unit.requestText.length;
      if (batch.length && (batch.length >= MAX_BATCH_ITEMS || chars + size > MAX_BATCH_CHARS)) {
        break;
      }

      pendingUnits.shift();
      setUnitState(unit, "inflight");
      batch.push(unit);
      chars += size;
    }

    return batch;
  }

  async function translateBatch(batch, generation) {
    state.activeRequests += 1;
    ui?.setMode("translating");

    try {
      const response = await sendRuntimeMessage({
        type: "AITRANS_TRANSLATE_BATCH",
        payload: { texts: batch.map((unit) => unit.requestText) }
      });

      if (!response?.ok) {
        throw new Error(response?.error?.message || "翻译请求失败。");
      }

      if (generation !== state.generation) {
        return;
      }

      const translations = response.translations || [];
      batch.forEach((unit, index) => {
        const translated = translations[index];
        if (typeof translated !== "string") {
          splitOrFail(unit);
          return;
        }
        if (applyUnit(unit, translated)) {
          rememberClient(unit.requestText, translated);
        } else {
          splitOrFail(unit);
        }
      });
    } catch (error) {
      if (generation === state.generation) {
        handleBatchError(batch, error);
      }
    } finally {
      state.activeRequests = Math.max(0, state.activeRequests - 1);
      if (state.enabled && generation === state.generation) {
        if (pendingUnits.length) {
          scheduleQueue();
        }
        updateIdleMode();
      }
    }
  }

  function handleBatchError(batch, error) {
    let gaveUp = false;

    batch.forEach((unit) => {
      unit.retries += 1;
      if (unit.retries <= MAX_RETRIES) {
        setUnitState(unit, "pending");
        setTimeout(() => {
          if (state.enabled && isUnitStillValid(unit)) {
            pendingUnits.push(unit);
            scheduleQueue();
          } else {
            releaseUnit(unit);
          }
        }, 1500 * unit.retries);
      } else {
        markUnitFailed(unit);
        gaveUp = true;
      }
    });

    if (gaveUp) {
      ui?.setMode("error", `${error.message || "翻译失败。"} 点击悬浮球重试失败部分。`);
    } else {
      ui?.showTip(`请求出错，正在自动重试：${error.message || ""}`, 2600);
    }
  }

  // 标记没被模型正确保留时，把多段单元拆成逐节点翻译
  function splitOrFail(unit) {
    if (unit.kind === "text" && unit.nodes.length > 1) {
      releaseUnit(unit);
      const singles = unit.nodes
        .filter((node, index) => node.isConnected && node.nodeValue === unit.originals[index] && isMeaningfulText(node.nodeValue))
        .map(makeSingleUnit);
      singles.forEach((single) => nodeState.set(single.nodes[0], "pending"));
      pendingUnits.push(...singles);
      scheduleQueue();
      return;
    }
    markUnitFailed(unit);
  }

  function isUnitStillValid(unit) {
    if (unit.kind === "attr") {
      return unit.el.isConnected && unit.el.getAttribute(unit.attr) === unit.original;
    }
    return unit.nodes.every((node, index) => node.isConnected && node.nodeValue === unit.originals[index]);
  }

  function setUnitState(unit, value) {
    if (unit.kind === "attr") {
      setAttrState(unit.el, unit.attr, value);
    } else {
      unit.nodes.forEach((node) => nodeState.set(node, value));
    }
  }

  function releaseUnit(unit) {
    if (unit.kind === "attr") {
      const entry = attrInfo.get(unit.el)?.get(unit.attr);
      if (entry && entry.state !== "translated") {
        entry.state = undefined;
      }
      return;
    }
    unit.nodes.forEach((node) => {
      const status = nodeState.get(node);
      if (status === "pending" || status === "inflight") {
        nodeState.delete(node);
      }
    });
  }

  function markUnitFailed(unit) {
    setUnitState(unit, "failed");
    if (unit.kind === "text") {
      unit.nodes.forEach((node) => failedNodes.add(node));
    } else {
      attrElements.add(unit.el);
      failedNodes.add(unit.el);
    }
  }

  function updateIdleMode() {
    if (!state.enabled || state.activeRequests || pendingUnits.length) {
      return;
    }
    if (state.mode === "translating") {
      ui?.setMode("translated", "可见文本已翻译，滚动时会自动翻译新内容。");
    }
  }

  // ---------------------------------------------------------------------------
  // 写回
  // ---------------------------------------------------------------------------

  function applyUnit(unit, translated) {
    if (!state.enabled) {
      return true;
    }

    if (unit.kind === "attr") {
      if (!isUnitStillValid(unit)) {
        releaseUnit(unit);
        return true;
      }
      const value = String(translated).trim() || unit.original;
      const info = ensureAttrInfo(unit.el);
      const entry = info.get(unit.attr) || {};
      if (entry.original === undefined || unit.el.getAttribute(unit.attr) !== entry.translated) {
        entry.original = unit.original;
      }
      entry.translated = value;
      entry.state = "translated";
      info.set(unit.attr, entry);
      attrElements.add(unit.el);
      writeOwn(() => unit.el.setAttribute(unit.attr, value));
      return true;
    }

    let pieces;
    if (unit.nodes.length === 1) {
      pieces = [String(translated)];
    } else {
      pieces = parseMarkedText(String(translated), unit.nodes.length);
      if (!pieces) {
        return false;
      }
    }

    const compact = unit.nodes.length > 1 && isCompactScript(config.targetLanguage);

    writeOwn(() => {
      unit.nodes.forEach((node, index) => {
        if (!node.isConnected || node.nodeValue !== unit.originals[index]) {
          if (nodeState.get(node) === "inflight" || nodeState.get(node) === "pending") {
            nodeState.delete(node);
          }
          return;
        }
        const original = unit.originals[index];
        const value = fitWhitespace(original, pieces[index], compact);
        backupOriginal(node, original);
        node.nodeValue = value;
        translatedTextMap.set(node, value);
        nodeState.set(node, "translated");
      });
    });

    return true;
  }

  function writeOwn(fn) {
    applyingOwnMutation += 1;
    try {
      fn();
    } finally {
      releaseOwnMutation();
    }
  }

  // 解析 ⟦n⟧…⟦/n⟧；标记外的零散文字并入相邻片段；缺少任一编号即判失败
  function parseMarkedText(text, count) {
    const pieces = new Array(count).fill(undefined);
    let lastEnd = 0;
    let lastIndex = -1;
    let leading = "";
    let match;

    MARK_RE.lastIndex = 0;
    while ((match = MARK_RE.exec(text))) {
      const index = Number(match[1]);
      if (!Number.isInteger(index) || index < 0 || index >= count || pieces[index] !== undefined) {
        return null;
      }
      const between = text.slice(lastEnd, match.index);
      if (lastIndex === -1) {
        leading = between;
      } else if (between.trim()) {
        pieces[lastIndex] += between;
      }
      pieces[index] = (lastIndex === -1 ? leading : "") + match[2];
      lastIndex = index;
      lastEnd = MARK_RE.lastIndex;
    }

    if (pieces.some((piece) => piece === undefined)) {
      return null;
    }

    const tail = text.slice(lastEnd);
    if (tail.trim() && lastIndex !== -1) {
      pieces[lastIndex] += tail;
    }

    if (pieces.some((piece) => /\u27E6\/?\d+\u27E7/.test(piece))) {
      return null;
    }

    return pieces;
  }

  function fitWhitespace(original, translated, compact) {
    let leading = original.match(/^\s*/)?.[0] || "";
    let trailing = original.match(/\s*$/)?.[0] || "";
    if (compact) {
      // 中日文不需要词间空格，只保留换行
      leading = leading.includes("\n") ? leading : "";
      trailing = trailing.includes("\n") ? trailing : "";
    }
    return `${leading}${String(translated).trim()}${trailing}`;
  }

  function backupOriginal(node, text) {
    const previousTranslation = translatedTextMap.get(node);
    if (!originalTextMap.has(node) || (previousTranslation !== undefined && previousTranslation !== text)) {
      originalTextMap.set(node, text);
    }
    originalNodes.add(node);
  }

  function markTextNodeChanged(node) {
    if (node.nodeType !== Node.TEXT_NODE) {
      return;
    }
    const currentText = node.nodeValue || "";
    if (translatedTextMap.has(node) && translatedTextMap.get(node) !== currentText) {
      // 页面自己改了内容，以新内容为原文
      originalTextMap.set(node, currentText);
    }
    translatedTextMap.delete(node);
    nodeState.delete(node);
    failedNodes.delete(node);
  }

  function markAttrChanged(el, attr) {
    const entry = attrInfo.get(el)?.get(attr);
    if (!entry) {
      return;
    }
    const current = el.getAttribute(attr);
    if (current !== entry.translated) {
      entry.original = current;
      entry.translated = undefined;
      entry.state = undefined;
    }
  }

  function ensureAttrInfo(el) {
    let info = attrInfo.get(el);
    if (!info) {
      info = new Map();
      attrInfo.set(el, info);
    }
    return info;
  }

  function setAttrState(el, attr, value) {
    const info = ensureAttrInfo(el);
    const entry = info.get(attr) || {};
    entry.state = value;
    info.set(attr, entry);
    attrElements.add(el);
  }

  function cacheKey(text) {
    return text;
  }

  function rememberClient(text, translated) {
    if (clientCache.size >= CLIENT_CACHE_LIMIT) {
      clientCache.delete(clientCache.keys().next().value);
    }
    clientCache.set(cacheKey(text), translated);
  }

  // ---------------------------------------------------------------------------
  // 判断工具
  // ---------------------------------------------------------------------------

  function isBlank(text) {
    return !text || !/\S/.test(text);
  }

  function isMeaningfulText(text) {
    const trimmed = String(text || "").replace(/\s+/g, " ").trim();
    if (trimmed.length < 2) {
      return false;
    }
    if (!/\p{L}/u.test(trimmed)) {
      return false;
    }
    if (/^(https?:\/\/|www\.)\S+$/i.test(trimmed)) {
      return false;
    }
    return true;
  }

  function isSkippedElement(el) {
    if (SKIP_TAGS.has(el.tagName.toUpperCase())) {
      return true;
    }
    if (el.hasAttribute("hidden") || el.hasAttribute("data-aitrans-skip")) {
      return true;
    }
    if (el.getAttribute("aria-hidden") === "true" || el.getAttribute("translate") === "no") {
      return true;
    }
    if (el.isContentEditable && el.getAttribute("contenteditable") !== null) {
      return true;
    }
    return el.classList?.contains("notranslate") || false;
  }

  function isInsideSkipped(el) {
    let current = el;
    while (current) {
      if (current.nodeType === Node.ELEMENT_NODE && (current.hasAttribute(HOST_ATTR) || isSkippedElement(current))) {
        return true;
      }
      current = current.parentElement || (current.parentNode instanceof ShadowRoot ? current.parentNode.host : null);
    }
    return false;
  }

  function hasTranslatableAttr(el) {
    for (const attr of ATTR_NAMES) {
      if (el.hasAttribute(attr) && ATTR_TARGETS[attr](el)) {
        return true;
      }
    }
    return false;
  }

  function isInsideExtensionHost(node) {
    const element = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
    return Boolean(element?.closest?.(`[${HOST_ATTR}]`));
  }

  function cached(cache, el, key, compute) {
    let entry = cache.get(el);
    if (!entry) {
      entry = {};
      cache.set(el, entry);
    }
    if (!(key in entry)) {
      entry[key] = compute();
    }
    return entry[key];
  }

  function isInlineDisplay(el, cache) {
    return cached(cache, el, "inline", () => {
      const display = getComputedStyle(el).display;
      return display === "inline" || display === "contents" || display === "ruby" || display === "ruby-text";
    });
  }

  function isElementVisible(el, cache) {
    if (!el || !el.isConnected) {
      return false;
    }
    return cached(cache, el, "visible", () => {
      if (typeof el.checkVisibility === "function") {
        return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      }
      const style = getComputedStyle(el);
      return style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse" && Number(style.opacity) !== 0;
    });
  }

  function rectOf(el, cache) {
    return cached(cache, el, "rect", () => el.getBoundingClientRect());
  }

  function isRectNearViewport(rect) {
    if (!rect || (rect.width <= 0 && rect.height <= 0)) {
      return false;
    }
    return rect.bottom >= -VIEWPORT_MARGIN &&
      rect.top <= window.innerHeight + VIEWPORT_MARGIN &&
      rect.right >= -VIEWPORT_MARGIN &&
      rect.left <= window.innerWidth + VIEWPORT_MARGIN;
  }

  function isCompactScript(language) {
    return /^(zh|ja)/i.test(language || "");
  }

  function normalizeConcurrency(value) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) {
      return DEFAULT_CONCURRENCY;
    }
    return Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, parsed));
  }

  function yieldToMain() {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  function whenDomReady(fn) {
    if (document.body) {
      fn();
    } else {
      document.addEventListener("DOMContentLoaded", fn, { once: true });
    }
  }

  // ---------------------------------------------------------------------------
  // 悬浮球（仅顶层 frame）与站点规则
  // ---------------------------------------------------------------------------

  function setupFloatingButton() {
    injectFloatingButton();

    getLocal(SITE_RULES_KEY)
      .then((items) => applySiteRules(items[SITE_RULES_KEY], true))
      .catch(() => applySiteRules(null, true));
  }

  function applySiteRules(rawRules, isInitial) {
    const rules = normalizeSiteRules(rawRules);
    const host = location.hostname;
    const showButton = rules.showButtonDefault
      ? !rules.hideButton.includes(host)
      : rules.showButton.includes(host);

    ui?.setVisible(showButton);

    if (isInitial && rules.autoTranslate.includes(host)) {
      whenDomReady(() => {
        if (!state.enabled) {
          toggleTranslation();
        }
      });
    }
  }

  function normalizeSiteRules(raw) {
    return {
      showButtonDefault: raw?.showButtonDefault !== false,
      hideButton: Array.isArray(raw?.hideButton) ? raw.hideButton : [],
      showButton: Array.isArray(raw?.showButton) ? raw.showButton : [],
      autoTranslate: Array.isArray(raw?.autoTranslate) ? raw.autoTranslate : []
    };
  }

  function injectFloatingButton() {
    const host = document.createElement("div");
    host.setAttribute(HOST_ATTR, "true");
    host.style.cssText = [
      "position: fixed",
      "left: 0",
      "top: 0",
      "width: 58px",
      "height: 58px",
      "z-index: 2147483647",
      "pointer-events: auto",
      "isolation: isolate",
      "transition: transform 220ms ease",
      "display: none"
    ].join("; ");

    const shadow = host.attachShadow({ mode: "closed" });
    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        * { box-sizing: border-box; }
        .ball {
          width: 58px; height: 58px; border: 0; border-radius: 22px; color: #ffffff; cursor: grab;
          display: grid; place-items: center; font: 800 16px/1 "Segoe UI", sans-serif; letter-spacing: -0.03em;
          background: linear-gradient(145deg, #6f7b72, #3f4b44);
          box-shadow: 0 18px 40px rgba(0, 0, 0, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.28);
          user-select: none; touch-action: none;
          transition: transform 160ms ease, background 180ms ease, box-shadow 180ms ease;
        }
        .ball:hover { transform: translateY(-2px) scale(1.02); }
        .ball:active { cursor: grabbing; transform: scale(0.97); }
        .ball[data-collapsed="true"] {
          opacity: 0.82; box-shadow: 0 6px 16px rgba(0, 0, 0, 0.18), inset 0 1px 0 rgba(255, 255, 255, 0.28);
        }
        .ball[data-state="translating"] {
          background: linear-gradient(145deg, #1c73c9, #0f4f94);
          animation: breathe 900ms ease-in-out infinite alternate;
        }
        .ball[data-state="translated"] { background: linear-gradient(145deg, #10a37f, #08745b); }
        .ball[data-state="error"] {
          background: linear-gradient(145deg, #d33b2f, #8f1f18);
          animation: errorPulse 520ms ease-in-out 4;
        }
        .tip {
          position: absolute; right: 68px; top: 7px; max-width: 280px; min-width: 170px;
          border: 1px solid rgba(255, 255, 255, 0.48); border-radius: 16px; padding: 10px 12px;
          color: #16201a; background: rgba(255, 255, 246, 0.94); box-shadow: 0 16px 36px rgba(0, 0, 0, 0.16);
          font: 700 12px/1.45 "Segoe UI", sans-serif; opacity: 0; pointer-events: none;
          transform: translateX(8px); transition: opacity 160ms ease, transform 160ms ease;
        }
        .tip[data-side="right"] { right: auto; left: 68px; }
        .tip[data-show="true"] { opacity: 1; transform: translateX(0); }
        @keyframes breathe {
          from { box-shadow: 0 18px 40px rgba(28, 115, 201, 0.25), 0 0 0 0 rgba(28, 115, 201, 0.22); }
          to { box-shadow: 0 18px 40px rgba(28, 115, 201, 0.36), 0 0 0 10px rgba(28, 115, 201, 0); }
        }
        @keyframes errorPulse {
          50% { box-shadow: 0 18px 40px rgba(211, 59, 47, 0.28), 0 0 0 12px rgba(211, 59, 47, 0.16); }
        }
      </style>
      <button class="ball" data-state="idle" type="button" title="翻译可见文本">译</button>
      <div class="tip" role="status"></div>
    `;

    const ball = shadow.querySelector(".ball");
    const tip = shadow.querySelector(".tip");
    ui = createFloatingController(host, ball, tip);

    whenDomReady(() => (document.body || document.documentElement).appendChild(host));
    ui.restorePosition();
    window.addEventListener("resize", ui.keepInBounds, { passive: true });
    // 滚动条出现/消失不会触发 resize，用 ResizeObserver 兜底
    if (typeof ResizeObserver === "function") {
      whenDomReady(() => {
        try {
          new ResizeObserver(() => ui.keepInBounds()).observe(document.documentElement);
        } catch {
          // 忽略
        }
      });
    }
  }

  function createFloatingController(host, ball, tip) {
    const size = 58;
    const edge = 18;
    const peek = 14; // 收起时露在屏幕内的宽度
    const drag = { pointerId: null, startX: 0, startY: 0, originX: 0, originY: 0, moved: false };
    let position = defaultPosition();
    let tipTimer = 0;
    let collapseTimer = 0;
    let collapsed = false;
    let hover = false;
    let lastWidth = window.innerWidth;

    // 视口尺寸要扣掉页面滚动条，否则靠右收起时会被滚动条盖住
    function viewWidth() {
      const cw = document.documentElement?.clientWidth || 0;
      return cw > 0 ? Math.min(cw, window.innerWidth) : window.innerWidth;
    }

    function viewHeight() {
      const ch = document.documentElement?.clientHeight || 0;
      return ch > 0 ? Math.min(ch, window.innerHeight) : window.innerHeight;
    }

    // 鼠标移入展开，移出后稍等再收起
    host.addEventListener("pointerenter", (event) => {
      if (event.pointerType === "mouse") {
        hover = true;
        expand();
      }
    });
    host.addEventListener("pointerleave", (event) => {
      if (event.pointerType === "mouse") {
        hover = false;
        scheduleCollapse(600);
      }
    });
    ball.addEventListener("focus", expand);
    ball.addEventListener("blur", () => scheduleCollapse(600));

    ball.addEventListener("pointerdown", (event) => {
      // 触屏上点露出的边缘只负责展开，不触发翻译
      if (collapsed && event.pointerType !== "mouse") {
        expand();
        scheduleCollapse(3000);
        event.preventDefault();
        return;
      }
      drag.pointerId = event.pointerId;
      drag.startX = event.clientX;
      drag.startY = event.clientY;
      drag.originX = position.x;
      drag.originY = position.y;
      drag.moved = false;
      ball.setPointerCapture(event.pointerId);
      event.preventDefault();
    });

    ball.addEventListener("pointermove", (event) => {
      if (drag.pointerId !== event.pointerId) {
        return;
      }
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (Math.abs(dx) + Math.abs(dy) > 5) {
        drag.moved = true;
      }
      setPosition({ x: drag.originX + dx, y: drag.originY + dy });
    });

    ball.addEventListener("pointerup", (event) => {
      if (drag.pointerId !== event.pointerId) {
        return;
      }
      ball.releasePointerCapture(event.pointerId);
      drag.pointerId = null;
      if (drag.moved) {
        snapAndSave();
      } else {
        toggleTranslation();
      }
      scheduleCollapse(event.pointerType === "mouse" ? 800 : 3000);
    });

    ball.addEventListener("pointercancel", () => {
      drag.pointerId = null;
      snapAndSave();
    });

    function defaultPosition() {
      return {
        x: Math.max(edge, viewWidth() - size - edge),
        y: Math.max(edge, viewHeight() - size - 120)
      };
    }

    function setPosition(next) {
      position = {
        x: Math.min(Math.max(edge, next.x), Math.max(edge, viewWidth() - size - edge)),
        y: Math.min(Math.max(edge, next.y), Math.max(edge, viewHeight() - size - edge))
      };
      host.style.left = `${Math.round(position.x)}px`;
      host.style.top = `${Math.round(position.y)}px`;
      tip.dataset.side = position.x + size / 2 < viewWidth() / 2 ? "right" : "left";
    }

    function dockedSide() {
      if (position.x <= edge + 1) {
        return "left";
      }
      if (position.x >= viewWidth() - size - edge - 1) {
        return "right";
      }
      return null;
    }

    function expand() {
      clearTimeout(collapseTimer);
      collapsed = false;
      host.style.transform = "";
      ball.dataset.collapsed = "false";
    }

    function scheduleCollapse(delay) {
      clearTimeout(collapseTimer);
      collapseTimer = setTimeout(applyCollapse, delay);
    }

    // 靠边且没有交互时，把按钮移到屏幕外，只露出 peek 宽度
    function applyCollapse() {
      const side = dockedSide();
      const busy = hover || drag.pointerId !== null || tip.dataset.show === "true"
        || ball.matches(":focus-visible");
      if (!side || busy) {
        expand();
        return;
      }
      const offset = side === "left"
        ? -(position.x + size - peek)
        : viewWidth() - position.x - peek;
      collapsed = true;
      host.style.transform = `translateX(${Math.round(offset)}px)`;
      ball.dataset.collapsed = "true";
    }

    function snapAndSave() {
      const snapX = position.x + size / 2 < viewWidth() / 2
        ? edge
        : Math.max(edge, viewWidth() - size - edge);
      setPosition({ x: snapX, y: position.y });
      scheduleCollapse(800);
      setLocal({ [POSITION_KEY]: position }).catch(() => undefined);
    }

    function setMode(mode, message) {
      state.mode = mode;
      ball.dataset.state = mode;
      ball.textContent = mode === "translated" ? "已" : mode === "error" ? "!" : mode === "translating" ? "..." : "译";
      ball.title = mode === "translated"
        ? "还原原文"
        : mode === "translating"
          ? "正在翻译。点击可还原原文。"
          : mode === "error"
            ? "部分内容翻译失败。点击重试。"
            : "翻译可见文本";
      if (message) {
        showTip(message, mode === "error" ? 5200 : 2600);
      }
    }

    function showTip(message, duration) {
      clearTimeout(tipTimer);
      tip.textContent = message;
      tip.dataset.show = "true";
      expand();
      tipTimer = setTimeout(() => {
        tip.dataset.show = "false";
        scheduleCollapse(400);
      }, duration);
    }

    function setVisible(visible) {
      host.style.display = visible ? "block" : "none";
    }

    async function restorePosition() {
      try {
        const items = await getLocal(POSITION_KEY);
        const saved = items[POSITION_KEY];
        if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
          setPosition(saved);
          scheduleCollapse(1500);
          return;
        }
      } catch {
        // 存储不可用时使用默认位置
      }
      setPosition(defaultPosition());
      scheduleCollapse(1500);
    }

    function keepInBounds() {
      if (drag.pointerId !== null) {
        return;
      }
      // 按钮总是吸附在左右边缘，视口宽度变化后重新贴边
      const rightDocked = position.x + size / 2 >= lastWidth / 2;
      lastWidth = viewWidth();
      setPosition({ x: rightDocked ? lastWidth - size - edge : edge, y: position.y });
      if (collapsed) {
        applyCollapse();
      }
    }

    return { setMode, showTip, setVisible, restorePosition, keepInBounds };
  }

  // ---------------------------------------------------------------------------
  // chrome API 封装
  // ---------------------------------------------------------------------------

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
})();
