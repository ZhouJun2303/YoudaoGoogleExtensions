(function attachHtmlToMarkdown(global) {
  function htmlToMarkdown(html, options = {}) {
    const doc = parseHtml(html);
    const body = doc.body || doc;
    const markdown = renderChildren(body, { ...options, listDepth: 0 }).trim();
    return markdown.replace(/\n{3,}/g, "\n\n") + "\n";
  }

  function parseHtml(html) {
    if (typeof DOMParser !== "undefined") {
      return new DOMParser().parseFromString(String(html || ""), "text/html");
    }
    throw new Error("DOMParser is required for HTML conversion");
  }

  function renderChildren(node, context) {
    return Array.from(node.childNodes || [])
      .map((child) => renderNode(child, context))
      .join("");
  }

  function renderNode(node, context) {
    if (node.nodeType === 3) {
      return collapseWhitespace(node.nodeValue || "");
    }
    if (node.nodeType !== 1) return "";

    const tag = node.tagName.toLowerCase();
    switch (tag) {
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6":
        return block("#".repeat(Number(tag.slice(1))) + " " + inlineText(node, context));
      case "p":
        return block(renderChildren(node, context).trim());
      case "br":
        return "\n";
      case "strong":
      case "b":
        return wrapInline("**", renderChildren(node, context));
      case "em":
      case "i":
        return wrapInline("*", renderChildren(node, context));
      case "u":
        return renderChildren(node, context);
      case "s":
      case "strike":
      case "del":
        return wrapInline("~~", renderChildren(node, context));
      case "code":
        if (node.parentElement?.tagName?.toLowerCase() === "pre") {
          return textContent(node);
        }
        return "`" + textContent(node).replace(/\`/g, "\\\`") + "`";
      case "pre":
        return renderCodeBlock(node);
      case "blockquote":
        return block(renderChildren(node, context).trim().split("\n").map((line) => "> " + line).join("\n"));
      case "a":
        return renderLink(node, context);
      case "img":
        return renderImage(node, context);
      case "ul":
      case "ol":
        return renderList(node, context, tag === "ol");
      case "li":
        return renderChildren(node, context).trim();
      case "table":
        return renderTable(node, context);
      case "thead":
      case "tbody":
      case "tr":
      case "td":
      case "th":
        return renderChildren(node, context);
      case "hr":
        return "\n---\n\n";
      case "style":
      case "script":
      case "noscript":
        return "";
      default:
        return renderChildren(node, context);
    }
  }

  function renderCodeBlock(node) {
    const code = textContent(node).replace(/\n+$/g, "");
    return "\n\n```\n" + code + "\n```\n\n";
  }

  function renderLink(node, context) {
    const href = node.getAttribute("href") || "";
    const text = renderChildren(node, context).trim() || href;
    if (!href) return text;
    return "[" + escapeBracket(text) + "](" + href + ")";
  }

  function renderImage(node) {
    const src = node.getAttribute("data-export-src") || node.getAttribute("src") || "";
    const alt = node.getAttribute("alt") || "image";
    if (!src) return "";
    return "![" + escapeBracket(alt) + "](" + src + ")";
  }

  function renderList(node, context, ordered) {
    const items = Array.from(node.children || []).filter((child) => child.tagName?.toLowerCase() === "li");
    const depth = context.listDepth || 0;
    const lines = items.map((li, index) => {
      const marker = ordered ? (index + 1) + ". " : "- ";
      const content = renderChildren(li, { ...context, listDepth: depth + 1 }).trim();
      return content.split("\n").map((line, lineIndex) => {
        if (lineIndex === 0) return "  ".repeat(depth) + marker + line;
        return "  ".repeat(depth + 1) + line;
      }).join("\n");
    });
    return "\n" + lines.join("\n") + "\n\n";
  }

  function renderTable(node, context) {
    const rows = Array.from(node.querySelectorAll("tr")).map((tr) =>
      Array.from(tr.children).map((cell) => inlineText(cell, context).replace(/\|/g, "\\|"))
    ).filter((row) => row.length > 0);
    if (!rows.length) return "";
    const width = Math.max(...rows.map((row) => row.length));
    const normalized = rows.map((row) => [...row, ...Array(width - row.length).fill("")]);
    const header = normalized[0];
    const separator = Array(width).fill("---");
    const body = normalized.slice(1);
    const lines = [header, separator, ...body].map((row) => "| " + row.join(" | ") + " |");
    return "\n\n" + lines.join("\n") + "\n\n";
  }

  function inlineText(node, context) {
    return renderChildren(node, context).replace(/\s+/g, " ").trim();
  }

  function textContent(node) {
    return node.textContent || "";
  }

  function wrapInline(wrapper, value) {
    const text = value.trim();
    return text ? wrapper + text + wrapper : "";
  }

  function block(value) {
    const text = value.trim();
    return text ? "\n\n" + text + "\n\n" : "";
  }

  function collapseWhitespace(value) {
    return String(value).replace(/\s+/g, " ");
  }

  function escapeBracket(value) {
    return String(value).replace(/[\[\]]/g, "\\$&");
  }

  global.YoudaoHtmlToMarkdown = {
    htmlToMarkdown
  };
})(globalThis);
