chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "youdao-download-zip") {
    void handleDownload(message)
      .then((downloadId) => sendResponse({ ok: true, downloadId }))
      .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));

    return true;
  }

  if (message?.type === "youdao-fetch-image") {
    void fetchImage(message)
      .then((image) => sendResponse({ ok: true, ...image }))
      .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));

    return true;
  }

  return false;
});

async function handleDownload(message) {
  const { base64, filename } = message;
  if (!base64 || !filename) {
    throw new Error("下载请求缺少 ZIP 数据或文件名");
  }

  const dataUrl = `data:application/zip;base64,${base64}`;
  return chrome.downloads.download({
    url: dataUrl,
    filename,
    saveAs: true,
    conflictAction: "uniquify"
  });
}

async function fetchImage(message) {
  const { url } = message;
  if (!url || !/^https:\/\/note\.youdao\.com\//i.test(url)) {
    throw new Error("图片地址不在有道域名内");
  }

  const response = await fetch(url, {
    credentials: "include",
    cache: "force-cache",
    headers: {
      Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8"
    }
  });
  if (!response.ok) {
    throw new Error("HTTP " + response.status);
  }
  const blob = await response.blob();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (!bytes.length) {
    throw new Error("空图片响应");
  }
  return {
    mimeType: blob.type || "application/octet-stream",
    base64: bytesToBase64(bytes)
  };
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
