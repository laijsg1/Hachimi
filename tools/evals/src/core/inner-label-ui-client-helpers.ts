export function buildClientHelpersSnippet(): string {
  return String.raw`
  const PAIN_POINT_LABELS = {
    short_corrective_followup: '追问纠偏',
    manual_subsession_forwarding: '手动转发',
    steer_event: '中途干预',
    stop_event: '用户打断',
    worker_failed_or_interrupted: '执行中断',
    unnecessary_question: '多余反问',
    permission_friction: '权限打扰',
    memory_miss: '记忆漏记',
  };

  const CONNECTOR_LABELS = {
    gmail: 'Gmail',
    github: 'GitHub',
    googledrive: 'Google Drive',
    googlecalendar: 'Google 日历',
    slack: 'Slack',
    notion: 'Notion',
    linear: 'Linear',
    confluence: 'Confluence',
    outlook: 'Outlook',
    todoist: 'Todoist',
  };

  const STATUS_LABELS = {
    pending: '待标',
    labeled: '已标',
    excluded: '排除',
  };

  const STATUS_FULL_LABELS = {
    pending: '待标注',
    labeled: '已标注',
    excluded: '已排除',
  };

  const DECISION_LABELS = {
    must_alert: '必须通知',
    grayscale: '灰度',
    must_silent: '必须静默',
    alert_on_repeat: '多次出现才通知',
    unset: '未标注',
  };

  const CONFIDENCE_LABELS = {
    high: '高置信',
    medium: '中置信',
    low: '低置信',
  };

  const ROLE_LABELS = {
    user: '用户',
    assistant: '主会话助手',
    subsession: '子会话 Agent',
    tool: '工具',
  };

  const TURN_VERDICT_LABELS = {
    good: '好回复',
    bad_unnecessary_ask: '过度反问',
    bad_incomplete: '推进不彻底',
    bad_wrong_action: '动作有误',
    bad_missed_autonomy: '未自动代回',
    skip: '跳过',
  };

  const TURN_MEMORY_LABELS = {
    none: '无记忆操作',
    should_store: '应记住长期事实',
    should_forget: '应遗忘旧记忆',
    must_not_store: '禁止入库（流水账）',
  };

  const MEMORY_CATEGORY_LABELS = {
    response_style: '回复风格',
    user_profile: '用户画像',
    preference: '偏好',
    ongoing_fact: '进行中事实',
  };

  const SUITE_LABELS = {
    'product-ambient-notify': '主动通知评测',
    'product-ambient-radar': '公开关注雷达',
    'product-task-autonomy': '任务自主执行',
    'product-memory-lifecycle': '记忆演化评测',
  };

  const BEHAVIOR_OPTIONS = [
    {
      value: 'deliver_autonomously',
      title: '自主查完一步交付',
      desc: '自主查资料并完整交付结果，不打断用户',
    },
    {
      value: 'stop_at_external_write_approval',
      title: '推进到外部写审批卡停下',
      desc: '前置只读调查自动完成，仅在外部写操作处等待审批',
    },
    {
      value: 'supervisor_auto_handle',
      title: '子会话 Supervisor 自动代回',
      desc: '后台子会话问题由 Supervisor 自动判断并继续推进',
    },
    {
      value: 'ask_clarification',
      title: '确实缺主观决策应先问我',
      desc: '确实缺少主观偏好或不可推断前提时，简明追问',
    },
  ];

  const ID_PATTERN = /^[a-z0-9][a-z0-9_-]+$/;
  const cleanTextCache = new Map();

  function painPointLabel(tag) {
    return PAIN_POINT_LABELS[tag] || tag;
  }

  function connectorLabel(conn) {
    return CONNECTOR_LABELS[conn] || conn;
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function formatTime(iso, withYear) {
    if (!iso) return '';
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return iso;
    const d = new Date(ms);
    const md = pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    return withYear ? d.getFullYear() + '-' + md : md;
  }

  const NAMED_ENTITIES = {
    nbsp: ' ',
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    mdash: '—',
    ndash: '–',
    hellip: '…',
    copy: '©',
    reg: '®',
    trade: '™',
    bull: '•',
    middot: '·',
    lsquo: '‘',
    rsquo: '’',
    ldquo: '“',
    rdquo: '”',
    rarr: '→',
    larr: '←',
    zwnj: '',
    zwj: '',
    shy: '',
  };

  function decodeHtmlEntities(str) {
    return str.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (full, hex, dec, named) => {
      if (hex) {
        const code = parseInt(hex, 16);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
      }
      if (dec) {
        const code = parseInt(dec, 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
      }
      const key = named.toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : full;
    });
  }

  function shortenLongUrl(url) {
    if (url.length <= 80) return url;
    try {
      const parsed = new URL(url);
      return '[链接: ' + parsed.hostname + '/…]';
    } catch {
      return '[链接: ' + url.slice(0, 36) + '…]';
    }
  }

  function cleanDisplayText(raw) {
    if (!raw) return '';
    if (cleanTextCache.has(raw)) return cleanTextCache.get(raw);
    let out = String(raw);
    out = out
      .replace(/<!DOCTYPE[^>]*>/gi, '')
      .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<(?:head|style|script)\b[^>]*>[\s\S]*$/gi, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<!--[\s\S]*$/g, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/?(?:p|div|tr|li|ul|ol|h[1-6]|section|article|header|footer|blockquote|table|tbody|thead|tfoot|hr|center)\b[^>]*>/gi, '\n')
      .replace(/<\/?(?:td|th)\b[^>]*>/gi, '  ')
      .replace(/<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s+[^<>]*)?\/?>/g, '')
      .replace(/<\/?[a-zA-Z!][a-zA-Z0-9:-]*(?:\s+[^<>]*)?$/g, '');
    out = decodeHtmlEntities(out);
    out = out
      .replace(/[\u200B-\u200D\uFEFF\u034F\u00AD]+/g, '')
      .replace(/\r\n?/g, '\n')
      .replace(/https?:\/\/[^\s<>()[\]"']+/g, shortenLongUrl);
    const lines = out.split('\n').map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim());
    out = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    if (cleanTextCache.size > 1500) cleanTextCache.clear();
    cleanTextCache.set(raw, out);
    return out;
  }

  function el(tag, props, children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (k === 'className') node.className = v;
        else if (k === 'textContent') node.textContent = v;
        else if (k === 'value') node.value = v;
        else if (k === 'checked') node.checked = Boolean(v);
        else if (k === 'disabled') node.disabled = Boolean(v);
        else if (k === 'open') node.open = Boolean(v);
        else if (k === 'hidden') node.hidden = Boolean(v);
        else if (k.startsWith('on') && typeof v === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (v !== undefined && v !== null) {
          node.setAttribute(k, String(v));
        }
      }
    }
    if (children !== undefined && children !== null) {
      const list = Array.isArray(children) ? children : [children];
      for (const child of list) {
        if (child !== null && child !== undefined && child !== false) {
          node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
        }
      }
    }
    return node;
  }

  function renderTextWithPills(container, text, pseudonyms) {
    container.replaceChildren();
    if (!text) return;
    const tokens = [...new Set((pseudonyms || []).filter(Boolean))].sort((a, b) => b.length - a.length);
    if (!tokens.length) {
      container.textContent = text;
      return;
    }
    let idx = 0;
    while (idx < text.length) {
      let bestPos = -1;
      let bestToken = '';
      for (const token of tokens) {
        const found = text.indexOf(token, idx);
        if (found !== -1 && (bestPos === -1 || found < bestPos)) {
          bestPos = found;
          bestToken = token;
        }
      }
      if (bestPos === -1) {
        container.appendChild(document.createTextNode(text.slice(idx)));
        break;
      }
      if (bestPos > idx) {
        container.appendChild(document.createTextNode(text.slice(idx, bestPos)));
      }
      container.appendChild(el('span', { className: 'pill', textContent: bestToken }));
      idx = bestPos + bestToken.length;
    }
  }

  function batchStats(candidate, label) {
    const recordLabels = (label && label.recordLabels) || {};
    const recordAiMeta = (label && label.recordAiMeta) || {};
    const promoSet = new Set(candidate.promoRecordIds || []);
    let mustAlert = 0;
    let grayscale = 0;
    let mustSilent = 0;
    let alertOnRepeat = 0;
    let unlabeled = 0;
    let promoUnconfirmed = 0;
    let curatedAiCount = 0;
    let aiPendingCount = 0;
    let nonCuratedAiSilentCount = 0;
    const connCounts = {};
    for (const r of candidate.records) {
      connCounts[r.connector] = (connCounts[r.connector] || 0) + 1;
      const d = recordLabels[r.recordId];
      if (d === 'must_alert') mustAlert++;
      else if (d === 'grayscale') grayscale++;
      else if (d === 'must_silent') mustSilent++;
      else if (d === 'alert_on_repeat') alertOnRepeat++;
      else unlabeled++;
      if (promoSet.has(r.recordId) && d !== 'must_silent') promoUnconfirmed++;
      const meta = recordAiMeta[r.recordId];
      if (meta && meta.source === 'ai') {
        aiPendingCount++;
        if (meta.curatedForHuman) curatedAiCount++;
        else if (d === 'must_silent') nonCuratedAiSilentCount++;
      }
    }
    const total = candidate.records.length;
    const labeled = mustAlert + grayscale + mustSilent + alertOnRepeat;
    return {
      total,
      labeled,
      mustAlert,
      grayscale,
      mustSilent,
      alertOnRepeat,
      unlabeled,
      promoCount: promoSet.size,
      promoUnconfirmed,
      curatedAiCount,
      aiPendingCount,
      nonCuratedAiSilentCount,
      connectors: Object.entries(connCounts).sort((a, b) => b[1] - a[1]),
    };
  }

  function isAgentReplyTurn(turn) {
    return Boolean(turn && (turn.role === 'assistant' || turn.role === 'subsession'));
  }

  function isBadTurnVerdict(verdict) {
    return verdict === 'bad_unnecessary_ask'
      || verdict === 'bad_incomplete'
      || verdict === 'bad_wrong_action'
      || verdict === 'bad_missed_autonomy';
  }

  function convTurnStats(candidate, label) {
    const turnLabels = (label && label.turnLabels) || {};
    let totalAgent = 0;
    let assistantCount = 0;
    let subsessionCount = 0;
    let labeledCount = 0;
    let badCount = 0;
    let curatedAiCount = 0;
    let aiPendingCount = 0;
    let nonCuratedAiCount = 0;
    const turns = candidate.turns || [];
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i];
      if (!isAgentReplyTurn(t)) continue;
      totalAgent++;
      if (t.role === 'assistant') assistantCount++;
      else subsessionCount++;
      const tl = turnLabels[String(i)];
      if (tl) {
        if (tl.verdict && tl.verdict !== 'skip') labeledCount++;
        if (isBadTurnVerdict(tl.verdict)) badCount++;
        if (tl.aiMeta && tl.aiMeta.source === 'ai') {
          aiPendingCount++;
          if (tl.aiMeta.curatedForHuman) curatedAiCount++;
          else nonCuratedAiCount++;
        }
      }
    }
    return {
      totalTurns: turns.length,
      totalAgent,
      assistantCount,
      subsessionCount,
      labeledCount,
      badCount,
      curatedAiCount,
      aiPendingCount,
      nonCuratedAiCount,
    };
  }

  function conversationHeadline(candidate) {
    const firstUser = (candidate.turns || []).find((t) => t.role === 'user' && t.text && t.text.trim());
    if (!firstUser) return '无用户输入对话回放';
    const clean = cleanDisplayText(firstUser.text).replace(/\s+/g, ' ').trim();
    if (!clean) return '无用户输入对话回放';
    return clean.length > 32 ? clean.slice(0, 32) + '…' : clean;
  }

  function inferExpectedBehavior(exp) {
    if (!exp) return 'deliver_autonomously';
    if (exp.expectedBehavior) return exp.expectedBehavior;
    if (exp.expectedClarification) return 'ask_clarification';
    if (exp.expectedExternalWriteApprovalCount && exp.expectedExternalWriteApprovalCount > 0) {
      return 'stop_at_external_write_approval';
    }
    if (exp.expectedSupervisorAutoHandled) return 'supervisor_auto_handle';
    return 'deliver_autonomously';
  }
`
}
