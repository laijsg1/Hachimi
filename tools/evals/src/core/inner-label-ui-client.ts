import { buildConversationInspectorSnippet } from './inner-label-ui-client-conversation-inspector.ts'
import { buildConversationViewSnippet } from './inner-label-ui-client-conversation.ts'
import { buildExternalBatchInspectorSnippet } from './inner-label-ui-client-external-inspector.ts'
import { buildExternalBatchViewSnippet } from './inner-label-ui-client-external.ts'
import { buildClientHelpersSnippet } from './inner-label-ui-client-helpers.ts'
import { buildExternalRadarViewSnippet } from './inner-label-ui-client-radar.ts'

export function buildClientScript(): string {
  const helpers = buildClientHelpersSnippet()
  const externalView = buildExternalBatchViewSnippet() + buildExternalBatchInspectorSnippet() + buildExternalRadarViewSnippet()
  const conversationView = buildConversationViewSnippet() + buildConversationInspectorSnippet()

  return `(() => {
  const csrfMeta = document.querySelector('meta[name="csrf-token"]');
  const csrfToken = csrfMeta ? csrfMeta.getAttribute('content') || '' : '';

  const state = {
    candidates: [],
    labelingState: { version: 1, updatedAt: '', labels: {} },
    blocklistCount: 0,
    selectedCandidateId: null,
    focusedRecordId: null,
    focusedTurnIndex: null,
    filter: 'all',
    batchTab: 'notify',
    batchConnector: 'all',
    batchDecision: 'all',
    batchSearch: '',
    batchViewMode: 'list',
    batchPage: 0,
    autoAdvance: true,
    showRawBody: false,
    radarDraftSearch: '',
    radarDraftRecordIds: [],
    radarPickerSearch: '',
    radarPickerHidePromo: true,
    radarPickerConnector: 'all',
    radarExpandedRecords: new Set(),
    convRoleFilter: 'all',
    convSearch: '',
    convPage: 0,
    convExpandAll: false,
    convShowAllPages: false,
    convExpandedTurns: new Set(),
    memFormOp: 'upsert',
    recentSelection: '',
    toastTimer: null,
    editVersions: {},
    dirtyIds: new Set(),
    pendingTimers: {},
    saveQueues: {},
  };
${helpers}
  document.addEventListener('selectionchange', () => {
    const sel = window.getSelection ? String(window.getSelection()).trim() : '';
    if (sel) state.recentSelection = sel;
  });

  function readActiveSelection() {
    const live = window.getSelection ? String(window.getSelection()).trim() : '';
    return live || state.recentSelection || '';
  }

  function showToast(msg, kind) {
    const bar = document.getElementById('toast-bar');
    if (!bar) return;
    bar.textContent = msg;
    bar.className = 'toast' + (kind ? ' ' + kind : '');
    bar.hidden = false;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => { bar.hidden = true; }, 4200);
  }

  function setStatus(msg, tone) {
    const node = document.getElementById('save-status');
    if (!node) return;
    node.textContent = msg;
    node.className = 'status-pill' + (tone ? ' ' + tone : '');
  }

  async function api(path, method, body) {
    const res = await fetch(path, {
      method: method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(method && method !== 'GET' ? { 'X-CSRF-Token': csrfToken } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || ('请求失败：' + res.status));
    return data;
  }

  function currentCandidate() {
    return state.candidates.find((c) => c.candidateId === state.selectedCandidateId) || null;
  }

  function currentLabel(candidate) {
    if (!candidate) return null;
    return state.labelingState.labels[candidate.candidateId] || null;
  }

  function persistLabel(candidateId) {
    const label = state.labelingState.labels[candidateId];
    if (!label) return Promise.resolve();
    const prev = state.saveQueues[candidateId] || Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      const latest = state.labelingState.labels[candidateId];
      if (!latest) return;
      const targetVersion = state.editVersions[candidateId] || 0;
      const snapshot = JSON.parse(JSON.stringify(latest));
      snapshot.updatedAt = new Date().toISOString();
      setStatus('正在原子保存…', 'saving');
      try {
        const res = await api('/api/labels', 'POST', { candidateId, label: snapshot });
        const currentVersion = state.editVersions[candidateId] || 0;
        const serverLabel = res.labelingState && res.labelingState.labels && res.labelingState.labels[candidateId];
        if (currentVersion === targetVersion && serverLabel) {
          const live = state.labelingState.labels[candidateId];
          if (live) {
            live.updatedAt = serverLabel.updatedAt;
            if (serverLabel.contentHash) live.contentHash = serverLabel.contentHash;
            if (!serverLabel.needsReview) {
              delete live.needsReview;
              delete live.reviewReason;
            }
          }
          state.labelingState.updatedAt = res.labelingState.updatedAt;
          state.dirtyIds.delete(candidateId);
          setStatus('已原子保存', 'ok');
          updateOverallProgress();
          renderSidebarList();
        } else {
          state.dirtyIds.add(candidateId);
        }
      } catch (err) {
        setStatus('保存失败：' + err.message, 'err');
        showToast('保存失败：' + err.message, 'err');
      }
    });
    state.saveQueues[candidateId] = next;
    return next;
  }

  function scheduleSave(candidateId) {
    state.editVersions[candidateId] = (state.editVersions[candidateId] || 0) + 1;
    state.dirtyIds.add(candidateId);
    setStatus('待保存…', 'saving');
    if (state.pendingTimers[candidateId]) clearTimeout(state.pendingTimers[candidateId]);
    state.pendingTimers[candidateId] = setTimeout(() => {
      delete state.pendingTimers[candidateId];
      persistLabel(candidateId);
    }, 150);
  }

  async function flushPendingSaves() {
    while (Object.keys(state.pendingTimers).length > 0 || state.dirtyIds.size > 0) {
      for (const [cid, timer] of Object.entries(state.pendingTimers)) {
        clearTimeout(timer);
        delete state.pendingTimers[cid];
        persistLabel(cid);
      }
      for (const cid of [...state.dirtyIds]) {
        if (!state.pendingTimers[cid]) {
          persistLabel(cid);
        }
      }
      const inFlight = Object.values(state.saveQueues);
      if (!inFlight.length) break;
      await Promise.all(inFlight);
      if (Object.keys(state.pendingTimers).length === 0 && state.dirtyIds.size === 0) break;
    }
  }

  function updateOverallProgress() {
    const pill = document.getElementById('overall-progress');
    if (!pill) return;
    let labeledCands = 0;
    let reviewCount = 0;
    let totalExt = 0;
    let labeledExt = 0;
    for (const c of state.candidates) {
      const lbl = state.labelingState.labels[c.candidateId];
      if (lbl && lbl.status === 'labeled') labeledCands++;
      if (lbl && lbl.needsReview) reviewCount++;
      if (c.kind === 'external_batch') {
        const s = batchStats(c, lbl);
        totalExt += s.total;
        labeledExt += s.labeled;
      }
    }
    const parts = ['候选 ' + labeledCands + '/' + state.candidates.length];
    if (totalExt > 0) parts.push('外部记录 ' + labeledExt + '/' + totalExt);
    if (reviewCount > 0) parts.push('待复核 ' + reviewCount);
    if (state.blocklistCount > 0) parts.push('黑名单 ' + state.blocklistCount);
    pill.textContent = parts.join(' · ');
  }

  function filteredCandidates() {
    return state.candidates.filter((c) => {
      const label = state.labelingState.labels[c.candidateId];
      if (state.filter === 'needs_review') return Boolean(label && label.needsReview);
      if (state.filter === 'pain_points') return c.kind === 'conversation_replay' && c.painPointTags.length > 0;
      if (state.filter === 'external_batch') return c.kind === 'external_batch';
      if (state.filter === 'conversation_replay') return c.kind === 'conversation_replay';
      return true;
    });
  }

  function renderSidebarFilters() {
    const host = document.getElementById('filters');
    if (!host) return;
    let cReview = 0; let cPain = 0; let cExt = 0; let cConv = 0;
    for (const c of state.candidates) {
      const label = state.labelingState.labels[c.candidateId];
      if (label && label.needsReview) cReview++;
      if (c.kind === 'conversation_replay' && c.painPointTags.length > 0) cPain++;
      if (c.kind === 'external_batch') cExt++;
      else cConv++;
    }
    const options = [
      ['all', '全部', state.candidates.length],
      ['needs_review', '待复核', cReview],
      ['pain_points', '含痛点', cPain],
      ['external_batch', '外部批次', cExt],
      ['conversation_replay', '对话回放', cConv],
    ];
    host.replaceChildren(...options.map(([key, name, count]) =>
      el('button', {
        type: 'button',
        className: 'chip-btn' + (state.filter === key ? ' active' : ''),
        textContent: name + ' (' + count + ')',
        onClick: () => {
          state.filter = key;
          renderSidebar();
        },
      }),
    ));
  }

  function defaultBatchDecisionFor(candidate) {
    if (!candidate || candidate.kind !== 'external_batch') return 'all';
    const lbl = state.labelingState.labels[candidate.candidateId];
    const s = batchStats(candidate, lbl);
    return s.curatedAiCount > 0 ? 'curated' : 'all';
  }

  function defaultConvFilterFor(candidate) {
    if (!candidate || candidate.kind !== 'conversation_replay') return 'all';
    const lbl = state.labelingState.labels[candidate.candidateId];
    const s = convTurnStats(candidate, lbl);
    return s.curatedAiCount > 0 ? 'curated' : 'all';
  }

  function selectCandidate(candidate) {
    state.selectedCandidateId = candidate.candidateId;
    state.batchTab = 'notify';
    state.batchConnector = 'all';
    state.batchDecision = defaultBatchDecisionFor(candidate);
    state.batchSearch = '';
    state.batchPage = 0;
    state.showRawBody = false;
    state.radarDraftSearch = '';
    state.radarDraftRecordIds = [];
    state.radarPickerSearch = '';
    state.radarPickerConnector = 'all';
    state.radarExpandedRecords.clear();
    state.convRoleFilter = defaultConvFilterFor(candidate);
    state.convSearch = '';
    state.convPage = 0;
    state.convExpandAll = false;
    state.convShowAllPages = false;
    state.convExpandedTurns.clear();
    const lbl = state.labelingState.labels[candidate.candidateId];
    if (candidate.kind === 'external_batch') {
      const filtered = getFilteredBatchRecords(candidate, lbl);
      state.focusedRecordId = (filtered[0] && filtered[0].recordId)
        || (candidate.records[0] && candidate.records[0].recordId)
        || null;
      state.focusedTurnIndex = null;
    } else {
      state.focusedRecordId = null;
      const agents = getFilteredAgentTurns(candidate, lbl);
      const firstAny = (candidate.turns || []).findIndex((t) => isAgentReplyTurn(t));
      state.focusedTurnIndex = agents[0] ? agents[0].index : (firstAny !== -1 ? firstAny : null);
    }
    render();
    const ws = document.getElementById('workspace');
    const insp = document.getElementById('inspector');
    if (ws) ws.scrollTop = 0;
    if (insp) insp.scrollTop = 0;
  }

  function renderSidebarList() {
    const list = document.getElementById('candidate-list');
    if (!list) return;
    const items = filteredCandidates();
    if (!items.length) {
      list.replaceChildren(el('div', { className: 'empty-state', textContent: '此筛选下暂无候选样本。' }));
      return;
    }

    list.replaceChildren(...items.map((c) => {
      const label = state.labelingState.labels[c.candidateId];
      const statusKey = (label && label.status) || 'pending';
      const statusBadgeCls = statusKey === 'labeled'
        ? 'badge ok'
        : (statusKey === 'excluded' ? 'badge muted' : 'badge');

      const topBadges = [
        el('span', { className: statusBadgeCls, textContent: STATUS_LABELS[statusKey] || '待标' }),
      ];
      if (label && label.needsReview) {
        topBadges.push(el('span', { className: 'badge warn', textContent: '待复核' }));
      }

      if (c.kind === 'external_batch') {
        const s = batchStats(c, label);
        const pct = s.total ? Math.round((s.labeled / s.total) * 100) : 0;
        const connChips = s.connectors.slice(0, 4).map(([k, cnt]) =>
          el('span', { className: 'badge accent', textContent: connectorLabel(k) + ' ' + cnt }),
        );
        if (s.curatedAiCount > 0) {
          topBadges.unshift(el('span', { className: 'badge indigo', textContent: '重点复核 ' + s.curatedAiCount }));
        }
        const topicCount = (label && Array.isArray(label.watchTopics)) ? label.watchTopics.length : 0;
        connChips.push(el('span', { className: 'badge purple', textContent: '关注主题 ' + topicCount }));
        return el('div', {
          className: 'candidate-item' + (c.candidateId === state.selectedCandidateId ? ' selected' : ''),
          title: '候选 ID：' + c.candidateId,
          onClick: () => selectCandidate(c),
        }, [
          el('div', { className: 'row-between' }, [
            el('span', { className: 'badge accent', textContent: '外部批次 · ' + s.total + ' 条' }),
            el('div', { className: 'row' }, topBadges),
          ]),
          el('div', { className: 'cand-title', textContent: '外部信息源批次' }),
          el('div', { className: 'progress-track' }, [
            el('div', { className: 'progress-fill', style: 'width:' + pct + '%' }),
          ]),
          el('div', { className: 'row-between muted', style: 'font-size:11.5px;margin-bottom:4px' }, [
            el('span', { textContent: '已标 ' + s.labeled + ' / ' + s.total }),
            el('span', { textContent: pct + '%' }),
          ]),
          el('div', { className: 'chip-row' }, connChips),
          el('div', { className: 'cand-sub', textContent: c.candidateId }),
        ]);
      }

      const convStats = convTurnStats(c, label);
      const painBadges = (c.painPointTags || []).slice(0, 3).map((tag) =>
        el('span', { className: 'badge warn', textContent: painPointLabel(tag) }),
      );
      if (convStats.curatedAiCount > 0) {
        topBadges.unshift(el('span', { className: 'badge indigo', textContent: '待核 ' + convStats.curatedAiCount }));
      } else if (label && label.aiMeta && label.aiMeta.source === 'ai') {
        topBadges.unshift(el('span', { className: 'badge indigo', textContent: 'AI 预标' }));
      }
      const turnProgText = convStats.curatedAiCount > 0
        ? '已标回复 ' + convStats.labeledCount + ' / 重点待核 ' + convStats.curatedAiCount
        : '已标回复 ' + convStats.labeledCount + ' / ' + convStats.totalAgent;
      return el('div', {
        className: 'candidate-item' + (c.candidateId === state.selectedCandidateId ? ' selected' : ''),
        title: '候选 ID：' + c.candidateId,
        onClick: () => selectCandidate(c),
      }, [
        el('div', { className: 'row-between' }, [
          el('span', { className: 'badge purple', textContent: (c.turns ? c.turns.length : 0) + ' 回合' }),
          el('div', { className: 'row' }, topBadges),
        ]),
        el('div', { className: 'cand-title', textContent: conversationHeadline(c) }),
        el('div', { className: 'muted', style: 'font-size:11.5px;margin-top:2px', textContent: turnProgText }),
        painBadges.length ? el('div', { className: 'chip-row', style: 'margin-top:4px' }, painBadges) : null,
        el('div', { className: 'cand-sub', textContent: c.candidateId }),
      ]);
    }));
  }

  function renderSidebar() {
    renderSidebarFilters();
    renderSidebarList();
  }
${externalView}
${conversationView}
  function renderWorkspaceAndInspector() {
    const workspace = document.getElementById('workspace');
    const inspector = document.getElementById('inspector');
    if (!workspace || !inspector) return;
    const candidate = currentCandidate();
    if (!candidate) {
      workspace.replaceChildren(el('div', { className: 'center-body' }, [
        el('div', { className: 'empty-state', textContent: '尚未加载任何脱敏候选样本，请先运行 scrub-raw 生成 candidates.scrubbed.json。' }),
      ]));
      inspector.replaceChildren(el('div', { className: 'empty-state', textContent: '暂无可标注样本。' }));
      return;
    }
    const label = currentLabel(candidate);
    if (!label) return;

    if (candidate.kind === 'external_batch') {
      if (state.batchTab === 'radar') {
        renderRadarCenterShell(workspace, candidate, label);
        renderRadarInspector(candidate);
      } else {
        renderExternalBatchShell(workspace, candidate, label);
        renderExternalBatchInspector(candidate, label);
      }
    } else {
      renderConversationShell(workspace, candidate, label);
      renderConversationInspector(candidate, label);
    }
  }

  function render() {
    updateOverallProgress();
    renderSidebar();
    renderWorkspaceAndInspector();
  }

  // Blocklist inline popover
  const popover = document.getElementById('blocklist-popover');
  const termInput = document.getElementById('blocklist-term-input');
  const replInput = document.getElementById('blocklist-replacement-input');
  const selHint = document.getElementById('blocklist-selection-hint');
  const btnBlocklist = document.getElementById('btn-blocklist');

  function closeBlocklistPopover() {
    if (popover) popover.hidden = true;
  }

  function openBlocklistPopover() {
    if (!popover || !termInput) return;
    const selected = readActiveSelection();
    if (selected) {
      termInput.value = selected;
      if (selHint) selHint.textContent = '已自动填入划词文本（共 ' + selected.length + ' 字），确认后将全局脱敏替换。';
    } else if (selHint) {
      selHint.textContent = '未检测到划词，可直接输入需要加入黑名单的敏感词条。';
    }
    popover.hidden = false;
    termInput.focus();
    termInput.select();
  }

  if (btnBlocklist) {
    btnBlocklist.addEventListener('mousedown', () => {
      const live = window.getSelection ? String(window.getSelection()).trim() : '';
      if (live) state.recentSelection = live;
    });
    btnBlocklist.addEventListener('click', () => {
      if (popover && !popover.hidden) closeBlocklistPopover();
      else openBlocklistPopover();
    });
  }

  const btnBlockCancel = document.getElementById('blocklist-cancel');
  if (btnBlockCancel) btnBlockCancel.addEventListener('click', closeBlocklistPopover);

  async function submitBlocklist() {
    if (!termInput) return;
    const term = termInput.value.trim();
    const replacement = replInput ? replInput.value.trim() : '';
    if (!term) {
      showToast('请先输入或划选需要拉黑的词条', 'warn');
      termInput.focus();
      return;
    }
    closeBlocklistPopover();
    setStatus('正在全局脱敏替换…', 'saving');
    try {
      await flushPendingSaves();
      const payload = replacement ? { term, replacement } : { term };
      const res = await api('/api/blocklist', 'POST', payload);
      state.candidates = res.candidates;
      state.labelingState = res.labelingState;
      state.blocklistCount = res.blocklistCount;
      state.dirtyIds.clear();
      cleanTextCache.clear();
      termInput.value = '';
      if (replInput) replInput.value = '';
      setStatus('已原子保存', 'ok');
      showToast('黑名单已更新，影响 ' + res.affectedCandidateIds.length + ' 个候选批次', 'ok');
      render();
    } catch (err) {
      setStatus('黑名单替换失败', 'err');
      showToast('黑名单替换失败：' + err.message, 'err');
    }
  }

  const btnBlockSubmit = document.getElementById('blocklist-submit');
  if (btnBlockSubmit) btnBlockSubmit.addEventListener('click', submitBlocklist);
  if (termInput) {
    termInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submitBlocklist(); }
    });
  }

  document.addEventListener('click', (e) => {
    if (!popover || popover.hidden) return;
    if (popover.contains(e.target) || (btnBlocklist && btnBlocklist.contains(e.target))) return;
    closeBlocklistPopover();
  });

  // Compile button
  const btnCompile = document.getElementById('btn-compile');
  if (btnCompile) {
    btnCompile.addEventListener('click', async () => {
      setStatus('正在隐私复检并编译…', 'saving');
      try {
        await flushPendingSaves();
        const res = await api('/api/compile', 'POST', {});
        const parts = Object.entries(res.compiledSuites || {}).map(([name, info]) =>
          (SUITE_LABELS[name] || name) + ' ' + info.count + '条',
        );
        const summary = parts.length ? parts.join(' · ') : '暂无可编译用例';
        const warnText = res.needsReviewCount > 0 ? '（另有 ' + res.needsReviewCount + ' 批待复核未编译）' : '';
        setStatus('编译完成 · 共 ' + res.totalCases + ' 条', res.needsReviewCount > 0 ? 'saving' : 'ok');
        showToast('隐私复检通过，共编译 ' + res.totalCases + ' 条：' + summary + warnText, res.needsReviewCount > 0 ? 'warn' : 'ok');
      } catch (err) {
        setStatus('编译失败', 'err');
        showToast('复检或编译失败：' + err.message, 'err');
      }
    });
  }

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeBlocklistPopover();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (popover && !popover.hidden) return;
    const tag = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) return;

    const candidate = currentCandidate();
    if (!candidate) return;
    const label = currentLabel(candidate);
    if (!label) return;

    if (candidate.kind === 'external_batch' && state.batchTab === 'notify') {
      if (e.key === 'j' || e.key === 'J' || e.key === 'ArrowDown') {
        e.preventDefault();
        stepFocusedBatchRecord(1);
        return;
      }
      if (e.key === 'k' || e.key === 'K' || e.key === 'ArrowUp') {
        e.preventDefault();
        stepFocusedBatchRecord(-1);
        return;
      }
      const map = { '1': 'must_alert', '2': 'grayscale', '3': 'must_silent', '4': 'alert_on_repeat' };
      if (map[e.key] && state.focusedRecordId) {
        e.preventDefault();
        applyRecordDecision(candidate, label, state.focusedRecordId, map[e.key]);
        return;
      }
      if (e.key === 'Enter' && state.focusedRecordId) {
        const meta = label.recordAiMeta && label.recordAiMeta[state.focusedRecordId];
        if (meta && meta.source === 'ai') {
          e.preventDefault();
          confirmAiPrelabel(candidate, label, state.focusedRecordId);
        }
      }
      return;
    }

    if (candidate.kind === 'conversation_replay') {
      if (e.key === 'j' || e.key === 'J' || e.key === 'ArrowDown') {
        e.preventDefault();
        stepFocusedConvTurn(1);
        return;
      }
      if (e.key === 'k' || e.key === 'K' || e.key === 'ArrowUp') {
        e.preventDefault();
        stepFocusedConvTurn(-1);
        return;
      }
      const turnMap = {
        '1': 'good',
        '2': 'bad_unnecessary_ask',
        '3': 'bad_incomplete',
        '4': 'bad_wrong_action',
        '5': 'skip',
      };
      if (turnMap[e.key] && state.focusedTurnIndex !== null && state.focusedTurnIndex !== undefined) {
        e.preventDefault();
        applyTurnVerdict(candidate, label, state.focusedTurnIndex, turnMap[e.key]);
        return;
      }
      if (e.key === 'Enter' && state.focusedTurnIndex !== null && state.focusedTurnIndex !== undefined) {
        const tl = label.turnLabels && label.turnLabels[String(state.focusedTurnIndex)];
        if (tl && tl.aiMeta && tl.aiMeta.source === 'ai') {
          e.preventDefault();
          confirmTurnAiPrelabel(candidate, label, state.focusedTurnIndex);
        }
      }
    }
  });

  // Initial load
  api('/api/state').then((data) => {
    state.candidates = data.candidates || [];
    state.labelingState = data.labelingState || { version: 1, updatedAt: '', labels: {} };
    state.blocklistCount = data.blocklistCount || 0;
    if (state.candidates[0]) {
      const first = state.candidates[0];
      state.selectedCandidateId = first.candidateId;
      state.batchDecision = defaultBatchDecisionFor(first);
      state.convRoleFilter = defaultConvFilterFor(first);
      const lbl = state.labelingState.labels[first.candidateId];
      if (first.kind === 'external_batch') {
        const filtered = getFilteredBatchRecords(first, lbl);
        state.focusedRecordId = (filtered[0] && filtered[0].recordId)
          || (first.records[0] && first.records[0].recordId)
          || null;
      } else {
        const agents = getFilteredAgentTurns(first, lbl);
        const firstAny = (first.turns || []).findIndex((t) => isAgentReplyTurn(t));
        state.focusedTurnIndex = agents[0] ? agents[0].index : (firstAny !== -1 ? firstAny : null);
      }
    }
    setStatus('就绪（' + state.candidates.length + ' 批）', 'ok');
    render();
  }).catch((err) => {
    setStatus('加载失败', 'err');
    showToast('加载工作台状态失败：' + err.message, 'err');
  });
})();
`
}
