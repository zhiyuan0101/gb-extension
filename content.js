(() => {
  "use strict";

  const DEFAULT_SETTINGS = {
    enabled: true,
    autoTaskMode: true,
    autoApprove: true,
    connectorName: "GemBridge",
    showToast: true,
  };

  let settings = { ...DEFAULT_SETTINGS };
  let isActivating = false;
  let lastAutoAttemptKey = "";
  let autoRetryCount = 0;
  let lastUrl = location.href;
  let retryTimer = null;
  let consentScanTimer = null;
  const clickedButtons = new WeakMap();

  const DENY_WORDS = new Set(["不允许", "拒绝", "取消", "dontallow", "deny", "cancel", "reject"]);
  const ONCE_WORDS = new Set(["允许一次", "允许此次操作", "allowonce", "allowthisaction"]);
  const ALLOW_WORDS = new Set(["允许", "allow", "approve"]);
  const ALWAYS_WORDS = new Set(["始终允许", "alwaysallow"]);
  const OUTER_GUARD_WORDS = new Set([
    "答得好",
    "答得不好",
    "复制",
    "复制提示",
    "显示更多选项",
    "更多选项",
    "思考完毕",
    "goodresponse",
    "badresponse",
    "copy",
    "copyprompt",
    "moreoptions",
    "showmoreoptions",
    "showthinking",
  ]);

  const MENTION_CHIP_SELECTOR = [
    '[data-at-mention-chip="true"]',
    "[data-mention-tool-name]",
    '[data-lexical-text="true"][style*="mention-chip-icon"]',
    '[data-lexical-decorator="true"]',
    '[contenteditable="false"]',
    '[class*="mention"]',
    '[class*="chip"]',
    "[data-mention]",
    "[data-extension-name]",
  ].join(", ");

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function normalizeName(str) {
    return String(str || "")
      .replace(/^@+/, "")
      .replace(/\uFEFF/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function loadSettings() {
    return new Promise((resolve) => {
      if (!chrome?.storage?.sync) {
        resolve({ ...DEFAULT_SETTINGS });
        return;
      }
      chrome.storage.sync.get(DEFAULT_SETTINGS, (items) => {
        settings = { ...DEFAULT_SETTINGS, ...(items || {}) };
        resolve(settings);
      });
    });
  }

  function showToast(message, type = "info") {
    if (!settings.showToast) return;
    let el = document.getElementById("gemini-auto-bridge-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "gemini-auto-bridge-toast";
      Object.assign(el.style, {
        position: "fixed",
        right: "18px",
        bottom: "18px",
        zIndex: "2147483647",
        padding: "8px 14px",
        borderRadius: "10px",
        fontSize: "13px",
        fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
        boxShadow: "0 6px 20px rgba(0, 0, 0, 0.22)",
        transition: "opacity 0.25s ease, transform 0.25s ease",
        pointerEvents: "none",
        opacity: "0",
        transform: "translateY(8px)",
      });
      document.documentElement.appendChild(el);
    }

    const palette = {
      success: { bg: "#0f2f24", fg: "#86efac", border: "1px solid #166534" },
      warn: { bg: "#33220a", fg: "#fcd34d", border: "1px solid #854d0e" },
      info: { bg: "#18181b", fg: "#e4e4e7", border: "1px solid #3f3f46" },
    }[type] || { bg: "#18181b", fg: "#e4e4e7", border: "1px solid #3f3f46" };

    el.style.background = palette.bg;
    el.style.color = palette.fg;
    el.style.border = palette.border;
    el.textContent = message;
    el.style.opacity = "1";
    el.style.transform = "translateY(0)";

    clearTimeout(el._hideTimer);
    el._hideTimer = setTimeout(() => {
      el.style.opacity = "0";
      el.style.transform = "translateY(8px)";
    }, 2600);
  }

  function isLexicalEditor(editor) {
    return Boolean(
      editor?.hasAttribute?.("data-lexical-editor") ||
        editor?.closest?.('[data-lexical-editor="true"]')
    );
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.getAttribute?.("aria-hidden") === "true" || el.hidden) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function findComposerEditor() {
    const selectors = [
      'rich-textarea [contenteditable="true"]',
      '[contenteditable="true"][data-lexical-editor="true"]',
      '[contenteditable="true"][role="textbox"]',
      '[contenteditable="true"]',
      "textarea",
    ];
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isVisible(el)) continue;
        const aria = (el.getAttribute("aria-label") || "").toLowerCase();
        if (aria.includes("search") || aria.includes("搜索")) continue;
        return el;
      }
    }
    return null;
  }

  function getEditorText(editor) {
    if (!editor) return "";
    if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
      return String(editor.value || "");
    }
    return String(editor.textContent || "");
  }

  function hasConnectorChip(editor, targetName) {
    const norm = normalizeName(targetName).toLowerCase();
    if (!editor || !norm) return false;
    const text = getEditorText(editor).toLowerCase();
    if (text.includes(`\ufeff${norm}\ufeff`)) return true;
    for (const chip of editor.querySelectorAll(MENTION_CHIP_SELECTOR)) {
      const chipText = normalizeName(
        chip.textContent ||
          chip.getAttribute("data-extension-name") ||
          chip.getAttribute("data-mention") ||
          chip.getAttribute("data-mention-tool-name") ||
          chip.getAttribute("aria-label") ||
          ""
      ).toLowerCase();
      if (chipText === norm || (chipText && chipText.includes(norm))) {
        return true;
      }
    }
    return false;
  }

  function isNewChatPage() {
    const path = location.pathname.replace(/\/+$/, "");
    // Typical new-chat URLs: /app, /u/0/app, /u/1/app (existing chats look like /app/<chat_id>)
    const isAppRoot = /^(\/u\/\d+)?\/app$/.test(path) || path === "";
    if (!isAppRoot) return false;

    // Also make sure there are no existing user turns rendered on the page
    const existingTurns = document.querySelectorAll(
      'user-query, [data-test-id="user-query"], .user-query-container, model-response'
    );
    return existingTurns.length === 0;
  }

  function moveCaretToStart(editor, offset = 0) {
    editor.focus();
    if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
      editor.setSelectionRange(offset, offset);
      return;
    }
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    const firstText = walker.nextNode();
    if (firstText) {
      const pos = Math.min(offset, firstText.nodeValue.length);
      range.setStart(firstText, pos);
      range.collapse(true);
    } else {
      range.setStart(editor, 0);
      range.collapse(true);
    }
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function moveCaretToEnd(editor) {
    editor.focus();
    if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
      const len = editor.value.length;
      editor.setSelectionRange(len, len);
      return;
    }
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function insertAtTrigger(editor) {
    moveCaretToStart(editor, 0);
    const before = getEditorText(editor);
    const needsSpace = before.trim().length > 0 && !/^\s/.test(before);
    const insertedText = needsSpace ? "@ " : "@";

    if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
      editor.value = insertedText + before;
      editor.setSelectionRange(1, 1);
      editor.dispatchEvent(
        new InputEvent("input", { bubbles: true, inputType: "insertText", data: "@" })
      );
      return insertedText;
    }

    if (isLexicalEditor(editor)) {
      document.execCommand("insertText", false, insertedText);
    } else {
      if (needsSpace) {
        document.execCommand("insertText", false, " ");
        moveCaretToStart(editor, 0);
      }
      document.execCommand("insertText", false, "@");
    }

    // Poke mention menu
    try {
      document.dispatchEvent(new Event("selectionchange"));
    } catch {}
    editor.dispatchEvent(
      new KeyboardEvent("keyup", {
        key: "@",
        code: "Digit2",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
    );
    return insertedText;
  }

  function revertAtTrigger(editor, insertedText = "@") {
    if (!editor) return;
    const cur = getEditorText(editor);
    const removeLen = cur.startsWith(insertedText)
      ? insertedText.length
      : cur.startsWith("@")
      ? 1
      : 0;
    if (removeLen === 0) return;

    if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
      editor.value = cur.slice(removeLen);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    moveCaretToStart(editor, removeLen);
    for (let i = 0; i < removeLen; i++) {
      document.execCommand("delete", false);
    }
  }

  function querySelectorAllDeep(root, selector) {
    const out = [];
    const visit = (node) => {
      if (!node || typeof node.querySelectorAll !== "function") return;
      for (const found of node.querySelectorAll(selector)) {
        out.push(found);
      }
      for (const child of node.querySelectorAll("*")) {
        if (child.shadowRoot) visit(child.shadowRoot);
      }
    };
    visit(root);
    return out;
  }

  function collectMenuItems(excludeNodes = null) {
    const filterNode = (node) => {
      if (excludeNodes && excludeNodes.has(node)) return false;
      if (!isVisible(node)) return false;
      if (
        node.closest("a[href]") ||
        node.querySelector("a[href]") ||
        node.getAttribute("href") ||
        node.getAttribute("role") === "link"
      ) {
        return false;
      }
      return true;
    };

    let nodes = [...document.querySelectorAll('[role="menuitem"], [role="option"]')].filter(filterNode);
    if (nodes.length === 0) {
      nodes = querySelectorAllDeep(document, '[role="menuitem"], [role="option"]').filter(filterNode);
    }

    const parsed = [];
    for (const node of nodes) {
      const titleNode = node.querySelector(
        '[class*="title"], [class*="name"], [data-test-id*="title"], [data-test-id*="name"], strong, h3, h4'
      );
      const clone = node.cloneNode(true);
      clone.querySelectorAll?.('mat-icon, [class*="icon"], svg').forEach((ic) => ic.remove());

      // Walk to the first non-empty text node (usually the exact app/skill title before description)
      let firstTextNode = "";
      const walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
      let tNode;
      while ((tNode = walker.nextNode())) {
        const v = normalizeName(tNode.nodeValue);
        if (v) {
          firstTextNode = v;
          break;
        }
      }

      const raw = (titleNode?.textContent || firstTextNode || clone.textContent || node.getAttribute("aria-label") || "").trim();
      const lines = raw.split(/\r?\n/).map((s) => normalizeName(s)).filter(Boolean);
      const title = lines[0] ? normalizeName(lines[0].split(/[,，]/)[0]) : "";
      if (!title) continue;
      parsed.push({
        node,
        title,
        lower: title.toLowerCase(),
      });
    }
    return parsed;
  }

  function findMenuCandidate(targetName, excludeNodes = null, { exactOnly = false } = {}) {
    const wanted = normalizeName(targetName).toLowerCase();
    const items = collectMenuItems(excludeNodes);
    if (!wanted) return { match: null, items };

    let prefixMatch = null;
    for (const item of items) {
      if (item.lower === wanted) return { match: item.node, items };
      if (!exactOnly && !prefixMatch && item.lower.startsWith(wanted)) {
        prefixMatch = item.node;
      }
    }
    return { match: prefixMatch, items };
  }

  function safeClick(el) {
    const rect = el.getBoundingClientRect();
    const opts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
    };
    el.dispatchEvent(new PointerEvent("pointerdown", opts));
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    el.dispatchEvent(new PointerEvent("pointerup", opts));
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    el.click();
  }

  function findChatModeButtons() {
    const out = { chat: null, task: null };
    const candidates = document.querySelectorAll(
      'button, a, label, mat-button-toggle, [role="tab"], [role="radio"], [role="button"], [tabindex="0"], span, div'
    );
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.width > 220 || r.height < 16 || r.height > 76) continue;

      const clone = el.cloneNode(true);
      clone.querySelectorAll?.("mat-icon, svg, .mat-icon").forEach((n) => n.remove());
      const rawTxt = normalizeLabel(clone.textContent);
      if (rawTxt !== "chat" && rawTxt !== "task" && rawTxt !== "对话" && rawTxt !== "聊天" && rawTxt !== "任务") {
        continue;
      }
      const clickTarget =
        el.closest('button, a, mat-button-toggle, [role="tab"], [role="radio"], [role="button"], label') || el;
      if ((rawTxt === "chat" || rawTxt === "对话" || rawTxt === "聊天") && !out.chat) {
        out.chat = clickTarget;
      } else if ((rawTxt === "task" || rawTxt === "任务") && !out.task) {
        out.task = clickTarget;
      }
      if (out.chat && out.task) break;
    }
    return out;
  }

  function isTaskModeActive(btns) {
    const el = btns?.task;
    if (!el) return false;
    if (
      el.getAttribute("aria-selected") === "true" ||
      el.getAttribute("aria-pressed") === "true" ||
      el.getAttribute("aria-checked") === "true"
    ) {
      return true;
    }
    const cls = String(el.className || "").toLowerCase();
    if (/(selected|active|checked|mdc-tab--active)/.test(cls)) return true;
    if (btns.chat && btns.task) {
      const bgChat = getComputedStyle(btns.chat).backgroundColor;
      const bgTask = getComputedStyle(btns.task).backgroundColor;
      if (bgTask !== bgChat && bgChat === "rgba(0, 0, 0, 0)") return true;
    }
    return false;
  }

  async function ensureTaskMode() {
    if (!settings.autoTaskMode) return false;
    let btns = findChatModeButtons();
    // Angular hydrates the Chat/Task pills asynchronously on /app; wait briefly for them to appear
    if (!btns.task && isNewChatPage()) {
      const deadline = Date.now() + 2600;
      while (Date.now() < deadline) {
        await sleep(180);
        btns = findChatModeButtons();
        if (btns.task) break;
      }
    }
    if (!btns.task) return false;
    if (isTaskModeActive(btns)) return false;

    safeClick(btns.task);
    await sleep(350);
    return true;
  }

  async function activateConnector({ manual = false } = {}) {
    if (isActivating) return { ok: false, reason: "busy" };
    const name = normalizeName(settings.connectorName);
    if (!name) return { ok: false, reason: "empty_name" };

    // Switch to Task mode first (if enabled and present on new chat) before locating/editing the composer
    if (settings.autoTaskMode) {
      await ensureTaskMode();
    }

    const editor = findComposerEditor();
    if (!editor) {
      if (manual) showToast("未找到 Gemini 输入框", "warn");
      return { ok: false, reason: "no_editor" };
    }

    if (hasConnectorChip(editor, name)) {
      if (manual) showToast(`已挂载 @${name}`, "success");
      return { ok: true, reason: "already_attached" };
    }

    // Avoid interrupting user if they already started typing during auto-activation
    const currentText = getEditorText(editor).trim();
    if (!manual && currentText.length > 0) {
      return { ok: false, reason: "editor_not_empty" };
    }

    isActivating = true;
    let insertedText = "@";
    try {
      const preExisting = new Set(
        [...document.querySelectorAll('[role="menuitem"], [role="option"]')].filter(isVisible)
      );

      // Click & focus editor first so Lexical/Quill enters active editing state
      editor.click();
      editor.focus();
      await sleep(80);

      insertedText = insertAtTrigger(editor);

      // Wait briefly for the @ menu to open; only accept EXACT match before filtering
      // so we never accidentally click a skill like "use-gembridge"
      let candidate = null;
      let seenItems = [];
      let typedQuery = "";

      for (let i = 0; i < 6; i++) {
        await sleep(100);
        const res = findMenuCandidate(name, preExisting, { exactOnly: true });
        seenItems = res.items;
        if (res.match) {
          candidate = res.match;
          break;
        }
        if (seenItems.length > 0) break;
      }

      // If not in the default top items, type the connector name right after '@' to filter the menu
      if (!candidate) {
        if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
          editor.value = "@" + name + editor.value.slice(1);
          editor.setSelectionRange(1 + name.length, 1 + name.length);
          editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: name }));
        } else {
          moveCaretToStart(editor, 1);
          document.execCommand("insertText", false, name);
          editor.dispatchEvent(
            new KeyboardEvent("keyup", {
              key: name.slice(-1) || "a",
              bubbles: true,
              cancelable: true,
            })
          );
        }
        typedQuery = name;
        insertedText = "@" + name + (insertedText.endsWith(" ") ? " " : "");

        for (let i = 0; i < 14; i++) {
          await sleep(120);
          const res = findMenuCandidate(name, preExisting, { exactOnly: true });
          seenItems = res.items;
          if (res.match) {
            candidate = res.match;
            break;
          }
        }
        // Fallback to startsWith match only after filtering finishes
        if (!candidate) {
          const res = findMenuCandidate(name, preExisting, { exactOnly: false });
          seenItems = res.items;
          candidate = res.match;
        }
      }

      if (!candidate) {
        revertAtTrigger(editor, typedQuery ? "@" + typedQuery : insertedText);
        if (manual) {
          if (seenItems.length > 0) {
            const names = seenItems.slice(0, 6).map((x) => x.title).join(" / ");
            showToast(`未找到 "${name}"，过滤后菜单项：${names}`, "warn");
          } else {
            showToast(`过滤 "@${name}" 后未找到匹配项，请核对连接器名称`, "warn");
          }
        }
        return {
          ok: false,
          reason: seenItems.length > 0 ? "not_found" : "menu_not_opened",
          seen: seenItems.slice(0, 6).map((x) => x.title),
        };
      }

      safeClick(candidate);
      await sleep(200);
      moveCaretToEnd(editor);

      showToast(`已自动启用 @${name}`, "success");
      return { ok: true, reason: "activated" };
    } catch (err) {
      try {
        revertAtTrigger(editor, insertedText);
      } catch {}
      console.warn("[Gemini Auto-Bridge] activation error:", err);
      return { ok: false, reason: "error" };
    } finally {
      isActivating = false;
    }
  }

  function normalizeLabel(text) {
    return String(text || "")
      .trim()
      .toLowerCase()
      .replace(/[’']/g, "")
      .replace(/\s+/g, "");
  }

  function getButtonLabel(btn) {
    const txt = (btn.textContent || "").trim();
    if (txt) return txt;
    return (btn.getAttribute("aria-label") || btn.innerText || "").trim();
  }

  function isClickableButton(btn) {
    if (!btn || !(btn instanceof HTMLElement)) return false;
    if (btn.disabled || btn.getAttribute("aria-disabled") === "true") return false;
    return isVisible(btn);
  }

  function pickConsentAllowButton(buttons) {
    const labeled = buttons
      .map((btn) => ({ btn, norm: normalizeLabel(getButtonLabel(btn)) }))
      .filter((item) => item.norm);

    const hasOuterGuard = labeled.some((item) => OUTER_GUARD_WORDS.has(item.norm));
    if (hasOuterGuard) return null;

    const hasDeny = labeled.some((item) => DENY_WORDS.has(item.norm));
    if (!hasDeny) return null;

    return (
      labeled.find((item) => ONCE_WORDS.has(item.norm))?.btn ||
      labeled.find((item) => ALLOW_WORDS.has(item.norm))?.btn ||
      labeled.find((item) => ALWAYS_WORDS.has(item.norm))?.btn ||
      null
    );
  }

  function findConsentAllowButtonFor(btn) {
    let cur = btn.parentElement;
    for (let depth = 0; depth < 7 && cur && cur !== document.body && cur !== document.documentElement; depth++) {
      const btns = [...cur.querySelectorAll('button, [role="button"]')].filter(isClickableButton);
      if (btns.length >= 2 && btns.length <= 8) {
        const allowBtn = pickConsentAllowButton(btns);
        if (allowBtn) return allowBtn;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function scanAndApproveConsent() {
    if (!settings.autoApprove) return;
    const now = Date.now();
    const rawButtons = document.querySelectorAll('button, [role="button"]');
    const matched = new Set();

    for (const btn of rawButtons) {
      const norm = normalizeLabel(getButtonLabel(btn));
      if (!ONCE_WORDS.has(norm) && !ALLOW_WORDS.has(norm) && !ALWAYS_WORDS.has(norm)) {
        continue;
      }
      if (!isClickableButton(btn)) continue;
      const allowBtn = findConsentAllowButtonFor(btn);
      if (allowBtn) matched.add(allowBtn);
    }

    for (const allowBtn of matched) {
      const lastClicked = clickedButtons.get(allowBtn) || 0;
      if (now - lastClicked < 1800) continue;
      clickedButtons.set(allowBtn, now);
      const label = getButtonLabel(allowBtn) || "允许";
      safeClick(allowBtn);
      showToast(`已自动点击授权：${label}`, "success");
    }
  }

  function scheduleConsentScan(delayMs = 180) {
    if (!settings.autoApprove) return;
    if (consentScanTimer) return;
    consentScanTimer = setTimeout(() => {
      consentScanTimer = null;
      scanAndApproveConsent();
    }, delayMs);
  }

  function scheduleAutoActivate(delayMs = 550) {
    clearTimeout(retryTimer);
    if (!settings.enabled) return;

    retryTimer = setTimeout(async () => {
      if (!settings.enabled) return;
      if (document.hidden) return;
      if (!isNewChatPage()) return;

      const editor = findComposerEditor();
      if (!editor) {
        // Page still hydrating, retry briefly
        if (autoRetryCount < 10) {
          autoRetryCount += 1;
          scheduleAutoActivate(700);
        }
        return;
      }

      const key = `${location.pathname}|${normalizeName(settings.connectorName).toLowerCase()}`;
      if (hasConnectorChip(editor, settings.connectorName)) {
        lastAutoAttemptKey = key;
        autoRetryCount = 0;
        return;
      }
      if (lastAutoAttemptKey === key) return;

      const res = await activateConnector({ manual: false });
      if (res.ok) {
        lastAutoAttemptKey = key;
        autoRetryCount = 0;
      } else if (res.reason === "editor_not_empty") {
        // User already typed something; don't disturb them on this page
        lastAutoAttemptKey = key;
      } else if (autoRetryCount < 3) {
        // Custom MCP connectors may still be loading right after page open; retry a few times
        autoRetryCount += 1;
        scheduleAutoActivate(1500);
      } else {
        lastAutoAttemptKey = key;
      }
    }, delayMs);
  }

  function resetAndSchedule(delayMs = 650) {
    lastAutoAttemptKey = "";
    autoRetryCount = 0;
    scheduleAutoActivate(delayMs);
  }

  function onRouteMaybeChanged() {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      resetAndSchedule(700);
    }
  }

  // Content scripts run in an isolated world so hooking history.pushState misses page SPA transitions;
  // poll location.href lightly plus listen to popstate & visibilitychange.
  setInterval(onRouteMaybeChanged, 600);
  window.addEventListener("popstate", onRouteMaybeChanged);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && isNewChatPage()) {
      scheduleAutoActivate(400);
    }
  });

  // Also detect clicking "New chat" while URL stays /app
  document.addEventListener(
    "click",
    (e) => {
      const target = e.target?.closest?.('a, button, [role="button"]');
      if (!target) return;
      const label = (
        target.getAttribute("aria-label") ||
        target.textContent ||
        ""
      ).toLowerCase();
      if (
        label.includes("new chat") ||
        label.includes("新对话") ||
        label.includes("新聊天") ||
        label.includes("发起新对话")
      ) {
        resetAndSchedule(750);
      }
    },
    true
  );

  // Listen to settings changes and popup commands
  if (chrome?.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "sync") return;
      for (const [k, v] of Object.entries(changes)) {
        settings[k] = v.newValue;
      }
      if (settings.enabled) {
        resetAndSchedule(300);
      }
      if (settings.autoApprove) {
        scheduleConsentScan(150);
      }
    });
  }

  // Watch DOM changes for Gemini tool authorization / consent cards
  const consentObserver = new MutationObserver(() => {
    if (settings.autoApprove) {
      scheduleConsentScan(180);
    }
  });
  if (document.body) {
    consentObserver.observe(document.body, { childList: true, subtree: true });
  }

  if (chrome?.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg?.type === "ACTIVATE_NOW") {
        if (msg.connectorName) {
          settings.connectorName = msg.connectorName;
        }
        // Delay slightly when triggered from popup so popup can close and return focus to page
        const delay = Number(msg.delayMs || 0);
        setTimeout(() => {
          activateConnector({ manual: true }).then(sendResponse);
        }, delay);
        return true;
      }
      return false;
    });
  }

  // Boot
  loadSettings().then(() => {
    scheduleAutoActivate(900);
    scheduleConsentScan(800);
  });
})();
