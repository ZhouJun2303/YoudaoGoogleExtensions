(function attachExporter(global) {
  const {
    blobToBytes,
    buildFrontMatter,
    base64ToBytes,
    bytesToBase64,
    createUniqueNameFactory,
    datePart,
    mimeToExtension,
    sanitizeFileName,
    slugify
  } = global.YoudaoExportUtils;
  const { htmlToMarkdown } = global.YoudaoHtmlToMarkdown;
  const { ZipWriter } = global.YoudaoZipWriter;
  const { createDocx } = global.YoudaoDocxWriter;

  const runningExports = new Map();

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === "youdao-check-login") {
      void checkLogin().then(sendResponse).catch((error) => sendResponse({ ok: false, error: formatError(error) }));
      return true;
    }

    if (message?.type === "youdao-start-export") {
      void startExport(message).then(sendResponse).catch((error) => sendResponse({ ok: false, error: formatError(error) }));
      return true;
    }

    if (message?.type === "youdao-cancel-export") {
      const controller = runningExports.get(message.exportId);
      controller?.abort();
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  async function checkLogin() {
    const api = new global.YoudaoApiClient();
    const ok = await api.checkLogin();
    return { ok };
  }

  async function startExport(message) {
    const exportId = message.exportId || crypto.randomUUID();
    if (runningExports.has(exportId)) {
      return { ok: false, error: "这个导出任务已经在运行" };
    }

    const controller = new AbortController();
    runningExports.set(exportId, controller);
    progress(exportId, "running", 1, "导出脚本已启动，任务 ID：" + exportId);

    void runExport(exportId, message.options, controller)
      .catch((error) => {
        const status = error?.name === "AbortError" ? "cancelled" : "failed";
        progress(exportId, status, 0, formatError(error));
      })
      .finally(() => runningExports.delete(exportId));

    return { ok: true, exportId };
  }

  async function runExport(exportId, options, controller) {
    const verbose = createVerboseLogger(exportId);
    const api = new global.YoudaoApiClient();
    const manifest = {
      exportedAt: new Date().toISOString(),
      total: 0,
      success: 0,
      failed: []
    };
    const zip = new ZipWriter();
    const uniquePostName = createUniqueNameFactory();
    const uniqueDocName = createUniqueNameFactory();

    verbose(2, "导出配置：" + JSON.stringify(options || {}));
    logRecentYoudaoRequests(verbose);
    progress(exportId, "running", 3, "正在读取有道云笔记文件夹...");
    const articles = await api.listAllArticles((event) => {
      progress(exportId, "running", 8, event.detail);
    }, controller.signal, verbose);
    manifest.total = articles.length;
    verbose(10, "文章列表读取完成，共 " + articles.length + " 篇。");

    if (!articles.length) {
      throw new Error("没有找到可导出的文章");
    }

    for (let i = 0; i < articles.length; i += 1) {
      throwIfAborted(controller.signal);
      const article = articles[i];
      const percent = 10 + Math.floor((i / articles.length) * 80);
      progress(exportId, "running", percent, "导出 " + (i + 1) + "/" + articles.length + "：" + article.title);

      try {
        const baseName = buildBaseName(article);
        const assetFolder = "assets/" + slugify(baseName);
        const localized = await localizeArticleImages(article, assetFolder, controller.signal, verbose);
        const mdName = uniquePostName(baseName, ".md");
        const docName = uniqueDocName(baseName, ".docx");
        verbose(percent, "生成文件：" + mdName + " + " + docName + "，图片 " + localized.images.length + " 张。");
        const bodyMarkdown = htmlToMarkdown(localized.html);
        const markdown = buildFrontMatter(article) + bodyMarkdown;
        const docxBytes = await createDocx({ ...article, html: localized.html }, localized.images);

        zip.addText("posts/" + mdName, markdown);
        zip.addBytes("docs/" + docName, docxBytes);
        for (const image of localized.images) {
          zip.addBytes(image.localPath, image.bytes);
        }

        if (localized.failures.length) {
          manifest.failed.push(...localized.failures.map((failure) => ({
            id: article.id,
            title: article.title,
            reason: "图片下载失败：" + failure.url + " - " + failure.reason
          })));
        }

        if (article.usedFallback || isBodyOnlyTitle(article, bodyMarkdown)) {
          manifest.failed.push({
            id: article.id,
            title: article.title,
            reason: "正文接口未返回内容，只导出了标题。请查看 debug 日志里的文章内容接口响应。"
          });
          verbose(percent, "正文为空或只有标题：" + article.title);
        }

        manifest.success += 1;
      } catch (error) {
        verbose(percent, "文章导出失败：" + article.title + " - " + formatError(error));
        manifest.failed.push({
          id: article.id,
          title: article.title,
          reason: formatError(error)
        });
      }
    }

    progress(exportId, "running", 94, "正在生成 ZIP...");
    zip.addJson("export-manifest.json", manifest);
    const zipBytes = zip.toUint8Array();
    const filename = "youdao-grideapro-export-" + new Date().toISOString().slice(0, 10) + ".zip";
    verbose(96, "ZIP 已生成，大小约 " + formatBytes(zipBytes.length) + "，文件名：" + filename);

    progress(exportId, "running", 98, "正在唤起浏览器下载...");
    await downloadZip(zipBytes, filename, verbose);

    progress(exportId, "completed", 100, "导出完成：成功 " + manifest.success + "/" + manifest.total + "，失败记录 " + manifest.failed.length + " 条");
  }

  async function localizeArticleImages(article, assetFolder, signal, verbose) {
    const doc = new DOMParser().parseFromString(article.html || "", "text/html");
    const images = [];
    const failures = [];
    const urlToAsset = new Map();
    const imgNodes = collectImageNodes(doc);
    verbose(null, "处理图片：" + article.title + "，发现 " + imgNodes.length + " 个 img 标签，资源线索 " + (article.resources?.length || 0) + " 条。");

    for (const img of imgNodes) {
      throwIfAborted(signal);
      const imageSource = getImageSource(img);
      if (!imageSource) continue;
      const imageKey = getImageDedupKey(imageSource, img, article);

      if (urlToAsset.has(imageKey)) {
        img.setAttribute("data-export-src", urlToAsset.get(imageKey).localPath);
        verbose(null, "复用已下载图片：" + safeUrl(imageSource));
        continue;
      }

      try {
        const candidates = buildImageCandidates(imageSource, img, article);
        verbose(null, "下载图片 " + (images.length + 1) + "/" + imgNodes.length + "：" + safeUrl(imageSource) + "，候选 " + summarizeImageCandidates(candidates));
        const downloaded = await downloadImageFromCandidates(candidates, signal);
        verbose(null, "图片下载命中：" + downloaded.label + " -> " + safeUrl(downloaded.url));
        const bytes = downloaded.bytes;
        const ext = mimeToExtension(downloaded.mimeType, downloaded.url);
        const index = images.length + 1;
        const localPath = assetFolder + "/image-" + String(index).padStart(3, "0") + "." + ext;
        const asset = {
          originalUrl: imageSource,
          downloadedUrl: downloaded.url,
          localPath,
          docxName: "image-" + String(index).padStart(3, "0") + "." + ext,
          bytes,
          mimeType: downloaded.mimeType || "application/octet-stream",
          relationshipId: index + 1
        };
        images.push(asset);
        urlToAsset.set(imageKey, asset);
        for (const candidate of candidates) {
          urlToAsset.set(candidate.key, asset);
        }
        img.setAttribute("data-export-src", localPath);
        verbose(null, "图片已保存：" + localPath + " (" + formatBytes(bytes.length) + ")");
      } catch (error) {
        failures.push({ url: imageSource, reason: formatError(error) });
        img.setAttribute("data-export-src", toAbsoluteImageUrl(imageSource));
        verbose(null, "图片下载失败：" + safeUrl(imageSource) + " - " + formatError(error));
      }
    }

    return {
      html: doc.body.innerHTML,
      images,
      failures
    };
  }

  function collectImageNodes(doc) {
    const attrs = imageSourceAttributes();
    return Array.from(doc.querySelectorAll("img")).filter((img) =>
      attrs.some((attr) => img.getAttribute(attr)) || img.getAttribute("srcset")
    );
  }

  function imageSourceAttributes() {
    return [
      "src",
      "data-src",
      "data-original",
      "data-original-src",
      "data-url",
      "data-actualsrc",
      "data-lazy-src",
      "origin-src",
      "original-src",
      "data-export-src",
      "data-resource-id",
      "resource-id",
      "data-fid",
      "fid",
      "data-ynote-resource",
      "ynote-resource"
    ];
  }

  function getImageSource(img) {
    const candidates = [];
    for (const attr of imageSourceAttributes()) {
      const value = img.getAttribute(attr);
      if (value && value.trim()) {
        candidates.push({ attr, value: value.trim() });
      }
    }
    const srcset = img.getAttribute("srcset");
    if (srcset) {
      const first = srcset.split(",").map((part) => part.trim().split(/\s+/)[0]).find(Boolean);
      if (first) candidates.push({ attr: "srcset", value: first });
    }
    candidates.sort((a, b) => scoreImageSource(b) - scoreImageSource(a));
    return candidates[0]?.value || "";
  }

  function scoreImageSource(candidate) {
    const value = candidate.value;
    if (!value) return 0;
    if (value.startsWith("data:image/")) return 100;
    if (isLikelyResourceId(value)) return 95;
    if (/WEBRESOURCE[a-z0-9]{16,96}|\b[A-F0-9]{32}\b/i.test(value)) return 90;
    if (/\/yws\/(?:api\/image|mapi\/file|public\/resource)\//i.test(value) || /\/yws\/mapi\/file\?method=thm/i.test(value)) return 85;
    if (isPlaceholderImageSource(value)) return 5;
    if (candidate.attr !== "src") return 70;
    return 50;
  }

  function isPlaceholderImageSource(value) {
    return /(?:^|\/)(?:loading|placeholder|blank|transparent|spacer)(?:[._-][^/]*)?\.(?:gif|png|webp)(?:[?#]|$)/i.test(String(value || ""));
  }

  function getImageDedupKey(source, img, article) {
    const resourceId = getImageResourceIds(source, img, article)[0];
    if (resourceId) return "id:" + resourceId.toLowerCase();
    const absolute = toAbsoluteImageUrl(source);
    return "url:" + absolute.toLowerCase();
  }

  function buildImageCandidates(source, img, article) {
    if (String(source || "").startsWith("data:")) {
      return [{ url: source, label: "data-url", key: "data:" + source.slice(0, 80) }];
    }

    const candidates = [];
    const resourceIds = getImageResourceIds(source, img, article);
    const resourceHints = getMatchingResourceHints(source, resourceIds, article);
    const directUrl = toAbsoluteImageUrl(source);
    const directIsKnownBad = isKnownBadWebResourceUrl(directUrl);

    for (const hint of resourceHints) {
      if (hint.url) addImageCandidate(candidates, hint.url, "resource-meta-url");
    }

    if (directUrl && !directIsKnownBad) {
      addImageCandidate(candidates, directUrl, "original-url");
    }

    for (const id of resourceIds) {
      addResourceImageCandidates(candidates, id, article, source, resourceHints);
    }

    if (directUrl && directIsKnownBad) {
      addImageCandidate(candidates, directUrl, "original-web-url-last");
    }

    return uniqueImageCandidates(candidates);
  }

  function addResourceImageCandidates(candidates, id, article, source, resourceHints) {
    const encodedId = encodeURIComponent(id);
    const versions = uniqueValues([
      extractResourceVersion(source),
      ...resourceHints.map((hint) => extractResourceVersion(hint.url || hint.name))
    ]);
    const userIds = uniqueValues([article.userId, ...resourceHints.map((hint) => hint.userId)]);

    for (const userId of userIds.length ? userIds : [""]) {
      const query = userId ? "?userId=" + encodeURIComponent(userId) : "";
      addImageCandidate(candidates, "/yws/api/image/normal/" + encodedId + query, "api-image-normal");
    }

    addImageCandidate(candidates, "/yws/api/image/normal/" + encodedId, "api-image-normal-no-user");

    for (const version of versions.length ? versions : [""]) {
      const versionQuery = version ? "&v=" + encodeURIComponent(version) : "";
      addImageCandidate(candidates, "/yws/mapi/file?method=thm&fid=" + encodedId + versionQuery, "mapi-thumbnail");
      addImageCandidate(candidates, "/yws/mapi/file?method=thm&fid=" + encodedId + versionQuery + "&w=2048&h=2048", "mapi-thumbnail-large");
    }

    addImageCandidate(candidates, "/yws/api/personal/file/" + encodedId + "?method=download&keyfrom=web", "file-download");
  }

  function addImageCandidate(candidates, url, label) {
    if (!url) return;
    const absolute = toAbsoluteImageUrl(url);
    candidates.push({
      url: absolute,
      label,
      key: (label + ":" + absolute).toLowerCase()
    });
  }

  function uniqueImageCandidates(candidates) {
    const byUrl = new Map();
    for (const candidate of candidates) {
      if (!candidate.url) continue;
      const key = candidate.url.toLowerCase();
      if (!byUrl.has(key)) {
        byUrl.set(key, candidate);
      }
    }
    return Array.from(byUrl.values());
  }

  async function downloadImageFromCandidates(candidates, signal) {
    if (!candidates.length) throw new Error("没有可用图片地址候选");
    const failures = [];
    for (const candidate of candidates) {
      throwIfAborted(signal);
      try {
        return await fetchImageCandidate(candidate, signal);
      } catch (error) {
        failures.push(candidate.label + " " + safeUrl(candidate.url) + " -> " + formatError(error));
      }
    }
    throw new Error("所有候选失败：" + failures.slice(0, 5).join("；") + (failures.length > 5 ? "；..." : ""));
  }

  async function fetchImageCandidate(candidate, signal) {
    if (candidate.url.startsWith("data:")) {
      const dataImage = dataUrlToBytes(candidate.url);
      return { ...candidate, ...dataImage };
    }

    try {
      const response = await fetch(candidate.url, {
        credentials: "include",
        cache: "force-cache",
        signal,
        headers: {
          Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8"
        }
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      const blob = await response.blob();
      const bytes = await blobToBytes(blob);
      if (!bytes.length) throw new Error("空图片响应");
      return {
        ...candidate,
        bytes,
        mimeType: normalizeImageMime(blob.type, candidate.url, bytes)
      };
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      const viaBackground = await fetchImageViaBackground(candidate, signal);
      if (viaBackground) return viaBackground;
      throw error;
    }
  }

  async function fetchImageViaBackground(candidate, signal) {
    if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) return null;
    throwIfAborted(signal);
    const response = await chrome.runtime.sendMessage({
      type: "youdao-fetch-image",
      url: candidate.url
    }).catch(() => null);
    throwIfAborted(signal);
    if (!response?.ok) {
      if (response?.error) throw new Error("background: " + response.error);
      return null;
    }
    const bytes = base64ToBytes(response.base64 || "");
    if (!bytes.length) throw new Error("background: 空图片响应");
    return {
      ...candidate,
      bytes,
      mimeType: normalizeImageMime(response.mimeType, candidate.url, bytes),
      label: candidate.label + "+background"
    };
  }

  function dataUrlToBytes(dataUrl) {
    const match = String(dataUrl || "").match(/^data:([^;,]+)?(;base64)?,([\s\S]*)$/);
    if (!match) throw new Error("无效 data URL");
    const mimeType = normalizeImageMime(match[1], "");
    const body = match[3] || "";
    if (match[2]) {
      return {
        bytes: base64ToBytes(body),
        mimeType
      };
    }
    const text = decodeURIComponent(body);
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i += 1) {
      bytes[i] = text.charCodeAt(i);
    }
    return { bytes, mimeType };
  }

  function normalizeImageMime(mimeType, url, bytes) {
    const normalized = String(mimeType || "").split(";")[0].trim().toLowerCase();
    if (normalized.startsWith("image/")) return normalized;
    const fromBytes = detectImageMimeFromBytes(bytes);
    if (fromBytes) return fromBytes;
    const ext = mimeToExtension("", url);
    return {
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      png: "image/png",
      gif: "image/gif",
      webp: "image/webp",
      svg: "image/svg+xml",
      bmp: "image/bmp"
    }[ext] || "application/octet-stream";
  }

  function detectImageMimeFromBytes(bytes) {
    if (!bytes?.length) return "";
    if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes.length >= 6) {
      const head = String.fromCharCode(...bytes.subarray(0, 6));
      if (head === "GIF87a" || head === "GIF89a") return "image/gif";
    }
    if (bytes.length >= 12) {
      const riff = String.fromCharCode(...bytes.subarray(0, 4));
      const webp = String.fromCharCode(...bytes.subarray(8, 12));
      if (riff === "RIFF" && webp === "WEBP") return "image/webp";
    }
    if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
    const textHead = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 256))).trimStart();
    if (/^(?:<\?xml[\s\S]{0,120})?<svg[\s>]/i.test(textHead)) return "image/svg+xml";
    return "";
  }

  function getImageResourceIds(source, img, article) {
    const values = [
      source,
      img.getAttribute("data-resource-id"),
      img.getAttribute("resource-id"),
      img.getAttribute("data-fid"),
      img.getAttribute("fid"),
      img.getAttribute("data-ynote-resource"),
      img.getAttribute("ynote-resource"),
      img.getAttribute("alt"),
      img.outerHTML
    ];
    const ids = values.flatMap((value) => extractResourceIds(value));
    const hintMatches = getMatchingResourceHints(source, ids, article);
    for (const hint of hintMatches) {
      if (hint.id) ids.push(hint.id);
    }
    return uniqueValues(ids);
  }

  function getMatchingResourceHints(source, resourceIds, article) {
    const resources = Array.isArray(article.resources) ? article.resources : [];
    if (!resources.length) return [];
    const sourceText = String(source || "");
    const sourceUrl = toAbsoluteImageUrl(sourceText);
    const idSet = new Set(resourceIds.map((id) => id.toLowerCase()));
    return resources.filter((resource) => {
      const id = String(resource.id || "").toLowerCase();
      const url = String(resource.url || "");
      const name = String(resource.name || "");
      if (id && idSet.has(id)) return true;
      if (id && sourceText.toLowerCase().includes(id)) return true;
      if (url && sourceUrl && toAbsoluteImageUrl(url).toLowerCase() === sourceUrl.toLowerCase()) return true;
      return Boolean(name && sourceText && sourceText.includes(name));
    });
  }

  function extractResourceIds(value) {
    const text = String(value || "");
    if (!text) return [];
    const ids = [];
    for (const match of text.match(/WEBRESOURCE[a-z0-9]{16,96}/gi) || []) ids.push(match);
    for (const match of text.match(/\b[A-F0-9]{32}\b/gi) || []) ids.push(match);
    try {
      const parsed = new URL(text, location.href);
      for (const key of ["fid", "fileId", "resourceId", "resId", "id"]) {
        const param = parsed.searchParams.get(key);
        if (isLikelyResourceId(param)) ids.push(param);
      }
      const segments = parsed.pathname.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
      const xmlnoteIndex = segments.findIndex((part) => part.toLowerCase() === "xmlnote");
      if (xmlnoteIndex >= 0 && isLikelyResourceId(segments[xmlnoteIndex + 1])) ids.push(segments[xmlnoteIndex + 1]);
      for (const segment of segments) {
        if (isLikelyResourceId(segment)) ids.push(segment);
      }
    } catch (error) {
      // Keep regex matches from above.
    }
    return uniqueValues(ids.filter(isLikelyResourceId));
  }

  function extractResourceVersion(value) {
    const text = String(value || "");
    if (!text) return "";
    try {
      const parsed = new URL(text, location.href);
      const explicit = parsed.searchParams.get("v") || parsed.searchParams.get("version");
      if (explicit) return explicit;
      const segments = parsed.pathname.split("/").filter(Boolean);
      const last = segments[segments.length - 1] || "";
      return /^\d{1,10}$/.test(last) ? last : "";
    } catch (error) {
      const match = text.match(/\/(\d{1,10})(?:[?#]|$)/);
      return match ? match[1] : "";
    }
  }

  function isLikelyResourceId(value) {
    const text = String(value || "").trim();
    return /^WEBRESOURCE[a-z0-9]{16,96}$/i.test(text) || /^[A-F0-9]{32}$/i.test(text);
  }

  function isKnownBadWebResourceUrl(url) {
    try {
      const parsed = new URL(url, location.href);
      return parsed.origin === location.origin && /^\/web\/(?:WEBRESOURCE[a-z0-9]{16,96}|[A-F0-9]{32})$/i.test(parsed.pathname);
    } catch (error) {
      return false;
    }
  }

  function toAbsoluteImageUrl(url) {
    try {
      return new URL(String(url || ""), location.href).href;
    } catch (error) {
      return String(url || "");
    }
  }

  function summarizeImageCandidates(candidates) {
    if (!candidates.length) return "0 个";
    const labels = candidates.slice(0, 6).map((candidate) => candidate.label + ":" + safeUrl(candidate.url));
    return candidates.length + " 个 [" + labels.join(" | ") + (candidates.length > 6 ? " | ..." : "") + "]";
  }

  function uniqueValues(values) {
    return Array.from(new Set(values.filter(Boolean)));
  }

  async function downloadZip(zipBytes, filename, verbose) {
    try {
      const blob = new Blob([zipBytes], { type: "application/zip" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      link.style.display = "none";
      document.documentElement.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      verbose(99, "已通过 Blob URL 触发下载。");
    } catch (error) {
      verbose(99, "Blob 下载失败，改用 background 下载：" + formatError(error));
      const response = await chrome.runtime.sendMessage({
        type: "youdao-download-zip",
        filename,
        base64: bytesToBase64(zipBytes)
      });
      if (!response?.ok) {
        throw new Error(response?.error || formatError(error) || "浏览器下载失败");
      }
    }
  }

  function buildBaseName(article) {
    const created = datePart(article.createdAt);
    const title = sanitizeFileName(article.title, "untitled");
    return created + "-" + title;
  }

  function isBodyOnlyTitle(article, markdown) {
    const normalizedBody = String(markdown || "").replace(/\s+/g, "");
    const normalizedTitle = String(article.title || "").replace(/\s+/g, "");
    return !normalizedBody || normalizedBody === normalizedTitle;
  }

  async function progress(exportId, status, percent, detail) {
    const payload = { exportId, status, percent, detail };
    chrome.runtime.sendMessage({ type: "youdao-export-progress", payload }).catch(() => {});
    try {
      await chrome.storage.local.set({ youdaoExportState: payload });
    } catch (error) {
      console.warn("Failed to persist export progress", error);
    }
  }

  function createVerboseLogger(exportId) {
    return function verbose(percent, detail) {
      progress(exportId, "running", percent ?? undefined, "[debug] " + detail);
    };
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / 1024 / 1024).toFixed(1) + " MB";
  }

  function safeUrl(url) {
    try {
      const parsed = new URL(url);
      return parsed.origin + parsed.pathname;
    } catch (error) {
      return String(url).replace(/[?#].*$/, "");
    }
  }

  function logRecentYoudaoRequests(verbose) {
    try {
      const entries = performance.getEntriesByType("resource")
        .map((entry) => entry.name)
        .filter((name) => /\/yws\//.test(name) || /\/web\//.test(name))
        .slice(-20)
        .map((name) => safeDebugUrl(name));
      if (!entries.length) {
        verbose(null, "最近没有捕获到网页资源请求。你可以先在有道页面里点进一个文件夹，再点开始导出。");
        return;
      }
      verbose(null, "最近网页请求样本：" + entries.join(" | "));
    } catch (error) {
      verbose(null, "读取 performance 请求样本失败：" + formatError(error));
    }
  }

  function safeDebugUrl(url) {
    try {
      const parsed = new URL(url, location.href);
      for (const key of ["cstk", "token", "accessToken", "csrf", "csrfToken"]) {
        if (parsed.searchParams.has(key)) {
          parsed.searchParams.set(key, "***");
        }
      }
      return parsed.pathname + parsed.search;
    } catch (error) {
      return String(url).replace(/([?&](?:cstk|token|accessToken|csrf|csrfToken)=)[^&]+/gi, "$1***");
    }
  }

  function throwIfAborted(signal) {
    if (signal?.aborted) {
      throw new DOMException("Export cancelled", "AbortError");
    }
  }

  function formatError(error) {
    return error?.message || String(error);
  }

  global.YoudaoExporterInternals = {
    buildImageCandidates,
    detectImageMimeFromBytes,
    extractResourceIds,
    isKnownBadWebResourceUrl,
    normalizeImageMime
  };
})(globalThis);
