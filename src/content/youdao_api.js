(function attachYoudaoApi(global) {
  class YoudaoApiClient {
    constructor(fetchImpl = fetch.bind(global)) {
      this.fetchImpl = fetchImpl;
    }

    async checkLogin() {
      const cstk = getCstk();
      const probes = [
        withCstk("/yws/api/personal/file?method=listEntireByParentPath&keyfrom=web&path=%2F", cstk),
        "/web/"
      ];
      for (const url of probes) {
        try {
          const response = await this.fetchImpl(url, { credentials: "include" });
          if (response.status === 401 || response.status === 403) return false;
          if (response.ok) return true;
        } catch (error) {
          continue;
        }
      }
      return false;
    }

    async listAllArticles(progress = () => {}, signal, debug = () => {}) {
      const rootCandidates = ["/", "我的文件夹"];
      let tree = null;
      let lastError = null;

      for (const root of rootCandidates) {
        try {
          debug(4, "尝试读取根目录候选：" + root);
          tree = await this.listFolder(root, signal, debug);
          if (Array.isArray(tree)) break;
        } catch (error) {
          debug(4, "根目录候选失败：" + root + " - " + formatError(error));
          lastError = error;
        }
      }

      if (!Array.isArray(tree)) {
        throw lastError || new Error("无法读取有道云笔记文件夹列表，请确认已登录网页版");
      }

      const articles = [];
      debug(6, "根目录读取成功，顶层项目 " + tree.length + " 个。");
      debug(6, "顶层项目样本：" + summarizeItems(tree));
      await this.walkItems(tree, [], articles, progress, signal, new Set(), debug);
      return articles;
    }

    async walkItems(items, folderPath, articles, progress, signal, visitedFolders, debug) {
      for (const item of items) {
        throwIfAborted(signal);
        if (isFolder(item)) {
          const title = getTitle(item);
          progress({ detail: "读取文件夹：" + [...folderPath, title].join("/") });
          const path = getPath(item) || "/" + [...folderPath, title].join("/");
          const folderId = getId(item);
          if (path === "/" && folderPath.length > 0) {
            throw new Error("文件夹缺少可读取路径：" + [...folderPath, title].join("/"));
          }
          const visitKey = folderId || path;
          if (visitedFolders.has(visitKey)) {
            debug(null, "跳过重复文件夹：" + title + " (" + visitKey + ")");
            continue;
          }
          visitedFolders.add(visitKey);
          let children = [];
          try {
            children = await this.listFolder({ path, id: folderId, item }, signal, debug);
          } catch (error) {
            debug(null, "读取文件夹失败，跳过：" + [...folderPath, title].join("/") + " - " + formatError(error));
            progress({ detail: "读取文件夹失败，跳过：" + [...folderPath, title].join("/") });
            continue;
          }
          debug(null, "文件夹项目数：" + [...folderPath, title].join("/") + " -> " + children.length);
          debug(null, "文件夹项目样本：" + summarizeItems(children));
          await this.walkItems(children, [...folderPath, title], articles, progress, signal, visitedFolders, debug);
          continue;
        }

        if (!isArticle(item)) {
          debug(null, "跳过非文章项目：" + summarizeItem(item));
          continue;
        }
        const title = getTitle(item);
        progress({ detail: "读取文章：" + title });
        const article = await this.getArticle(item, folderPath, signal, debug);
        articles.push(article);
        debug(null, "文章已读取：" + title + "，HTML 长度 " + article.html.length);
      }
    }

    async listFolder(folder, signal, debug = () => {}) {
      const folderInfo = normalizeFolderQuery(folder);
      const cstk = getCstk();
      const endpoints = buildFolderListEndpoints(folderInfo, cstk);
      debug(null, "文件夹查询参数：path=" + (folderInfo.path || "") + ", id=" + (folderInfo.id || "") + ", endpoints=" + endpoints.length);

      for (const endpoint of endpoints) {
        const json = await this.tryJson(endpoint, signal, debug);
        const items = extractArray(json);
        if (items) {
          debug(null, "接口解析成功：" + safeEndpoint(endpoint) + "，项目 " + items.length + " 个。");
          debug(null, "接口项目样本：" + summarizeItems(items));
          return items;
        }
      }

      throw new Error("无法读取文件夹：" + (folderInfo.path || folderInfo.id || "root"));
    }

    async getArticle(item, folderPath, signal, debug = () => {}) {
      const id = getId(item);
      const path = getPath(item);
      const title = getTitle(item);
      const cstk = getCstk();
      const metadataEndpoints = buildArticleMetadataEndpoints({ id, path }, cstk);
      const quietDebug = createScopedDebug(debug);

      let html = "";
      let sourceUrl = "";
      let articleMeta = null;
      let downloadResources = [];
      for (const endpoint of metadataEndpoints) {
        const response = await this.tryResponse(endpoint, signal, quietDebug);
        if (!response) continue;
        sourceUrl = new URL(endpoint, location.origin).href;
        const contentType = response.headers.get("content-type") || "";
        if (contentType.includes("application/json")) {
          const json = await response.json();
          articleMeta = json;
          html = extractHtml(json);
          if (!html) {
            quietDebug(null, "文章 JSON 未抽出正文：" + title + "，结构：" + summarizeObjectShape(json));
          }
        } else {
          html = await response.text();
        }
        if (html) {
          debug(null, "文章内容接口成功：" + title + " <- " + safeEndpoint(endpoint) + "，长度 " + html.length);
          break;
        } else {
          quietDebug(null, "文章元数据接口无正文：" + title + " <- " + safeEndpoint(endpoint));
        }
      }

      if (!html) {
        const downloadResult = await this.downloadArticleContent({ id, path, title, item, articleMeta }, signal, debug);
        if (downloadResult.html) {
          html = downloadResult.html;
          sourceUrl = downloadResult.sourceUrl || sourceUrl;
          downloadResources = downloadResult.resources || [];
        }
      }

      if (!html) {
        html = extractHtml(item);
        if (html) {
          debug(null, "文章内容来自列表项：" + title + "，长度 " + html.length);
        }
      }

      const usedFallback = !html;
      if (usedFallback) {
        html = "<p>" + escapeHtml(title) + "</p>";
        debug(null, "文章内容接口无结果，使用标题 fallback：" + title);
      }

      const resources = extractResources(item, articleMeta, downloadResources, html);
      if (resources.length) {
        debug(null, "文章资源线索：" + title + "，" + resources.length + " 条。");
      }

      return {
        id: id || path || title,
        title,
        folderPath,
        createdAt: getCreatedAt(item),
        updatedAt: getUpdatedAt(item),
        html,
        sourceUrl,
        userId: getUserId(item, articleMeta),
        resources,
        usedFallback
      };
    }

    async downloadArticleContent(articleInfo, signal, debug = () => {}) {
      const cstk = getCstk();
      const endpoint = withCstk("/yws/api/personal/sync?method=download&keyfrom=web", cstk);
      const payloads = buildSyncDownloadPayloads(articleInfo);
      debug(null, "正文 sync 下载候选：" + articleInfo.title + "，payloads=" + payloads.length);
      const quietDebug = createScopedDebug(debug);

      for (let i = 0; i < payloads.length; i += 1) {
        const payload = payloads[i];
        const response = await this.tryResponse(endpoint, signal, quietDebug, {
          method: "POST",
          headers: payload.headers,
          body: payload.body,
          label: "sync download " + (i + 1) + "/" + payloads.length + " " + payload.label
        });
        if (!response) continue;
        const sourceUrl = new URL(endpoint, location.origin).href;
        const contentType = response.headers.get("content-type") || "";
        let html = "";
        let resources = [];
        if (contentType.includes("application/json")) {
          const json = await response.json();
          html = extractHtml(json);
          resources = extractResources(json);
          if (!html) {
            quietDebug(null, "sync download JSON 未抽出正文：" + articleInfo.title + "，结构：" + summarizeObjectShape(json));
          }
        } else {
          html = await response.text();
        }
        if (html) {
          debug(null, "sync download 成功：" + articleInfo.title + "，长度 " + html.length + "，payload=" + payload.label);
          return { html, sourceUrl, resources };
        }
      }
      debug(null, "正文 sync 下载失败：" + articleInfo.title + "，已尝试 " + payloads.length + " 种 payload。");

      return { html: "", sourceUrl: "", resources: [] };
    }

    async tryJson(endpoint, signal, debug = () => {}) {
      const response = await this.tryResponse(endpoint, signal, debug);
      if (!response) return null;
      const text = await response.text();
      if (!text) {
        debug(null, "接口返回空文本：" + safeEndpoint(endpoint));
        return null;
      }
      try {
        return JSON.parse(text);
      } catch (error) {
        debug(null, "JSON 解析失败：" + safeEndpoint(endpoint) + " - " + formatError(error) + "，前 80 字：" + text.slice(0, 80).replace(/\s+/g, " "));
        return null;
      }
    }

    async tryResponse(endpoint, signal, debug = () => {}, init = {}) {
      throwIfAborted(signal);
      try {
        const method = init.method || "GET";
        const label = init.label ? " (" + init.label + ")" : "";
        debug(null, "请求接口：" + method + " " + safeEndpoint(endpoint) + label);
        const response = await this.fetchImpl(endpoint, {
          method,
          credentials: "include",
          signal,
          headers: {
            Accept: "application/json,text/html,application/xhtml+xml,*/*",
            "X-Requested-With": "XMLHttpRequest",
            ...(init.headers || {})
          },
          body: init.body
        });
        debug(null, "接口响应：" + response.status + " " + method + " " + safeEndpoint(endpoint) + label);
        if (!response.ok) {
          const body = await previewResponseBody(response);
          if (body) {
            debug(null, "接口错误正文：" + safeEndpoint(endpoint) + label + " -> " + body);
          }
          return null;
        }
        return response;
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        debug(null, "接口请求失败：" + safeEndpoint(endpoint) + " - " + formatError(error));
        return null;
      }
    }
  }

  function extractArray(json) {
    if (!json) return null;
    if (Array.isArray(json)) return json;
    const candidates = [
      json.entries,
      json.files,
      json.fileEntries,
      json.data,
      json.result,
      json.list,
      json.value
    ];
    for (const candidate of candidates) {
      if (Array.isArray(candidate)) return candidate;
      if (candidate && typeof candidate === "object") {
        const nested = extractArray(candidate);
        if (nested) return nested;
      }
    }
    return null;
  }

  function extractHtml(value) {
    if (!value) return "";
    if (typeof value === "string") return value;
    const fields = ["html", "content", "body", "note", "entry", "data", "value", "cclip", "noteBody", "editorContent", "contentHtml"];
    for (const field of fields) {
      const nested = value[field];
      if (typeof nested === "string" && nested.trim()) return nested;
      if (nested && typeof nested === "object") {
        const found = extractHtml(nested);
        if (found) return found;
      }
    }
    const contentFromChunks = extractChunkListContent(value);
    if (contentFromChunks) return contentFromChunks;
    const loose = findLikelyContentString(value);
    if (loose) return loose;
    return "";
  }

  function extractChunkListContent(value) {
    const record = collectItemFields(value);
    const chunkList = record.chunkList || record.chunks || record.contentChunks;
    if (!Array.isArray(chunkList) || !chunkList.length) return "";
    const parts = chunkList.map((chunk) => {
      if (typeof chunk === "string") return chunk;
      if (!chunk || typeof chunk !== "object") return "";
      return firstString(
        chunk.html,
        chunk.content,
        chunk.body,
        chunk.text,
        chunk.plainText,
        chunk.markdown,
        chunk.md,
        chunk.value,
        chunk.data,
        chunk.chunk,
        chunk.chunkContent
      );
    }).filter(Boolean);
    return parts.join("\n");
  }

  function findLikelyContentString(value, seen = new Set()) {
    if (!value || typeof value !== "object" || seen.has(value)) return "";
    seen.add(value);
    for (const [key, nested] of Object.entries(value)) {
      if (typeof nested === "string" && looksLikeContentKey(key) && looksLikeContentValue(nested)) {
        return nested;
      }
    }
    for (const nested of Object.values(value)) {
      if (nested && typeof nested === "object") {
        const found = findLikelyContentString(nested, seen);
        if (found) return found;
      }
    }
    return "";
  }

  function extractResources(...values) {
    const resources = [];
    const seen = new Set();
    for (const value of values) {
      collectResourceHints(value, resources, seen, "");
    }
    return uniqueResources(resources);
  }

  function collectResourceHints(value, resources, seen, path) {
    if (value == null) return;

    if (typeof value === "string") {
      collectResourceString(value, resources, path);
      return;
    }

    if (typeof value !== "object" || seen.has(value)) return;
    seen.add(value);

    if (Array.isArray(value)) {
      value.forEach((item, index) => collectResourceHints(item, resources, seen, path + "[" + index + "]"));
      return;
    }

    const record = collectItemFields(value);
    if (looksLikeResourceRecord(record, path)) {
      const resource = normalizeResourceRecord(record, path);
      if (resource.id || resource.url || resource.name) {
        resources.push(resource);
      }
    }

    for (const [key, nested] of Object.entries(value)) {
      const nextPath = path ? path + "." + key : key;
      if (shouldTraverseResourceValue(key, nested, path)) {
        collectResourceHints(nested, resources, seen, nextPath);
      }
    }
  }

  function collectResourceString(value, resources, path) {
    const text = String(value || "");
    for (const url of extractUrls(text)) {
      const id = extractResourceIdFromUrl(url);
      resources.push({ id, url, name: "", mimeType: "", source: path });
    }
    for (const id of extractResourceIdsFromText(text)) {
      resources.push({ id, url: "", name: "", mimeType: "", source: path });
    }
  }

  function looksLikeResourceRecord(record, path) {
    const keys = Object.keys(record || {}).join(",");
    return /(resource|resId|resourceId|resourceName|fid|mime|src|url|sourceURL|downloadUrl|previewUrl|thumbnail|thumb|image)/i.test(keys) ||
      /(resource|fileMeta|chunk|cclip|image|img)/i.test(path || "");
  }

  function normalizeResourceRecord(record, path) {
    const url = firstString(
      record.url,
      record.src,
      record.href,
      record.sourceURL,
      record.sourceUrl,
      record.downloadUrl,
      record.downloadURL,
      record.previewUrl,
      record.previewURL,
      record.thumbnailUrl,
      record.thumbUrl,
      record.path
    );
    const name = firstString(record.name, record.fileName, record.resourceName, record.title);
    const explicitIdRaw = firstString(
      record.resourceId,
      record.resId,
      record.fid,
      record.resourceFileId,
      record.resourceName,
      record.fileId
    );
    const explicitId = isLikelyResourceId(explicitIdRaw) ? explicitIdRaw : (extractResourceIdsFromText(explicitIdRaw)[0] || "");
    const idFromUrl = extractResourceIdFromUrl(url);
    const idFromName = extractResourceIdsFromText(name)[0] || "";
    const genericId = isLikelyResourceId(record.id) ? String(record.id) : "";
    return {
      id: explicitId || idFromUrl || idFromName || genericId,
      url,
      name,
      mimeType: firstString(record.mimeType, record.mime, record.contentType, record.type),
      source: path || ""
    };
  }

  function shouldTraverseResourceValue(key, nested, path) {
    if (nested == null) return false;
    if (typeof nested === "string") {
      return /(resource|res|image|img|src|url|html|content|body|cclip|chunk|fileMeta|entryProps)/i.test(key) || /(resource|image|img|chunk|cclip)/i.test(path || "");
    }
    if (typeof nested !== "object") return false;
    return true;
  }

  function extractUrls(text) {
    return String(text || "").match(/https?:\/\/[^\s"'<>\\)]+|\/yws\/[^\s"'<>\\)]+|\/web\/[A-Za-z0-9_-]+/g) || [];
  }

  function extractResourceIdsFromText(text) {
    const ids = [];
    const value = String(text || "");
    const patterns = [
      /WEBRESOURCE[a-z0-9]{16,96}/gi,
      /\b[A-F0-9]{32}\b/gi
    ];
    for (const pattern of patterns) {
      for (const match of value.match(pattern) || []) {
        if (isLikelyResourceId(match)) ids.push(match);
      }
    }
    for (const url of extractUrls(value)) {
      const id = extractResourceIdFromUrl(url);
      if (id) ids.push(id);
    }
    return uniqueValues(ids);
  }

  function extractResourceIdFromUrl(url) {
    if (!url) return "";
    try {
      const parsed = new URL(url, "https://note.youdao.com");
      for (const key of ["fid", "fileId", "resourceId", "resId", "id"]) {
        const value = parsed.searchParams.get(key);
        if (isLikelyResourceId(value)) return value;
      }
      const segments = parsed.pathname.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
      const xmlnoteIndex = segments.findIndex((part) => part.toLowerCase() === "xmlnote");
      if (xmlnoteIndex >= 0 && isLikelyResourceId(segments[xmlnoteIndex + 1])) {
        return segments[xmlnoteIndex + 1];
      }
      for (let i = segments.length - 1; i >= 0; i -= 1) {
        if (isLikelyResourceId(segments[i])) return segments[i];
      }
    } catch (error) {
      const ids = String(url).match(/WEBRESOURCE[a-z0-9]{16,96}|\b[A-F0-9]{32}\b/gi) || [];
      return ids.find(isLikelyResourceId) || "";
    }
    return "";
  }

  function isLikelyResourceId(value) {
    const text = String(value || "").trim();
    return /^WEBRESOURCE[a-z0-9]{16,96}$/i.test(text) || /^[A-F0-9]{32}$/i.test(text);
  }

  function uniqueResources(resources) {
    const merged = new Map();
    for (const resource of resources) {
      if (!resource) continue;
      const id = firstString(resource.id);
      const url = firstString(resource.url);
      const name = firstString(resource.name);
      const key = (id || url || name || resource.source || "").toLowerCase();
      if (!key) continue;
      const existing = merged.get(key) || {};
      merged.set(key, {
        id: existing.id || id,
        url: existing.url || url,
        name: existing.name || name,
        mimeType: existing.mimeType || firstString(resource.mimeType),
        source: existing.source || firstString(resource.source)
      });
    }
    return Array.from(merged.values());
  }

  function looksLikeContentKey(key) {
    return /(html|content|body|text|markdown|md|note|data|value)/i.test(String(key || ""));
  }

  function looksLikeContentValue(value) {
    const text = String(value || "").trim();
    if (text.length < 20) return false;
    return /<[a-z][\s\S]*>/i.test(text) || /\n/.test(text) || /[#*`>\-]\s/.test(text) || /[\u4e00-\u9fa5]{8,}/.test(text);
  }

  function isFolder(item) {
    const record = collectItemFields(item);
    const type = String(record.type || record.fileType || record.entryType || record.kind || record.category || "").toLowerCase();
    if (toBoolean(record.isDir) || toBoolean(record.dir) || toBoolean(record.directory) || toBoolean(record.folder)) return true;
    if (toBoolean(record.isFile)) return false;
    return type.includes("folder") || type.includes("dir") || type.includes("directory") || type === "0";
  }

  function isArticle(item) {
    if (isFolder(item)) return false;
    const record = collectItemFields(item);
    const name = getTitle(item);
    const type = String(record.type || record.fileType || record.entryType || record.kind || record.category || "").toLowerCase();
    const path = getPath(item).toLowerCase();
    if (isAttachmentName(name) || isAttachmentName(path)) return false;
    if (type.includes("note") || type.includes("doc") || type.includes("article") || type.includes("markdown")) return true;
    if (/\.(note|html?|md|markdown)$/i.test(name) || /\.(note|html?|md|markdown)$/i.test(path)) return true;
    return Boolean(record.id || record.fileId || record.noteId || record.entryId || record.path || record.filePath || record.fullPath);
  }

  function getId(item) {
    const record = collectItemFields(item);
    return String(record.id || record.fileId || record.noteId || record.entryId || record.uuid || record.gid || "");
  }

  function getTitle(item) {
    const record = collectItemFields(item);
    const path = firstString(record.path, record.filePath, record.fullPath);
    return String(
      firstString(record.title, record.name, record.fileName, record.displayName, record.subject, record.label) ||
      path?.split("/").filter(Boolean).pop() ||
      "未命名文章"
    ).replace(/\.(note|html?|md|markdown)$/i, "");
  }

  function getPath(item) {
    const record = collectItemFields(item);
    const direct = firstString(record.path, record.filePath, record.fullPath, record.url);
    if (direct) return direct;
    const parent = firstString(record.parentPath, record.parent, record.parentDir);
    const name = firstString(record.name, record.fileName, record.title, record.displayName);
    if (parent && name) return joinPath(parent, name);
    return "";
  }

  function getCreatedAt(item) {
    const record = collectItemFields(item);
    return record.createdAt || record.createTime || record.createTimeForSort || record.created || record.ctime || record.createDate || record.createdTime || record.modifyTime || record.modifyTimeForSort || record.updatedAt || new Date();
  }

  function getUpdatedAt(item) {
    const record = collectItemFields(item);
    return record.updatedAt || record.modifyTime || record.modifyTimeForSort || record.modified || record.mtime || record.updateTime || record.modifiedTime || getCreatedAt(item);
  }

  function getVersion(item) {
    const record = collectItemFields(item);
    return firstString(record.version, record.fileVersion, record.noteVersion, record.ver);
  }

  function getUserId(...items) {
    for (const item of items) {
      const record = collectItemFields(item);
      const userId = firstString(record.userId, record.ownerId, record.authorId, record.uid);
      if (userId) return userId;
    }
    return "";
  }

  function throwIfAborted(signal) {
    if (signal?.aborted) {
      throw new DOMException("Export cancelled", "AbortError");
    }
  }

  function getCstk() {
    const cookie = typeof document === "undefined" ? "" : document.cookie || "";
    const match = cookie.match(/(?:^|;\s*)(?:YNOTE_CSTK|cstk)=([^;]+)/i);
    return match ? decodeURIComponent(match[1]) : "";
  }

  function withCstk(url, cstk) {
    if (!cstk || /[?&]cstk=/.test(url)) return url;
    return url + (url.includes("?") ? "&" : "?") + "cstk=" + encodeURIComponent(cstk);
  }

  function isAttachmentName(name) {
    return /\.(pdf|docx?|xlsx?|pptx?|zip|rar|7z|png|jpe?g|gif|webp|bmp|mp3|mp4|mov|avi|exe|dmg)$/i.test(String(name || ""));
  }

  function collectItemFields(item) {
    if (!item || typeof item !== "object") return {};
    const merged = {};
    const sources = [
      item.fileEntry,
      item.entry,
      item.file,
      item.note,
      item.meta,
      item.fileMeta,
      item.info,
      item.attributes,
      item
    ];
    for (const source of sources) {
      if (source && typeof source === "object" && !Array.isArray(source)) {
        Object.assign(merged, source);
      }
    }
    return merged;
  }

  function normalizeFolderQuery(folder) {
    if (folder && typeof folder === "object") {
      const item = folder.item || folder;
      return {
        path: firstString(folder.path, getPath(item)),
        id: firstString(folder.id, getId(item))
      };
    }
    return {
      path: firstString(folder) || "/",
      id: ""
    };
  }

  function buildFolderListEndpoints(folderInfo, cstk) {
    const endpoints = [];
    const id = encodeURIComponent(folderInfo.id || "");
    if (folderInfo.id) {
      const idMethods = ["listPageByParentId", "listEntireByParentId", "listByParentId"];
      const idParams = ["parentId", "id", "fileId"];
      for (const method of idMethods) {
        for (const param of idParams) {
          endpoints.push(withCstk("/yws/api/personal/file?method=" + method + "&keyfrom=web&" + param + "=" + id, cstk));
          endpoints.push(withCstk("/yws/mapi/file?method=" + method + "&keyfrom=web&" + param + "=" + id, cstk));
          endpoints.push(withCstk("/yws/api/personal/file/" + id + "?method=" + method + "&keyfrom=web&" + param + "=" + id, cstk));
        }
        endpoints.push(withCstk("/yws/api/personal/file/" + id + "?method=" + method + "&keyfrom=web", cstk));
        endpoints.push(withCstk("/yws/mapi/file/" + id + "?method=" + method + "&keyfrom=web", cstk));
      }
    }

    for (const path of pathVariants(folderInfo.path || "/")) {
      const encodedPath = encodeURIComponent(path);
      const pathMethods = ["listEntireByParentPath", "listByParentPath", "listPageByParentPath"];
      for (const method of pathMethods) {
        endpoints.push(withCstk("/yws/api/personal/file?method=" + method + "&keyfrom=web&path=" + encodedPath, cstk));
        endpoints.push(withCstk("/yws/mapi/file?method=" + method + "&keyfrom=web&path=" + encodedPath, cstk));
      }
    }

    return uniqueValues(endpoints);
  }

  function buildArticleMetadataEndpoints(articleInfo, cstk) {
    const endpoints = [];
    const id = encodeURIComponent(articleInfo.id || "");
    const path = encodeURIComponent(articleInfo.path || "");

    if (articleInfo.id) {
      endpoints.push(withCstk("/yws/api/personal/file/" + id + "?method=getById&keyfrom=web", cstk));
      endpoints.push(withCstk("/yws/api/personal/file/" + id + "?method=getById&keyfrom=web&read=true", cstk));
    }

    if (articleInfo.path) {
      endpoints.push(withCstk("/yws/api/personal/file?method=getByPath&keyfrom=web&path=" + path, cstk));
    }

    return uniqueValues(endpoints);
  }

  function buildSyncDownloadPayloads(articleInfo) {
    const itemRecord = collectItemFields(articleInfo.item);
    const metaRecord = collectItemFields(articleInfo.articleMeta);
    const id = firstString(articleInfo.id, itemRecord.id, metaRecord.id);
    const version = firstString(getVersion(articleInfo.item), getVersion(articleInfo.articleMeta), itemRecord.version, metaRecord.version);
    const name = firstString(itemRecord.name, itemRecord.title, metaRecord.name, metaRecord.title, articleInfo.title);
    const fileEntry = {
      id,
      version,
      name,
      parentId: firstString(itemRecord.parentId, metaRecord.parentId),
      type: firstString(itemRecord.type, metaRecord.type)
    };
    const cleanFileEntry = Object.fromEntries(Object.entries(fileEntry).filter(([, value]) => value !== ""));
    const jsonPayloads = [
      { fileId: id, id, version },
      { fileId: id, version },
      { id, version },
      { fileEntry: cleanFileEntry },
      cleanFileEntry,
      [cleanFileEntry],
      [{ fileId: id, id, version }]
    ];
    const payloads = jsonPayloads.map((payload, index) => ({
      label: "json#" + (index + 1),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }));
    const formPairs = [
      ["fileId", id],
      ["id", id],
      ["version", version],
      ["name", name]
    ].filter(([, value]) => value);
    payloads.push({
      label: "form-fileId-version",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body: new URLSearchParams(formPairs).toString()
    });
    return payloads.filter((payload) => payload.body && id);
  }

  function pathVariants(path) {
    const raw = firstString(path) || "/";
    let normalized = raw.startsWith("/") ? raw : "/" + raw;
    normalized = normalized.replace(/\/+/g, "/");
    if (normalized === "/") return ["/"];
    const noTrailing = normalized.replace(/\/+$/g, "");
    return uniqueValues([noTrailing, noTrailing + "/"]);
  }

  function uniqueValues(values) {
    return Array.from(new Set(values.filter(Boolean)));
  }

  function firstString(...values) {
    for (const value of values) {
      if (typeof value === "string" && value.trim()) return value.trim();
      if (typeof value === "number") return String(value);
    }
    return "";
  }

  function toBoolean(value) {
    if (value === true || value === 1) return true;
    if (typeof value === "string") return ["true", "1", "yes", "y"].includes(value.toLowerCase());
    return false;
  }

  function joinPath(parent, name) {
    const cleanParent = String(parent || "").replace(/\/+$/g, "");
    const cleanName = String(name || "").replace(/^\/+|\/+$/g, "");
    if (!cleanParent || cleanParent === "/") return "/" + cleanName;
    return cleanParent + "/" + cleanName;
  }

  function summarizeItems(items) {
    if (!Array.isArray(items) || !items.length) return "无";
    return items.slice(0, 3).map((item, index) => "#" + (index + 1) + " " + summarizeItem(item)).join(" | ");
  }

  function summarizeItem(item) {
    if (!item || typeof item !== "object") {
      return "{primitive=" + truncate(String(item)) + "}";
    }
    const record = collectItemFields(item);
    const rawKeys = Object.keys(item).slice(0, 12).join(",");
    const nestedKeys = Object.entries(item)
      .filter(([, value]) => value && typeof value === "object" && !Array.isArray(value))
      .map(([key, value]) => key + ":[" + Object.keys(value).slice(0, 8).join(",") + "]")
      .slice(0, 4)
      .join(";");
    const type = firstString(record.type, record.fileType, record.entryType, record.kind, record.category);
    return "{keys=[" + rawKeys + "], nested=[" + nestedKeys + "], title=" + truncate(getTitle(item)) + ", path=" + truncate(getPath(item)) + ", id=" + truncate(getId(item)) + ", type=" + truncate(type) + ", folder=" + isFolder(item) + "}";
  }

  function summarizeObjectShape(value) {
    if (!value || typeof value !== "object") return typeof value;
    const top = Object.keys(value).slice(0, 12).join(",");
    const nested = Object.entries(value)
      .filter(([, nestedValue]) => nestedValue && typeof nestedValue === "object")
      .map(([key, nestedValue]) => {
        if (Array.isArray(nestedValue)) {
          const first = nestedValue[0];
          const firstKeys = first && typeof first === "object" ? Object.keys(first).slice(0, 8).join(",") : typeof first;
          return key + ":[array len=" + nestedValue.length + " first=" + firstKeys + "]";
        }
        return key + ":[" + Object.keys(nestedValue).slice(0, 8).join(",") + "]";
      })
      .slice(0, 6)
      .join(";");
    return "keys=[" + top + "], nested=[" + nested + "]";
  }

  function truncate(value, max = 80) {
    const text = String(value || "").replace(/\s+/g, " ");
    return text.length > max ? text.slice(0, max) + "..." : text;
  }

  function safeEndpoint(endpoint) {
    return String(endpoint || "").replace(/([?&]cstk=)[^&]+/i, "$1***");
  }

  function createScopedDebug(debug) {
    let emittedErrors = 0;
    return function scopedDebug(percent, message) {
      const text = String(message || "");
      if (/接口错误正文|接口响应：4|接口响应：5|请求接口：/.test(text)) {
        if (emittedErrors >= 3) return;
        emittedErrors += 1;
      }
      debug(percent, message);
    };
  }

  async function previewResponseBody(response) {
    if (!response?.clone) return "";
    try {
      const text = await response.clone().text();
      return truncate(text, 160);
    } catch (error) {
      return "";
    }
  }

  function formatError(error) {
    return error?.message || String(error);
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  global.YoudaoApiClient = YoudaoApiClient;
  global.YoudaoApiInternals = {
    extractArray,
    extractResources,
    extractHtml,
    isArticle,
    isFolder
  };
})(globalThis);
