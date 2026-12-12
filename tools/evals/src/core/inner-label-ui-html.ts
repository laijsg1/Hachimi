export function buildHtmlShell(csrfToken: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="csrf-token" content="${csrfToken}">
  <title>Hachimi 内部评测标注台</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0f14;
      --panel: #121821;
      --panel-2: #17202c;
      --surface: #0e141d;
      --border: #253041;
      --border-strong: #35455d;
      --text: #e8eef5;
      --text-soft: #c2cdd9;
      --muted: #8494a7;
      --accent: #3b82f6;
      --accent-soft: rgba(59, 130, 246, 0.16);
      --green: #10b981;
      --green-soft: rgba(16, 185, 129, 0.16);
      --amber: #f59e0b;
      --amber-soft: rgba(245, 158, 11, 0.16);
      --red: #ef4444;
      --red-soft: rgba(239, 68, 68, 0.16);
      --purple: #a78bfa;
      --purple-soft: rgba(167, 139, 250, 0.14);
      --pill-bg: #1c3556;
      --pill-text: #93c5fd;
      --radius: 10px;
      --radius-sm: 7px;
      --shadow: 0 12px 32px rgba(0, 0, 0, 0.42);
    }
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; overflow: hidden; }
    body {
      display: flex;
      flex-direction: column;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif;
      font-size: 13px;
      line-height: 1.5;
      background: var(--bg);
      color: var(--text);
    }

    /* Top sticky header */
    header.topbar {
      flex: 0 0 auto;
      position: relative;
      z-index: 30;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px 14px;
      flex-wrap: wrap;
      padding: 10px 16px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
    }
    .topbar-left, .topbar-right {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      min-width: 0;
    }
    header.topbar h1 {
      margin: 0;
      font-size: 15px;
      font-weight: 700;
      letter-spacing: 0.01em;
      white-space: nowrap;
    }
    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 12px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      color: var(--text-soft);
      white-space: nowrap;
    }
    .status-pill.ok { border-color: rgba(16, 185, 129, 0.45); color: #6ee7b7; background: var(--green-soft); }
    .status-pill.saving { border-color: rgba(59, 130, 246, 0.5); color: #93c5fd; background: var(--accent-soft); }
    .status-pill.err { border-color: rgba(239, 68, 68, 0.55); color: #fca5a5; background: var(--red-soft); }
    .status-pill.progress { border-color: rgba(59, 130, 246, 0.35); color: #bfdbfe; background: rgba(30, 58, 95, 0.35); }

    /* Popover for blocklist */
    .popover-anchor { position: relative; }
    .popover {
      position: absolute;
      top: calc(100% + 8px);
      right: 0;
      width: 340px;
      max-width: calc(100vw - 24px);
      padding: 12px;
      border-radius: var(--radius);
      background: var(--panel-2);
      border: 1px solid var(--border-strong);
      box-shadow: var(--shadow);
      z-index: 60;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .popover[hidden] { display: none; }
    .popover-title { font-size: 13px; font-weight: 600; color: var(--text); }

    /* Non-blocking toast */
    .toast {
      position: fixed;
      right: 18px;
      bottom: 18px;
      z-index: 80;
      max-width: 440px;
      padding: 10px 14px;
      border-radius: var(--radius);
      background: #1b2636;
      border: 1px solid var(--border-strong);
      color: var(--text);
      box-shadow: var(--shadow);
      font-size: 12.5px;
      line-height: 1.45;
      transition: opacity 0.2s ease, transform 0.2s ease;
    }
    .toast[hidden] { display: none; }
    .toast.ok { border-color: rgba(16, 185, 129, 0.65); }
    .toast.warn { border-color: rgba(245, 158, 11, 0.65); }
    .toast.err { border-color: rgba(239, 68, 68, 0.7); }

    /* Fixed-viewport 3-column workbench */
    .workbench {
      flex: 1 1 auto;
      min-height: 0;
      display: grid;
      grid-template-columns: 270px minmax(0, 1fr) 360px;
      overflow: hidden;
    }
    aside.sidebar {
      display: flex;
      flex-direction: column;
      min-height: 0;
      background: var(--panel);
      border-right: 1px solid var(--border);
      overflow: hidden;
    }
    .sidebar-head {
      flex: 0 0 auto;
      padding: 10px 10px 8px;
      border-bottom: 1px solid var(--border);
      background: var(--panel);
    }
    .sidebar-list {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      padding: 8px 10px 16px;
    }
    main.center-pane {
      min-height: 0;
      overflow-y: auto;
      background: var(--bg);
      display: flex;
      flex-direction: column;
    }
    section.inspector-pane {
      min-height: 0;
      overflow-y: auto;
      background: var(--panel);
      border-left: 1px solid var(--border);
      padding: 12px 14px 28px;
    }

    @media (max-width: 1180px) {
      .workbench { grid-template-columns: 236px minmax(0, 1fr) 320px; }
    }
    @media (max-width: 900px) {
      .workbench {
        grid-template-columns: 215px minmax(0, 1fr);
        grid-template-rows: minmax(0, 1fr) minmax(250px, 44vh);
      }
      aside.sidebar { grid-row: 1 / -1; }
      section.inspector-pane {
        border-left: none;
        border-top: 1px solid var(--border-strong);
      }
    }
    @media (max-width: 680px) {
      .workbench {
        grid-template-columns: minmax(0, 1fr);
        grid-template-rows: 170px minmax(0, 1fr) 260px;
      }
      aside.sidebar { grid-row: auto; border-right: none; border-bottom: 1px solid var(--border); }
    }

    /* Controls */
    button, select, input, textarea {
      font: inherit;
      color: var(--text);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 5px 10px;
      transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
    }
    input, textarea, select { max-width: 100%; }
    input:focus, textarea:focus, select:focus {
      outline: none;
      border-color: var(--accent);
      box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.2);
    }
    button { cursor: pointer; background: var(--panel-2); }
    button:hover:not(:disabled) { border-color: var(--border-strong); background: #1e2a39; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    button.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
    button.primary:hover:not(:disabled) { background: #2563eb; border-color: #2563eb; }
    button.danger { background: rgba(127, 29, 29, 0.72); border-color: rgba(239, 68, 68, 0.55); color: #fecaca; }
    button.danger:hover:not(:disabled) { background: rgba(153, 27, 27, 0.9); border-color: var(--red); }
    button.ghost { background: transparent; border-color: var(--border); color: var(--text-soft); }
    button.sm { padding: 3px 8px; font-size: 12px; }
    button.xs { padding: 2px 7px; font-size: 11.5px; }

    /* Filter chips & tabs */
    .chip-row { display: flex; gap: 5px; flex-wrap: wrap; align-items: center; }
    .chip-btn {
      padding: 3px 8px;
      font-size: 11.5px;
      border-radius: 999px;
      background: var(--surface);
      border: 1px solid var(--border);
      color: var(--text-soft);
    }
    .chip-btn.active {
      background: var(--accent-soft);
      border-color: var(--accent);
      color: #dbeafe;
      font-weight: 600;
    }

    /* Sidebar candidate cards */
    .candidate-item {
      padding: 9px 10px;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      margin-bottom: 8px;
      cursor: pointer;
      background: var(--surface);
      transition: border-color 0.14s ease, background 0.14s ease;
    }
    .candidate-item:hover { border-color: var(--border-strong); background: #141c27; }
    .candidate-item.selected {
      border-color: var(--accent);
      background: rgba(30, 58, 95, 0.34);
      box-shadow: inset 3px 0 0 var(--accent);
    }
    .cand-title {
      font-size: 12.5px;
      font-weight: 600;
      color: var(--text);
      margin: 4px 0 3px;
      line-height: 1.38;
      word-break: break-word;
    }
    .cand-sub {
      font-size: 11px;
      color: var(--muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      margin-top: 4px;
    }
    .progress-track {
      height: 5px;
      border-radius: 999px;
      background: #1c2635;
      overflow: hidden;
      margin: 5px 0 4px;
    }
    .progress-fill {
      height: 100%;
      border-radius: 999px;
      background: linear-gradient(90deg, var(--accent), var(--green));
      transition: width 0.2s ease;
    }

    /* Badges & tags */
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 1px 7px;
      border-radius: 999px;
      font-size: 11px;
      border: 1px solid var(--border);
      color: var(--text-soft);
      background: var(--panel-2);
      white-space: nowrap;
    }
    .badge.ok { border-color: rgba(16, 185, 129, 0.5); color: #6ee7b7; background: var(--green-soft); }
    .badge.warn { border-color: rgba(245, 158, 11, 0.55); color: #fcd34d; background: var(--amber-soft); }
    .badge.alert { border-color: rgba(239, 68, 68, 0.55); color: #fca5a5; background: var(--red-soft); }
    .badge.accent { border-color: rgba(59, 130, 246, 0.5); color: #93c5fd; background: var(--accent-soft); }
    .badge.purple { border-color: rgba(167, 139, 250, 0.5); color: #ddd6fe; background: var(--purple-soft); }
    .badge.indigo { border-color: rgba(129, 140, 248, 0.55); color: #c7d2fe; background: rgba(99, 102, 241, 0.18); }
    .badge.muted { color: var(--muted); background: var(--surface); }
    .chip-btn.curated {
      border-color: rgba(129, 140, 248, 0.55);
      color: #c7d2fe;
      background: rgba(99, 102, 241, 0.12);
    }
    .chip-btn.curated.active {
      border-color: #818cf8;
      background: rgba(99, 102, 241, 0.28);
      color: #eef2ff;
    }

    /* Center sticky toolbar */
    .center-sticky {
      position: sticky;
      top: 0;
      z-index: 12;
      background: rgba(11, 15, 20, 0.94);
      backdrop-filter: blur(8px);
      border-bottom: 1px solid var(--border);
      padding: 10px 14px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .center-body {
      padding: 12px 14px 28px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .review-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      padding: 8px 12px;
      border-radius: var(--radius-sm);
      background: rgba(245, 158, 11, 0.12);
      border: 1px solid rgba(245, 158, 11, 0.45);
      color: #fde68a;
      font-size: 12.5px;
    }
    .promo-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      padding: 7px 10px;
      border-radius: var(--radius-sm);
      background: rgba(16, 185, 129, 0.08);
      border: 1px dashed rgba(16, 185, 129, 0.35);
      font-size: 12px;
      color: var(--text-soft);
    }

    /* Record cards in center list */
    .record-card {
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 10px 12px;
      background: var(--panel);
      cursor: pointer;
      transition: border-color 0.14s ease, background 0.14s ease, box-shadow 0.14s ease;
    }
    .record-card:hover { border-color: var(--border-strong); background: #151d28; }
    .record-card.focused {
      border-color: var(--accent);
      background: #142032;
      box-shadow: 0 0 0 1px rgba(59, 130, 246, 0.45);
    }
    .record-card-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
    }
    .record-title-wrap {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      min-width: 0;
      flex: 1;
    }
    .record-subject {
      font-weight: 600;
      font-size: 13px;
      color: var(--text);
      word-break: break-word;
    }
    .record-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-top: 4px;
      font-size: 11.5px;
      color: var(--muted);
      flex-wrap: wrap;
    }
    .record-preview {
      margin-top: 6px;
      font-size: 12.5px;
      color: var(--text-soft);
      line-height: 1.48;
      white-space: pre-wrap;
      word-break: break-word;
      display: -webkit-box;
      -webkit-line-clamp: 3;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    .record-actions {
      display: flex;
      align-items: center;
      gap: 5px;
      margin-top: 8px;
      flex-wrap: wrap;
    }

    /* Decision buttons */
    .dec-btn { padding: 3px 9px; font-size: 12px; border-radius: 6px; }
    .dec-btn.lg { padding: 7px 10px; font-size: 12.5px; font-weight: 600; flex: 1 1 0; text-align: center; }
    .dec-btn.must_alert.active { background: var(--red-soft); border-color: var(--red); color: #fecaca; font-weight: 600; }
    .dec-btn.grayscale.active { background: var(--amber-soft); border-color: var(--amber); color: #fde68a; font-weight: 600; }
    .dec-btn.must_silent.active { background: var(--green-soft); border-color: var(--green); color: #a7f3d0; font-weight: 600; }
    .dec-btn.alert_on_repeat.active { background: rgba(99, 102, 241, 0.24); border-color: #818cf8; color: #e0e7ff; font-weight: 600; }
    .dec-grid-4 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
    .ai-callout {
      padding: 8px 10px;
      border-radius: var(--radius-sm);
      border: 1px solid rgba(129, 140, 248, 0.4);
      background: rgba(99, 102, 241, 0.1);
      display: flex;
      flex-direction: column;
      gap: 6px;
      font-size: 12px;
    }
    .ai-callout.human {
      border-color: rgba(16, 185, 129, 0.35);
      background: rgba(16, 185, 129, 0.08);
    }
    .repeat-rule-box {
      padding: 8px 10px;
      border-radius: var(--radius-sm);
      border: 1px dashed rgba(129, 140, 248, 0.55);
      background: rgba(99, 102, 241, 0.08);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    button.confirm-ai {
      background: rgba(16, 185, 129, 0.2);
      border-color: rgba(16, 185, 129, 0.6);
      color: #a7f3d0;
      font-weight: 600;
    }
    button.confirm-ai:hover:not(:disabled) {
      background: rgba(16, 185, 129, 0.32);
      border-color: var(--green);
    }

    /* Primary 2-tab switch for External Batch (Notify vs Radar) */
    .mode-tabs {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 4px;
      border-radius: var(--radius);
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .mode-tab {
      flex: 1 1 0;
      padding: 7px 12px;
      border-radius: 7px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--text-soft);
      font-size: 13px;
      font-weight: 600;
      text-align: center;
    }
    .mode-tab:hover:not(.active) {
      background: rgba(255, 255, 255, 0.04);
      border-color: var(--border);
      color: var(--text);
    }
    .mode-tab.active {
      background: var(--accent-soft);
      border-color: var(--accent);
      color: #eff6ff;
      box-shadow: 0 2px 10px rgba(59, 130, 246, 0.2);
    }

    /* Dedicated Radar Watch-Topic Extraction view */
    .radar-intro {
      padding: 10px 12px;
      border-radius: var(--radius-sm);
      background: rgba(59, 130, 246, 0.08);
      border: 1px solid rgba(59, 130, 246, 0.3);
      color: var(--text-soft);
      font-size: 12.5px;
      line-height: 1.5;
    }
    .radar-card {
      border: 1px solid var(--border-strong);
      border-radius: var(--radius);
      background: var(--panel);
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 9px;
    }
    .radar-card.rejected {
      border-color: rgba(245, 158, 11, 0.45);
      background: rgba(245, 158, 11, 0.04);
    }
    .radar-topic-input {
      flex: 1 1 220px;
      font-weight: 700;
      font-size: 13.5px;
      background: var(--surface);
    }
    .linked-rec-card {
      padding: 8px 10px;
      border-radius: var(--radius-sm);
      background: var(--surface);
      border: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 4px;
      cursor: pointer;
    }
    .linked-rec-card:hover { border-color: var(--border-strong); }
    .linked-rec-snippet {
      font-size: 12px;
      color: var(--muted);
      white-space: pre-wrap;
      word-break: break-word;
    }
    .linked-rec-snippet.clamped {
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    .radar-picker-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
      max-height: 460px;
      overflow-y: auto;
    }
    .radar-picker-item {
      padding: 8px 9px;
      border-radius: var(--radius-sm);
      background: var(--panel);
      border: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .radar-rec-selector {
      max-height: 150px;
      overflow-y: auto;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg);
      padding: 6px 8px;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    /* Single-record focus view */
    .single-view-card {
      border: 1px solid var(--border-strong);
      border-radius: var(--radius);
      background: var(--panel);
      padding: 14px 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .single-view-body {
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 13.5px;
      line-height: 1.65;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 12px 14px;
      color: var(--text);
    }

    /* Pagination */
    .pager {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      padding: 6px 2px;
      font-size: 12px;
      color: var(--muted);
    }

    /* Conversation turns */
    .memory-capsule {
      border: 1px dashed var(--border-strong);
      border-radius: var(--radius);
      padding: 8px 12px;
      background: rgba(23, 32, 44, 0.55);
      margin-bottom: 4px;
    }
    .memory-capsule summary { cursor: pointer; font-weight: 600; color: var(--text-soft); font-size: 12.5px; }
    .memory-capsule-item {
      margin-top: 6px;
      padding: 6px 8px;
      border-radius: 6px;
      background: var(--surface);
      border: 1px solid var(--border);
      font-size: 12px;
    }
    .turn-card {
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 10px 12px;
      background: var(--panel);
    }
    .turn-card.role-user {
      border-left: 3px solid var(--accent);
      background: rgba(30, 58, 95, 0.22);
    }
    .turn-card.role-assistant {
      border-left: 3px solid #475569;
      background: var(--panel);
    }
    .turn-card.role-subsession {
      border-left: 3px solid var(--purple);
      background: rgba(167, 139, 250, 0.06);
      padding: 7px 10px;
    }
    .turn-card.role-tool {
      border-left: 3px solid #334155;
      background: rgba(15, 23, 35, 0.7);
      padding: 6px 10px;
    }
    .turn-card.agent-reply { cursor: pointer; transition: border-color 0.14s ease, box-shadow 0.14s ease; }
    .turn-card.agent-reply:hover { border-color: var(--border-strong); }
    .turn-card.agent-reply.focused {
      border-color: var(--accent);
      box-shadow: 0 0 0 1px rgba(59, 130, 246, 0.55);
      background: rgba(30, 58, 95, 0.18);
    }
    .turn-context-prompt {
      padding: 7px 11px;
      border-radius: var(--radius-sm) var(--radius-sm) 0 0;
      border: 1px solid rgba(59, 130, 246, 0.32);
      border-bottom: none;
      border-left: 3px solid var(--accent);
      background: rgba(30, 58, 95, 0.18);
      font-size: 12px;
      color: var(--text-soft);
    }
    .turn-pair-wrap { display: flex; flex-direction: column; }
    .turn-pair-wrap .turn-card.agent-reply { border-top-left-radius: 0; border-top-right-radius: 0; }
    .verdict-bar {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-wrap: wrap;
      margin-top: 8px;
      padding-top: 7px;
      border-top: 1px solid rgba(255, 255, 255, 0.06);
    }
    .verdict-btn { padding: 3px 8px; font-size: 11.5px; border-radius: 6px; }
    .verdict-btn.lg { padding: 6px 8px; font-size: 12px; font-weight: 600; text-align: center; }
    .verdict-btn.good.active { background: var(--green-soft); border-color: var(--green); color: #a7f3d0; font-weight: 600; }
    .verdict-btn.bad.active { background: var(--red-soft); border-color: var(--red); color: #fecaca; font-weight: 600; }
    .verdict-btn.warn.active { background: var(--amber-soft); border-color: var(--amber); color: #fde68a; font-weight: 600; }
    .verdict-btn.skip.active { background: rgba(100, 116, 139, 0.25); border-color: #64748b; color: #cbd5e1; font-weight: 600; }
    .verdict-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 5px; }
    .insp-details {
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface);
      padding: 9px 11px;
      margin-bottom: 10px;
    }
    .insp-details > summary { cursor: pointer; font-weight: 700; font-size: 12.5px; color: var(--text-soft); }
    .insp-details-body { display: flex; flex-direction: column; gap: 8px; margin-top: 9px; }
    .turn-compact-row {
      display: flex;
      align-items: center;
      gap: 8px;
      cursor: pointer;
      min-width: 0;
    }
    .turn-compact-preview {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--muted);
      font-size: 12px;
    }
    .turn-body {
      margin-top: 6px;
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 13px;
      line-height: 1.56;
      color: var(--text);
    }
    .turn-body.collapsed {
      display: -webkit-box;
      -webkit-line-clamp: 6;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }

    /* Inspector sections */
    .insp-section {
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface);
      padding: 11px 12px;
      margin-bottom: 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .insp-title {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 12.5px;
      font-weight: 700;
      color: var(--text);
    }
    .insp-body-box {
      max-height: 250px;
      overflow-y: auto;
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 12.5px;
      line-height: 1.55;
      padding: 9px 10px;
      border-radius: var(--radius-sm);
      background: var(--bg);
      border: 1px solid var(--border);
      color: var(--text-soft);
    }
    .field-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 6px;
    }
    .field-col { display: flex; flex-direction: column; gap: 3px; font-size: 11.5px; color: var(--muted); }
    .field-col select, .field-col input { width: 100%; font-size: 12px; padding: 4px 8px; }

    /* Behavior radio cards */
    .behavior-card {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding: 8px 10px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--panel);
      cursor: pointer;
    }
    .behavior-card.active {
      border-color: var(--accent);
      background: var(--accent-soft);
    }
    .behavior-card input[type="radio"] { margin-top: 2px; flex: 0 0 auto; }
    .behavior-card-title { font-size: 12.5px; font-weight: 600; color: var(--text); }
    .behavior-card-desc { font-size: 11.5px; color: var(--muted); margin-top: 1px; }

    /* Chips & list rows */
    .tag-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 8px;
      border-radius: 999px;
      background: var(--panel-2);
      border: 1px solid var(--border-strong);
      font-size: 12px;
      color: var(--text);
      max-width: 100%;
    }
    .tag-chip-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 240px; }
    .tag-chip-del {
      border: none;
      background: transparent;
      color: var(--muted);
      padding: 0 2px;
      font-size: 13px;
      line-height: 1;
    }
    .tag-chip-del:hover { color: #fca5a5; background: transparent; }
    .item-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
      padding: 7px 9px;
      border-radius: var(--radius-sm);
      background: var(--panel);
      border: 1px solid var(--border);
      font-size: 12px;
    }

    /* Utility */
    .row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .row-between { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .grow { flex: 1 1 auto; min-width: 120px; }
    .muted { color: var(--muted); font-size: 12px; }
    .pill {
      display: inline-block;
      padding: 0 5px;
      border-radius: 4px;
      background: var(--pill-bg);
      color: var(--pill-text);
      font-weight: 600;
    }
    .check-row {
      display: flex;
      align-items: center;
      gap: 7px;
      cursor: pointer;
      font-size: 12.5px;
      color: var(--text-soft);
    }
    .empty-state {
      padding: 32px 16px;
      text-align: center;
      color: var(--muted);
      border: 1px dashed var(--border);
      border-radius: var(--radius);
      background: rgba(18, 24, 33, 0.45);
    }
    kbd {
      display: inline-block;
      padding: 0 5px;
      font-size: 11px;
      font-family: ui-monospace, SFMono-Regular, monospace;
      border-radius: 4px;
      border: 1px solid var(--border-strong);
      background: var(--bg);
      color: var(--text-soft);
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-left">
      <h1>Hachimi 内部评测标注台</h1>
      <span id="overall-progress" class="status-pill progress">总进度加载中…</span>
      <span id="save-status" class="status-pill">正在加载…</span>
    </div>
    <div class="topbar-right">
      <div class="popover-anchor">
        <button id="btn-blocklist" class="danger" type="button">划词拉黑并全局替换</button>
        <div id="blocklist-popover" class="popover" hidden>
          <div class="popover-title">加入个人脱敏黑名单并全局替换</div>
          <div id="blocklist-selection-hint" class="muted">可先在页面划词，或直接输入需要全局脱敏的敏感词。</div>
          <input id="blocklist-term-input" type="text" placeholder="需拉黑的词条（必填）" autocomplete="off">
          <input id="blocklist-replacement-input" type="text" placeholder="替换为（留空自动生成安全占位词）" autocomplete="off">
          <div class="row-between">
            <button id="blocklist-cancel" class="ghost sm" type="button">取消</button>
            <button id="blocklist-submit" class="danger sm" type="button">确认全局替换</button>
          </div>
        </div>
      </div>
      <button id="btn-compile" class="primary" type="button">复检并编译评测集</button>
    </div>
  </header>

  <div class="workbench">
    <aside class="sidebar">
      <div class="sidebar-head">
        <div class="chip-row" id="filters"></div>
      </div>
      <div class="sidebar-list" id="candidate-list"></div>
    </aside>
    <main class="center-pane" id="workspace"></main>
    <section class="inspector-pane" id="inspector"></section>
  </div>

  <div id="toast-bar" class="toast" hidden></div>
  <script src="/app.js" defer></script>
</body>
</html>
`
}
