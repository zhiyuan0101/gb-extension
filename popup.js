const DEFAULT_SETTINGS = {
  enabled: true,
  autoTaskMode: true,
  autoApprove: true,
  connectorName: "GemBridge",
  showToast: true,
};

const connectorInput = document.getElementById("connectorName");
const enabledInput = document.getElementById("enabled");
const autoTaskModeInput = document.getElementById("autoTaskMode");
const autoApproveInput = document.getElementById("autoApprove");
const showToastInput = document.getElementById("showToast");
const saveBtn = document.getElementById("saveBtn");
const activateBtn = document.getElementById("activateBtn");
const statusEl = document.getElementById("status");

function setStatus(text, isWarn = false) {
  statusEl.textContent = text;
  statusEl.className = isWarn ? "warn" : "";
}

chrome.storage.sync.get(DEFAULT_SETTINGS, (items) => {
  connectorInput.value = items.connectorName || DEFAULT_SETTINGS.connectorName;
  enabledInput.checked = Boolean(items.enabled);
  autoTaskModeInput.checked = Boolean(items.autoTaskMode);
  autoApproveInput.checked = Boolean(items.autoApprove);
  showToastInput.checked = Boolean(items.showToast);
});

saveBtn.addEventListener("click", () => {
  const connectorName = connectorInput.value.trim().replace(/^@+/, "");
  if (!connectorName) {
    setStatus("请输入连接器名称", true);
    return;
  }
  chrome.storage.sync.set(
    {
      connectorName,
      enabled: enabledInput.checked,
      autoTaskMode: autoTaskModeInput.checked,
      autoApprove: autoApproveInput.checked,
      showToast: showToastInput.checked,
    },
    () => setStatus(`已保存：@${connectorName}`)
  );
});

activateBtn.addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url?.startsWith("https://gemini.google.com/")) {
    setStatus("请先切到 gemini.google.com 标签页", true);
    return;
  }
  const connectorName = connectorInput.value.trim().replace(/^@+/, "") || DEFAULT_SETTINGS.connectorName;
  chrome.storage.sync.set({
    connectorName,
    enabled: enabledInput.checked,
    autoTaskMode: autoTaskModeInput.checked,
    autoApprove: autoApproveInput.checked,
    showToast: showToastInput.checked,
  });
  chrome.tabs.sendMessage(
    tab.id,
    { type: "ACTIVATE_NOW", connectorName, delayMs: 200 },
    () => {
      if (chrome.runtime.lastError) {
        setStatus("请刷新 Gemini 页面后重试", true);
      }
    }
  );
  // Close popup immediately so Chrome returns keyboard focus to the Gemini editor
  window.close();
});
