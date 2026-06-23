const statusDot = document.getElementById("statusDot");
const statusText = document.getElementById("statusText");
const progressBar = document.getElementById("progressBar");
const progressText = document.getElementById("progressText");
const logBox = document.getElementById("logBox");
const checkButton = document.getElementById("checkButton");
const exportButton = document.getElementById("exportButton");
const cancelButton = document.getElementById("cancelButton");
const copyLogButton = document.getElementById("copyLogButton");
const clearLogButton = document.getElementById("clearLogButton");

let activeExportId = null;

checkButton.addEventListener("click", () => runCheck());
exportButton.addEventListener("click", () => startExport());
cancelButton.addEventListener("click", () => cancelExport());
copyLogButton.addEventListener("click", () => copyLogs());
clearLogButton.addEventListener("click", () => clearLogs());

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "youdao-export-progress") {
    applyProgress(message.payload);
  }
});

void restoreLastState();

async function restoreLastState() {
  const state = await chrome.storage.local.get(["youdaoExportState"]);
  if (state.youdaoExportState) {
    appendLog("恢复上次导出状态：" + state.youdaoExportState.status);
    applyProgress(state.youdaoExportState);
  }
}

async function runCheck() {
  setBusy("正在检测当前标签页...");
  try {
    const response = await sendToActiveTab({ type: "youdao-check-login" });
    if (response?.ok) {
      setStatus("ok", "已检测到有道云笔记登录态");
      appendLog("登录状态正常，可以开始导出。");
    } else {
      throw new Error(response?.error || "当前标签页不是已登录的有道云笔记页面");
    }
  } catch (error) {
    setStatus("error", "检测失败");
    appendLog(formatError(error));
  }
}

async function startExport() {
  activeExportId = crypto.randomUUID();
  exportButton.disabled = true;
  cancelButton.disabled = false;
  setBusy("正在启动导出...");
  await chrome.storage.local.remove(["youdaoExportState"]);
  appendLog("开始导出：我的文件夹 -> Markdown + DOCX ZIP");
  try {
    const response = await sendToActiveTab({
      type: "youdao-start-export",
      exportId: activeExportId,
      options: {
        includeMarkdown: true,
        includeDocx: true,
        localizeImages: true,
        scope: "my-folders",
        dateField: "createdAt"
      }
    });
    if (!response?.ok) {
      throw new Error(response?.error || "页面未接受导出请求");
    }
    appendLog("导出任务已被有道页面接收：" + response.exportId);
  } catch (error) {
    exportButton.disabled = false;
    cancelButton.disabled = true;
    setStatus("error", "启动失败");
    appendLog(formatError(error));
  }
}

async function cancelExport() {
  if (!activeExportId) return;
  cancelButton.disabled = true;
  appendLog("正在请求取消导出...");
  try {
    const response = await sendToActiveTab({ type: "youdao-cancel-export", exportId: activeExportId });
    if (!response?.ok) {
      throw new Error(response?.error || "取消请求失败");
    }
    appendLog("取消请求已发送。");
  } catch (error) {
    appendLog(formatError(error));
  }
}

async function sendToActiveTab(message) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    throw new Error("没有可用的当前标签页");
  }
  if (!tab.url?.startsWith("https://note.youdao.com/")) {
    throw new Error("请先打开并登录 https://note.youdao.com/");
  }
  appendLog("当前标签页：" + tab.url.replace(/[?#].*$/, ""));
  appendLog("发送消息到有道页面：" + message.type);
  try {
    const response = await chrome.tabs.sendMessage(tab.id, message);
    appendLog("页面响应：" + summarizeResponse(response));
    return response;
  } catch (error) {
    if (!isMissingReceiverError(error)) {
      throw error;
    }
    appendLog("页面还没有导出脚本，正在自动注入 content script...");
    await injectContentScripts(tab.id);
    appendLog("content script 注入完成，重新发送消息：" + message.type);
    const response = await chrome.tabs.sendMessage(tab.id, message);
    appendLog("页面响应：" + summarizeResponse(response));
    return response;
  }
}

async function injectContentScripts(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: [
      "src/shared/html_to_markdown.js",
      "src/shared/export_utils.js",
      "src/shared/zip_writer.js",
      "src/shared/docx_writer.js",
      "src/content/youdao_api.js",
      "src/content/exporter.js"
    ]
  });
}

function isMissingReceiverError(error) {
  return String(error?.message || error).includes("Receiving end does not exist");
}

function summarizeResponse(response) {
  if (!response) return "无响应";
  const parts = ["ok=" + Boolean(response.ok)];
  if (response.exportId) parts.push("exportId=" + response.exportId);
  if (response.error) parts.push("error=" + response.error);
  return parts.join(", ");
}

function applyProgress(payload) {
  if (!payload) return;
  activeExportId = payload.exportId || activeExportId;
  if (typeof payload.percent === "number") {
    progressBar.value = payload.percent;
  }
  progressText.textContent = payload.detail || "处理中...";
  appendLog(payload.detail);

  if (payload.status === "running") {
    setStatus("busy", "导出中");
    exportButton.disabled = true;
    cancelButton.disabled = false;
    return;
  }

  if (payload.status === "completed") {
    setStatus("ok", "导出完成");
    exportButton.disabled = false;
    cancelButton.disabled = true;
    return;
  }

  if (payload.status === "cancelled") {
    setStatus("error", "已取消");
    exportButton.disabled = false;
    cancelButton.disabled = true;
    return;
  }

  if (payload.status === "failed") {
    setStatus("error", "导出失败");
    exportButton.disabled = false;
    cancelButton.disabled = true;
  }
}

function setBusy(text) {
  setStatus("busy", text);
}

function setStatus(kind, text) {
  statusDot.className = `dot ${kind}`;
  statusText.textContent = text;
}

function appendLog(line) {
  if (!line) return;
  const time = new Date().toLocaleTimeString();
  logBox.textContent += `[${time}] ${line}\n`;
  logBox.scrollTop = logBox.scrollHeight;
}

async function copyLogs() {
  try {
    await navigator.clipboard.writeText(logBox.textContent);
    appendLog("日志已复制到剪贴板。");
  } catch (error) {
    appendLog("复制日志失败：" + formatError(error));
  }
}

function clearLogs() {
  logBox.textContent = "";
}

function formatError(error) {
  return error?.message || String(error);
}
