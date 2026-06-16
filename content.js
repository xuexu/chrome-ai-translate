(() => {
  "use strict";

  if (window.__AITRANS_CONTENT_LOADED__) {
    return;
  }
  window.__AITRANS_CONTENT_LOADED__ = true;

  const CONFIG_KEY = "aitrans_config";
  const POSITION_KEY = "aitrans_floating_position";
  const HOST_ATTR = "data-aitrans-host";
  const BLACKLIST_SELECTOR = [
    "script",
    "style",
    "code",
    "pre",
    "kbd",
    "samp",
    "noscript",
    "svg",
    "canvas",
    "math",
    "textarea",
    "input",
    "select",
    "option",
    "iframe",
    "[hidden]",
    "[aria-hidden='true']",
    "[contenteditable='true']",
    "[data-aitrans-skip]"
  ].join(",");

  const MAX_BATCH_ITEMS = 28;
  const MAX_BATCH_CHARS = 3200;
  const DEFAULT_CONCURRENCY = 3;
  const MIN_CONCURRENCY = 1;
  const MAX_CONCURRENCY = 12;
  const VIEWPORT_MARGIN = 320;
  const MUTATION_DEBOUNCE_MS = 280;
  const RESCAN_DEBOUNCE_MS = 180;
  const RESCAN_AFTER_INTERACTION_DELAYS = [80, 360, 900];
  const VISIBILITY_ATTRIBUTES = new Set([
    "class",
    "style",
    "hidden",
    "aria-hidden",
    "aria-selected",
    "aria-expanded",
    "data-state",
    "data-active",
    "selected",
    "open",
    "inert"
  ]);

  const originalTextMap = new WeakMap();
  const translatedTextMap = new WeakMap();
  const nodeState = new WeakMap();
  const originalNodes = new Set();
  const pendingNodes = new Set();
  const observedElements = new WeakSet();

  const state = {
    enabled: false,
    mode: "idle",
    activeRequests: 0,
    generation: 0
  };

  let ui = null;
  let intersectionObserver = null;
  let mutationObserver = null;
  let queueTimer = 0;
  let queueBusy = false;
  let translationConcurrency = DEFAULT_CONCURRENCY;
  let applyingOwnMutation = false;
  let mutationTimer = 0;
  let rescanTimer = 0;
  let mutationRoots = new Set();
  let mutationTextNodes = new Set();

  boot();

  function boot() {
    injectFloatingButton();
    setupRuntimeMessages();
    setupConfigSync();
    setupNavigationAndInteractionRescan();

    if (document.documentElement) {
      setupMutationObserver();
    } else {
      document.addEventListener("DOMContentLoaded", setupMutationObserver, { once: true });
    }
  }

  function setupRuntimeMessages() {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (message?.type === "AITRANS_POPUP_TOGGLE") {
        toggleTranslation()
          .then(() => sendResponse({ ok: true, enabled: state.enabled, mode: state.mode }))
          .catch((error) => sendResponse({ ok: false, error: { message: error.message } }));
        return true;
      }

      if (message?.type === "AITRANS_POPUP_STATUS") {
        sendResponse({ ok: true, enabled: state.enabled, mode: state.mode });
        return true;
      }

      return false;
    });
  }

  function setupConfigSync() {
    loadTranslationConcurrency();

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local" || !changes[CONFIG_KEY]) {
        return;
      }

      translationConcurrency = normalizeConcurrency(changes[CONFIG_KEY].newValue?.concurrency);
      if (state.enabled) {
        scheduleQueue();
      }
    });
  }

  function setupNavigationAndInteractionRescan() {
    document.addEventListener("click", (event) => {
      if (!state.enabled || isInsideExtensionHost(event.target)) {
        return;
      }
      scheduleStaggeredRescan();
    }, true);

    document.addEventListener("keyup", (event) => {
      if (!state.enabled || !["Enter", " "].includes(event.key)) {
        return;
      }
      scheduleStaggeredRescan();
    }, true);

    window.addEventListener("popstate", scheduleStaggeredRescan, { passive: true });
    window.addEventListener("hashchange", scheduleStaggeredRescan, { passive: true });
    window.addEventListener("focus", () => scheduleFullRescan(RESCAN_DEBOUNCE_MS), { passive: true });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        scheduleFullRescan(RESCAN_DEBOUNCE_MS);
      }
    });

    patchHistoryMethod("pushState");
    patchHistoryMethod("replaceState");
  }

  function patchHistoryMethod(methodName) {
    const original = history[methodName];
    if (typeof original !== "function" || original.__aitransPatched) {
      return;
    }

    const patched = function patchedHistoryMethod(...args) {
      const result = original.apply(this, args);
      scheduleStaggeredRescan();
      return result;
    };
    patched.__aitransPatched = true;
    history[methodName] = patched;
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
      "isolation: isolate"
    ].join("; ");

    const shadow = host.attachShadow({ mode: "closed" });
    shadow.innerHTML = `
      <style>
        :host {
          all: initial;
        }

        * {
          box-sizing: border-box;
        }

        .ball {
          width: 58px;
          height: 58px;
          border: 0;
          border-radius: 22px;
          color: #ffffff;
          cursor: grab;
          display: grid;
          place-items: center;
          font: 800 16px/1 "Segoe UI", sans-serif;
          letter-spacing: -0.03em;
          background: linear-gradient(145deg, #6f7b72, #3f4b44);
          box-shadow: 0 18px 40px rgba(0, 0, 0, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.28);
          user-select: none;
          touch-action: none;
          transition: transform 160ms ease, background 180ms ease, box-shadow 180ms ease;
        }

        .ball:hover {
          transform: translateY(-2px) scale(1.02);
        }

        .ball:active {
          cursor: grabbing;
          transform: scale(0.97);
        }

        .ball[data-state="translating"] {
          background: linear-gradient(145deg, #1c73c9, #0f4f94);
          animation: breathe 900ms ease-in-out infinite alternate;
        }

        .ball[data-state="translated"] {
          background: linear-gradient(145deg, #10a37f, #08745b);
        }

        .ball[data-state="error"] {
          background: linear-gradient(145deg, #d33b2f, #8f1f18);
          animation: errorPulse 520ms ease-in-out 4;
        }

        .tip {
          position: absolute;
          right: 68px;
          top: 7px;
          max-width: 280px;
          min-width: 170px;
          border: 1px solid rgba(255, 255, 255, 0.48);
          border-radius: 16px;
          padding: 10px 12px;
          color: #16201a;
          background: rgba(255, 255, 246, 0.94);
          box-shadow: 0 16px 36px rgba(0, 0, 0, 0.16);
          font: 700 12px/1.45 "Segoe UI", sans-serif;
          opacity: 0;
          pointer-events: none;
          transform: translateX(8px);
          transition: opacity 160ms ease, transform 160ms ease;
        }

        .tip[data-show="true"] {
          opacity: 1;
          transform: translateX(0);
        }

        @keyframes breathe {
          from {
            box-shadow: 0 18px 40px rgba(28, 115, 201, 0.25), 0 0 0 0 rgba(28, 115, 201, 0.22);
          }
          to {
            box-shadow: 0 18px 40px rgba(28, 115, 201, 0.36), 0 0 0 10px rgba(28, 115, 201, 0);
          }
        }

        @keyframes errorPulse {
          50% {
            box-shadow: 0 18px 40px rgba(211, 59, 47, 0.28), 0 0 0 12px rgba(211, 59, 47, 0.16);
          }
        }
      </style>
      <button class="ball" data-state="idle" type="button" title="翻译可见文本">译</button>
      <div class="tip" role="status"></div>
    `;

    const ball = shadow.querySelector(".ball");
    const tip = shadow.querySelector(".tip");
    const controller = createFloatingController(host, ball, tip);
    ui = controller;

    appendWhenPossible(host);
    controller.restorePosition();
    window.addEventListener("resize", controller.keepInBounds, { passive: true });
  }

  function createFloatingController(host, ball, tip) {
    const size = 58;
    const edge = 18;
    const drag = {
      pointerId: null,
      startX: 0,
      startY: 0,
      originX: 0,
      originY: 0,
      moved: false
    };
    let position = defaultPosition();
    let tipTimer = 0;

    ball.addEventListener("pointerdown", (event) => {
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

      setPosition({
        x: drag.originX + dx,
        y: drag.originY + dy
      });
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
    });

    ball.addEventListener("pointercancel", () => {
      drag.pointerId = null;
      snapAndSave();
    });

    function defaultPosition() {
      return {
        x: Math.max(edge, window.innerWidth - size - edge),
        y: Math.max(edge, window.innerHeight - size - 120)
      };
    }

    function setPosition(next) {
      position = clampPosition(next);
      host.style.left = `${Math.round(position.x)}px`;
      host.style.top = `${Math.round(position.y)}px`;
    }

    function clampPosition(next) {
      return {
        x: Math.min(Math.max(edge, next.x), Math.max(edge, window.innerWidth - size - edge)),
        y: Math.min(Math.max(edge, next.y), Math.max(edge, window.innerHeight - size - edge))
      };
    }

    function snapAndSave() {
      const snapX = position.x + size / 2 < window.innerWidth / 2
        ? edge
        : Math.max(edge, window.innerWidth - size - edge);
      setPosition({ x: snapX, y: position.y });
      setLocal({ [POSITION_KEY]: position }).catch(() => undefined);
    }

    function setMode(mode, message) {
      state.mode = mode;
      ball.dataset.state = mode;
      ball.textContent = mode === "translated" ? "已" : mode === "error" ? "!" : mode === "translating" ? "..." : "译";
      ball.title = titleForMode(mode);

      if (message) {
        showTip(message, mode === "error" ? 5200 : 2600);
      }
    }

    function titleForMode(mode) {
      if (mode === "translated") {
        return "还原原文";
      }
      if (mode === "translating") {
        return "正在翻译。点击可还原原文。";
      }
      if (mode === "error") {
        return "翻译出错。点击可还原或重试。";
      }
      return "翻译可见文本";
    }

    function showTip(message, duration) {
      clearTimeout(tipTimer);
      tip.textContent = message;
      tip.dataset.show = "true";
      tipTimer = setTimeout(() => {
        tip.dataset.show = "false";
      }, duration);
    }

    async function restorePosition() {
      try {
        const items = await getLocal(POSITION_KEY);
        if (items[POSITION_KEY] && Number.isFinite(items[POSITION_KEY].x) && Number.isFinite(items[POSITION_KEY].y)) {
          setPosition(items[POSITION_KEY]);
          return;
        }
      } catch {
        // Ignore unavailable storage and use the default position.
      }
      setPosition(defaultPosition());
    }

    function keepInBounds() {
      setPosition(position);
    }

    return {
      setMode,
      showTip,
      restorePosition,
      keepInBounds
    };
  }

  function appendWhenPossible(host) {
    const parent = document.body || document.documentElement;
    if (parent) {
      parent.appendChild(host);
      return;
    }

    document.addEventListener("DOMContentLoaded", () => {
      (document.body || document.documentElement).appendChild(host);
    }, { once: true });
  }

  async function toggleTranslation() {
    if (state.enabled) {
      restoreOriginalText();
      return;
    }

    state.enabled = true;
    state.generation += 1;
    ui?.setMode("translating", "正在翻译可见文本...");
    await startVisibleTranslation();
  }

  async function startVisibleTranslation() {
    const root = document.body || document.documentElement;
    if (!root) {
      ui?.setMode("error", "页面 DOM 尚未就绪。");
      state.enabled = false;
      return;
    }

    ensureIntersectionObserver();
    rescanVisibleText();

    if (!pendingNodes.size && !state.activeRequests) {
      ui?.setMode("translated", "没有找到可见文本。");
    }
  }

  function restoreOriginalText() {
    state.enabled = false;
    state.generation += 1;
    pendingNodes.clear();
    applyingOwnMutation = true;

    for (const node of Array.from(originalNodes)) {
      if (!node.isConnected) {
        originalNodes.delete(node);
        continue;
      }

      if (originalTextMap.has(node)) {
        node.nodeValue = originalTextMap.get(node);
      }
      nodeState.delete(node);
      translatedTextMap.delete(node);
    }

    setTimeout(() => {
      applyingOwnMutation = false;
    }, 0);

    ui?.setMode("idle", "已还原原文。");
  }

  function ensureIntersectionObserver() {
    if (intersectionObserver) {
      return;
    }

    intersectionObserver = new IntersectionObserver((entries) => {
      if (!state.enabled) {
        return;
      }

      const nodes = [];
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          nodes.push(...collectTextNodes(entry.target, { visibleOnly: true }));
        }
      });
      enqueueNodes(nodes);
    }, {
      root: null,
      rootMargin: `${VIEWPORT_MARGIN}px 0px`,
      threshold: 0
    });
  }

  function setupMutationObserver() {
    if (mutationObserver || !document.documentElement) {
      return;
    }

    mutationObserver = new MutationObserver((records) => {
      if (applyingOwnMutation || !state.enabled) {
        return;
      }

      let shouldFullRescan = false;

      records.forEach((record) => {
        if (record.type === "childList") {
          record.addedNodes.forEach((node) => {
            if (!isInsideExtensionHost(node)) {
              mutationRoots.add(node);
            }
          });
        }

        if (record.type === "characterData" && record.target.nodeType === Node.TEXT_NODE) {
          markTextNodeChanged(record.target);
          mutationTextNodes.add(record.target);
        }

        if (record.type === "attributes" && !isInsideExtensionHost(record.target)) {
          mutationRoots.add(record.target);
          if (VISIBILITY_ATTRIBUTES.has(record.attributeName)) {
            shouldFullRescan = true;
          }
        }
      });

      scheduleMutationFlush();
      if (shouldFullRescan) {
        scheduleFullRescan(RESCAN_DEBOUNCE_MS);
      }
    });

    mutationObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: Array.from(VISIBILITY_ATTRIBUTES),
      childList: true,
      characterData: true,
      subtree: true
    });
  }

  function scheduleMutationFlush() {
    clearTimeout(mutationTimer);
    mutationTimer = setTimeout(() => {
      if (!state.enabled) {
        mutationRoots.clear();
        mutationTextNodes.clear();
        return;
      }

      const nodes = [];
      for (const root of mutationRoots) {
        watchTextContainers(root);
        nodes.push(...collectTextNodes(root, { visibleOnly: true }));
      }

      for (const textNode of mutationTextNodes) {
        if (isEligibleTextNode(textNode) && isNodeInViewport(textNode)) {
          nodes.push(textNode);
        }
      }

      mutationRoots = new Set();
      mutationTextNodes = new Set();
      enqueueNodes(nodes);
    }, MUTATION_DEBOUNCE_MS);
  }

  function scheduleFullRescan(delay = RESCAN_DEBOUNCE_MS) {
    if (!state.enabled) {
      return;
    }

    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => {
      rescanTimer = 0;
      rescanVisibleText();
    }, delay);
  }

  function scheduleStaggeredRescan() {
    if (!state.enabled) {
      return;
    }

    RESCAN_AFTER_INTERACTION_DELAYS.forEach((delay) => {
      setTimeout(() => {
        if (state.enabled) {
          rescanVisibleText();
        }
      }, delay);
    });
  }

  function rescanVisibleText() {
    const root = document.body || document.documentElement;
    if (!root || !state.enabled) {
      return;
    }

    ensureIntersectionObserver();
    watchTextContainers(root);
    enqueueNodes(collectTextNodes(root, { visibleOnly: true, limit: 12000 }));
  }

  function watchTextContainers(root) {
    if (!root || !intersectionObserver) {
      return;
    }

    const nodes = collectTextNodes(root, { visibleOnly: false, limit: 12000 });
    nodes.forEach((node) => {
      const target = getObservationTarget(node);
      if (target && !observedElements.has(target)) {
        observedElements.add(target);
        intersectionObserver.observe(target);
      }
    });
  }

  function getObservationTarget(node) {
    let element = node.parentElement;
    while (element && element.parentElement && element !== document.body) {
      const display = getComputedStyle(element).display;
      if (!display.includes("inline")) {
        return element;
      }
      element = element.parentElement;
    }
    return node.parentElement;
  }

  function collectTextNodes(root, options = {}) {
    const { visibleOnly = false, limit = 6000 } = options;
    const nodes = [];

    if (!root) {
      return nodes;
    }

    if (root.nodeType === Node.TEXT_NODE) {
      if (isEligibleTextNode(root) && (!visibleOnly || isNodeInViewport(root))) {
        nodes.push(root);
      }
      return nodes;
    }

    if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE && root.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) {
      return nodes;
    }

    if (root.nodeType === Node.ELEMENT_NODE && isElementBlacklisted(root)) {
      return nodes;
    }

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!isEligibleTextNode(node)) {
          return NodeFilter.FILTER_REJECT;
        }
        if (visibleOnly && !isNodeInViewport(node)) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    while (nodes.length < limit) {
      const node = walker.nextNode();
      if (!node) {
        break;
      }
      nodes.push(node);
    }

    return nodes;
  }

  function isEligibleTextNode(node) {
    if (!node || node.nodeType !== Node.TEXT_NODE) {
      return false;
    }

    const status = nodeState.get(node);
    if (status === "inflight" || status === "translated" || status === "failed") {
      return false;
    }

    const text = node.nodeValue || "";
    if (!isMeaningfulText(text)) {
      return false;
    }

    const parent = node.parentElement;
    if (!parent || isElementBlacklisted(parent) || !isElementStyleVisible(parent)) {
      return false;
    }

    return true;
  }

  function isMeaningfulText(text) {
    const trimmed = text.replace(/\s+/g, " ").trim();
    if (trimmed.length < 2 || trimmed.length > 1200) {
      return false;
    }
    if (!/[\p{L}]/u.test(trimmed)) {
      return false;
    }
    if (/^(https?:\/\/|www\.)\S+$/i.test(trimmed)) {
      return false;
    }
    if (/^[\p{N}\p{P}\p{S}\s]+$/u.test(trimmed)) {
      return false;
    }
    return true;
  }

  function isElementBlacklisted(element) {
    return Boolean(
      element.closest(BLACKLIST_SELECTOR) ||
      element.closest(`[${HOST_ATTR}]`)
    );
  }

  function isInsideExtensionHost(node) {
    if (!node) {
      return false;
    }

    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    return Boolean(element?.closest?.(`[${HOST_ATTR}]`));
  }

  function isElementStyleVisible(element) {
    if (!element.isConnected) {
      return false;
    }

    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse" && Number(style.opacity) !== 0;
  }

  function isNodeInViewport(node) {
    try {
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = Array.from(range.getClientRects());
      range.detach();

      return rects.some((rect) => {
        if (rect.width <= 0 || rect.height <= 0) {
          return false;
        }
        return rect.bottom >= -VIEWPORT_MARGIN &&
          rect.top <= window.innerHeight + VIEWPORT_MARGIN &&
          rect.right >= -VIEWPORT_MARGIN &&
          rect.left <= window.innerWidth + VIEWPORT_MARGIN;
      });
    } catch {
      return false;
    }
  }

  function enqueueNodes(nodes) {
    if (!state.enabled || !nodes.length) {
      return;
    }

    let added = 0;
    nodes.forEach((node) => {
      if (!isEligibleTextNode(node) || !isNodeInViewport(node) || pendingNodes.has(node)) {
        return;
      }
      nodeState.set(node, "pending");
      pendingNodes.add(node);
      added += 1;
    });

    if (added) {
      scheduleQueue();
    }
  }

  function scheduleQueue() {
    clearTimeout(queueTimer);
    queueTimer = setTimeout(processQueue, 80);
  }

  function processQueue() {
    if (queueBusy || !state.enabled) {
      return;
    }

    queueBusy = true;

    try {
      while (state.enabled && pendingNodes.size && state.activeRequests < translationConcurrency) {
        const batch = takeBatch();
        if (!batch.length) {
          break;
        }
        translateNodeBatch(batch, state.generation);
      }
    } finally {
      queueBusy = false;
      if (state.enabled && pendingNodes.size && state.activeRequests < translationConcurrency) {
        scheduleQueue();
      }

      if (state.enabled && state.activeRequests === 0 && !pendingNodes.size && state.mode !== "error") {
        ui?.setMode("translated", "可见文本已翻译。继续滚动会自动翻译更多内容。");
      }
    }
  }

  function takeBatch() {
    const batch = [];
    let chars = 0;

    for (const node of Array.from(pendingNodes)) {
      pendingNodes.delete(node);

      if (!isEligibleTextNode(node) || !isNodeInViewport(node)) {
        if (nodeState.get(node) === "pending") {
          nodeState.delete(node);
        }
        continue;
      }

      const text = node.nodeValue || "";
      if (batch.length && (batch.length >= MAX_BATCH_ITEMS || chars + text.length > MAX_BATCH_CHARS)) {
        pendingNodes.add(node);
        break;
      }

      backupOriginal(node, text);
      nodeState.set(node, "inflight");
      batch.push({ node, text });
      chars += text.length;
    }

    return batch;
  }

  async function translateNodeBatch(batch, generation) {
    state.activeRequests += 1;
    ui?.setMode("translating");

    try {
      const response = await sendRuntimeMessage({
        type: "AITRANS_TRANSLATE_BATCH",
        payload: {
          texts: batch.map((item) => item.text)
        }
      });

      if (!response?.ok) {
        throw new Error(response?.error?.message || "翻译请求失败。");
      }

      if (generation === state.generation) {
        applyTranslations(batch, response.translations || []);
      }
    } catch (error) {
      if (generation === state.generation) {
        batch.forEach(({ node }) => nodeState.set(node, "failed"));
        ui?.setMode("error", error.message || "翻译失败。");
      }
    } finally {
      state.activeRequests = Math.max(0, state.activeRequests - 1);
      if (state.enabled && generation === state.generation && pendingNodes.size) {
        scheduleQueue();
      }
      if (state.enabled && generation === state.generation && state.activeRequests === 0 && !pendingNodes.size && state.mode !== "error") {
        ui?.setMode("translated", "可见文本已翻译。继续滚动会自动翻译更多内容。");
      }
    }
  }

  function loadTranslationConcurrency() {
    getLocal(CONFIG_KEY)
      .then((items) => {
        translationConcurrency = normalizeConcurrency(items[CONFIG_KEY]?.concurrency);
      })
      .catch(() => {
        translationConcurrency = DEFAULT_CONCURRENCY;
      });
  }

  function normalizeConcurrency(value) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) {
      return DEFAULT_CONCURRENCY;
    }
    return Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, parsed));
  }

  function markTextNodeChanged(node) {
    const currentText = node.nodeValue || "";
    const previousTranslation = translatedTextMap.get(node);

    if (originalTextMap.has(node) && previousTranslation !== currentText) {
      originalTextMap.set(node, currentText);
    }

    pendingNodes.delete(node);
    nodeState.delete(node);
    translatedTextMap.delete(node);
  }

  function backupOriginal(node, text) {
    const previousTranslation = translatedTextMap.get(node);
    if (!originalTextMap.has(node) || (previousTranslation !== undefined && previousTranslation !== text)) {
      originalTextMap.set(node, text);
      originalNodes.add(node);
    }
  }

  function applyTranslations(batch, translations) {
    if (!state.enabled) {
      return;
    }

    applyingOwnMutation = true;

    batch.forEach(({ node, text }, index) => {
      if (!state.enabled || !node.isConnected) {
        nodeState.delete(node);
        return;
      }

      if ((node.nodeValue || "") !== text) {
        nodeState.delete(node);
        return;
      }

      const translated = typeof translations[index] === "string" ? translations[index] : text;
      const safeTranslated = preserveBoundaryWhitespace(text, translated);
      node.nodeValue = safeTranslated;
      translatedTextMap.set(node, safeTranslated);
      nodeState.set(node, "translated");
    });

    setTimeout(() => {
      applyingOwnMutation = false;
    }, 0);
  }

  function preserveBoundaryWhitespace(original, translated) {
    const leading = original.match(/^\s*/)?.[0] || "";
    const trailing = original.match(/\s*$/)?.[0] || "";
    return `${leading}${String(translated).trim()}${trailing}`;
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
