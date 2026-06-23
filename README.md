# Youdao Notes GrideaPro Exporter

Chrome MV3 extension for exporting all notes under Youdao Cloud Notes "我的文件夹" into a ZIP archive containing:

- GrideaPro-friendly Markdown files in `posts/`
- Word `.docx` backups in `docs/`
- Localized images in `assets/`
- `export-manifest.json` with export metadata and failures

## Load In Chrome

1. Open `chrome://extensions`.
2. Enable Developer mode.
3. Click "Load unpacked".
4. Select this folder: `D:\MyGit\YoudaoGoogleExtensions`.
5. Open and log in to [Youdao Cloud Notes](https://note.youdao.com/).
6. Click the extension icon, then "开始导出".

## Output Format

Markdown files include front matter:

```yaml
---
title: "文章标题"
date: "2022-08-06 00:00:00"
updated: "2022-08-07 00:00:00"
category: "GIT"
source: "youdao"
---
```

The primary date used in filenames is the note creation time. `updated` is also preserved.

## Youdao API Adapter

Youdao does not provide a stable public export API for this workflow. The extension calls same-origin web endpoints from the logged-in Youdao tab. If Youdao changes its private endpoints, adjust only `src/content/youdao_api.js`.

## Verify

```powershell
node --test
```
