export function buildExternalRadarViewSnippet(): string {
  return String.raw`
  function renderBatchModeTabs(candidate, label) {
    const liveLabel = currentLabel(candidate) || label;
    const host = document.getElementById('batch-mode-tabs');
    if (!host) return;
    const topicCount = (liveLabel && Array.isArray(liveLabel.watchTopics)) ? liveLabel.watchTopics.length : 0;
    const recordCount = candidate.records ? candidate.records.length : 0;
    host.replaceChildren(
      el('button', {
        type: 'button',
        className: 'mode-tab' + (state.batchTab === 'notify' ? ' active' : ''),
        textContent: '📬 通知判断标注 (' + recordCount + ')',
        onClick: () => {
          if (state.batchTab === 'notify') return;
          state.batchTab = 'notify';
          renderWorkspaceAndInspector();
          const ws = document.getElementById('workspace');
          if (ws) ws.scrollTop = 0;
        },
      }),
      el('button', {
        type: 'button',
        className: 'mode-tab' + (state.batchTab === 'radar' ? ' active' : ''),
        textContent: '📡 关注点提取标注 (' + topicCount + ' 项)',
        onClick: () => {
          if (state.batchTab === 'radar') return;
          state.batchTab = 'radar';
          renderWorkspaceAndInspector();
          const ws = document.getElementById('workspace');
          if (ws) ws.scrollTop = 0;
        },
      }),
    );
  }

  function renderRadarDraftSelector(candidate) {
    const listHost = document.getElementById('radar-draft-rec-list');
    const chipsHost = document.getElementById('radar-draft-rec-chips');
    const byId = new Map(candidate.records.map((r) => [r.recordId, r]));

    if (chipsHost) {
      if (!state.radarDraftRecordIds.length) {
        chipsHost.replaceChildren(el('span', { className: 'muted', textContent: '尚未勾选关联源记录（至少选择 1 条，或在右侧速查区点击「+ 提取为关注主题」）' }));
      } else {
        chipsHost.replaceChildren(...state.radarDraftRecordIds.map((rid) => {
          const rec = byId.get(rid);
          const title = rec ? ('[' + connectorLabel(rec.connector) + '] ' + (cleanDisplayText(rec.subject) || '(无主题)')) : rid;
          return el('span', { className: 'tag-chip' }, [
            el('span', { className: 'tag-chip-text', textContent: title, title }),
            el('button', {
              type: 'button',
              className: 'tag-chip-del',
              textContent: '×',
              title: '取消关联',
              onClick: () => {
                state.radarDraftRecordIds = state.radarDraftRecordIds.filter((id) => id !== rid);
                renderRadarDraftSelector(candidate);
              },
            }),
          ]);
        }));
      }
    }

    if (!listHost) return;
    const q = (state.radarDraftSearch || '').trim().toLowerCase();
    const promoSet = new Set(candidate.promoRecordIds || []);
    const matched = candidate.records.filter((r) => {
      if (!q && promoSet.has(r.recordId)) return false;
      if (!q) return true;
      const hay = ((r.subject || '') + ' ' + (r.sender || '') + ' ' + (r.repository || '') + ' ' + cleanDisplayText(r.body)).toLowerCase();
      return hay.includes(q);
    }).slice(0, 40);

    if (!matched.length) {
      listHost.replaceChildren(el('div', { className: 'muted', textContent: '无匹配源记录。' }));
      return;
    }

    listHost.replaceChildren(...matched.map((r) => {
      const checked = state.radarDraftRecordIds.includes(r.recordId);
      return el('label', { className: 'check-row', style: 'font-size:12px' }, [
        el('input', {
          type: 'checkbox',
          checked,
          onChange: (e) => {
            if (e.target.checked) {
              if (!state.radarDraftRecordIds.includes(r.recordId)) state.radarDraftRecordIds.push(r.recordId);
            } else {
              state.radarDraftRecordIds = state.radarDraftRecordIds.filter((id) => id !== r.recordId);
            }
            renderRadarDraftSelector(candidate);
          },
        }),
        el('span', { className: 'badge accent', textContent: connectorLabel(r.connector) }),
        el('span', {
          style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap',
          textContent: cleanDisplayText(r.subject) || '(无主题)',
          title: cleanDisplayText(r.subject) || '',
        }),
      ]);
    }));
  }

  function renderRadarTopicsBody(candidate) {
    const liveLabel = currentLabel(candidate);
    const body = document.getElementById('radar-topics-body');
    if (!body || !liveLabel) return;
    body.replaceChildren();

    const topics = liveLabel.watchTopics || [];
    const byId = new Map(candidate.records.map((r) => [r.recordId, r]));

    if (!topics.length) {
      body.appendChild(el('div', {
        className: 'empty-state',
        textContent: '当前批次暂无公开关注主题。可在上方表单手动添加，或在右侧外部源速查区点击任意记录的「+ 提取为关注主题」。',
      }));
      return;
    }

    for (let idx = 0; idx < topics.length; idx++) {
      const wt = topics[idx];
      const isReject = wt.approvalAction === 'reject';
      const isAi = wt.source === 'ai';

      const topicInput = el('input', {
        type: 'text',
        className: 'radar-topic-input',
        value: wt.topic || '',
        placeholder: '主题名称',
        onInput: (e) => {
          const cur = currentLabel(candidate);
          if (!cur || !cur.watchTopics[idx]) return;
          const v = e.target.value.trim();
          if (!v) return;
          cur.watchTopics[idx].topic = v;
          cur.watchTopics[idx].source = 'human';
          cur.status = 'labeled';
          scheduleSave(candidate.candidateId);
        },
      });

      const setAction = (nextAction) => {
        const cur = currentLabel(candidate);
        if (!cur || !cur.watchTopics[idx]) return;
        cur.watchTopics[idx].approvalAction = nextAction;
        cur.watchTopics[idx].source = 'human';
        cur.status = 'labeled';
        scheduleSave(candidate.candidateId);
        updateOverallProgress();
        renderSidebarList();
        renderBatchModeTabs(candidate, cur);
        renderRadarTopicsBody(candidate);
        renderRadarInspectorSummary(candidate);
      };

      const confirmTopic = () => {
        const cur = currentLabel(candidate);
        if (!cur || !cur.watchTopics[idx]) return;
        cur.watchTopics[idx].source = 'human';
        cur.status = 'labeled';
        scheduleSave(candidate.candidateId);
        updateOverallProgress();
        renderSidebarList();
        renderRadarTopicsBody(candidate);
        renderRadarInspectorSummary(candidate);
        showToast('已标记「' + cur.watchTopics[idx].topic + '」为人工已确认', 'ok');
      };

      const deleteTopic = () => {
        const cur = currentLabel(candidate);
        if (!cur || !cur.watchTopics[idx]) return;
        const removed = cur.watchTopics.splice(idx, 1)[0];
        scheduleSave(candidate.candidateId);
        updateOverallProgress();
        renderSidebarList();
        renderBatchModeTabs(candidate, cur);
        renderRadarTopicsBody(candidate);
        renderRadarInspectorSummary(candidate);
        showToast('已删除关注主题「' + (removed ? removed.topic : '') + '」', 'warn');
      };

      // Evidence section
      const evInput = el('input', {
        type: 'text',
        className: 'grow',
        placeholder: '补充一条证据摘录…',
      });
      const addEv = () => {
        const cur = currentLabel(candidate);
        if (!cur || !cur.watchTopics[idx]) return;
        const text = evInput.value.trim();
        if (!text) return;
        cur.watchTopics[idx].evidence.push(text);
        cur.watchTopics[idx].source = 'human';
        cur.status = 'labeled';
        scheduleSave(candidate.candidateId);
        renderRadarTopicsBody(candidate);
      };

      const evidenceNodes = (wt.evidence || []).map((ev, evIdx) =>
        el('div', { className: 'item-row' }, [
          el('input', {
            type: 'text',
            className: 'grow',
            value: ev,
            style: 'border:none;background:transparent;padding:0;font-size:12px',
            onInput: (e) => {
              const cur = currentLabel(candidate);
              if (!cur || !cur.watchTopics[idx]) return;
              const v = e.target.value.trim();
              if (!v) return;
              cur.watchTopics[idx].evidence[evIdx] = v;
              cur.watchTopics[idx].source = 'human';
              scheduleSave(candidate.candidateId);
            },
          }),
          (wt.evidence || []).length > 1
            ? el('button', {
              type: 'button',
              className: 'tag-chip-del',
              textContent: '×',
              title: '移除此条证据',
              onClick: () => {
                const cur = currentLabel(candidate);
                if (!cur || !cur.watchTopics[idx] || cur.watchTopics[idx].evidence.length <= 1) return;
                cur.watchTopics[idx].evidence.splice(evIdx, 1);
                cur.watchTopics[idx].source = 'human';
                scheduleSave(candidate.candidateId);
                renderRadarTopicsBody(candidate);
              },
            })
            : null,
        ]),
      );

      // Linked source records preview
      const linkedCards = (wt.records || []).map((rid) => {
        const rec = byId.get(rid);
        const expandKey = idx + ':' + rid;
        const isExpanded = state.radarExpandedRecords.has(expandKey);
        if (!rec) {
          return el('div', { className: 'linked-rec-card' }, [
            el('span', { className: 'muted', textContent: '源记录 ID：' + rid + '（未在当前批次中找到）' }),
          ]);
        }
        const subjNode = el('strong', { style: 'font-size:12.5px' });
        renderTextWithPills(subjNode, cleanDisplayText(rec.subject) || '(无主题)', candidate.pseudonyms);
        const snippetNode = el('div', { className: 'linked-rec-snippet' + (isExpanded ? '' : ' clamped') });
        renderTextWithPills(snippetNode, cleanDisplayText(rec.body) || '(空正文)', candidate.pseudonyms);

        return el('div', {
          className: 'linked-rec-card',
          onClick: () => {
            if (isExpanded) state.radarExpandedRecords.delete(expandKey);
            else state.radarExpandedRecords.add(expandKey);
            renderRadarTopicsBody(candidate);
          },
        }, [
          el('div', { className: 'row-between' }, [
            el('div', { className: 'row' }, [
              el('span', { className: 'badge accent', textContent: connectorLabel(rec.connector) }),
              subjNode,
            ]),
            el('div', { className: 'row' }, [
              el('span', { className: 'muted', textContent: formatTime(rec.recordedAt, false) }),
              el('span', { className: 'muted', textContent: isExpanded ? '收起' : '展开详情' }),
              (wt.records || []).length > 1
                ? el('button', {
                  type: 'button',
                  className: 'tag-chip-del',
                  textContent: '×',
                  title: '取消关联该源记录',
                  onClick: (e) => {
                    e.stopPropagation();
                    const cur = currentLabel(candidate);
                    if (!cur || !cur.watchTopics[idx] || cur.watchTopics[idx].records.length <= 1) return;
                    cur.watchTopics[idx].records = cur.watchTopics[idx].records.filter((x) => x !== rid);
                    cur.watchTopics[idx].source = 'human';
                    scheduleSave(candidate.candidateId);
                    renderRadarTopicsBody(candidate);
                    renderRadarInspectorSummary(candidate);
                  },
                })
                : null,
            ]),
          ]),
          rec.sender || rec.repository
            ? el('div', { className: 'muted', style: 'font-size:11.5px', textContent: [rec.sender ? '发件人：' + rec.sender : '', rec.repository ? '仓库：' + rec.repository : ''].filter(Boolean).join(' · ') })
            : null,
          snippetNode,
        ]);
      });

      body.appendChild(el('div', { className: 'radar-card' + (isReject ? ' rejected' : '') }, [
        el('div', { className: 'row-between' }, [
          el('div', { className: 'row', style: 'flex:1 1 auto' }, [
            el('span', { className: isAi ? 'badge indigo' : 'badge ok', textContent: isAi ? 'AI 预提' : '人工已确认' }),
            topicInput,
          ]),
          el('div', { className: 'row' }, [
            el('button', {
              type: 'button',
              className: 'dec-btn must_silent' + (!isReject ? ' active' : ''),
              textContent: '✓ 应该追踪',
              onClick: () => setAction('approve'),
            }),
            el('button', {
              type: 'button',
              className: 'dec-btn grayscale' + (isReject ? ' active' : ''),
              textContent: '✗ 不应建项',
              onClick: () => setAction('reject'),
            }),
            isAi
              ? el('button', {
                type: 'button',
                className: 'xs confirm-ai',
                textContent: '一键标记人工已确认',
                onClick: confirmTopic,
              })
              : null,
            el('button', {
              type: 'button',
              className: 'xs danger',
              textContent: '删除',
              onClick: deleteTopic,
            }),
          ]),
        ]),
        wt.reason
          ? el('div', { className: 'ai-callout' + (isAi ? '' : ' human') }, [
            el('div', { style: 'color:var(--text-soft)', textContent: '提取理由：' + wt.reason }),
          ])
          : null,
        el('div', { className: 'muted', style: 'font-weight:600', textContent: '证据摘录 (' + (wt.evidence || []).length + ')' }),
        ...evidenceNodes,
        el('div', { className: 'row' }, [
          evInput,
          el('button', { type: 'button', className: 'xs', textContent: '添加证据', onClick: addEv }),
        ]),
        el('div', { className: 'muted', style: 'font-weight:600', textContent: '关联源记录 (' + (wt.records || []).length + ' 条，点击展开原文验证)' }),
        ...linkedCards,
      ]));
    }
  }

  function renderRadarCenterShell(workspace, candidate, label) {
    workspace.replaceChildren();
    const sticky = el('div', { className: 'center-sticky' }, [
      el('div', { className: 'mode-tabs', id: 'batch-mode-tabs' }),
      el('div', { id: 'batch-review-slot' }),
      el('div', {
        className: 'radar-intro',
        textContent: '核对 AI 从这批外部源中提取的长期公开关注主题：哪些应该持续追踪（应该追踪）、哪些太琐碎/私密/不应建项（不应建项或删除），也可以手动补充遗漏的关注主题。',
      }),
    ]);

    const topicNameInput = el('input', {
      id: 'radar-new-topic-input',
      type: 'text',
      className: 'grow',
      placeholder: '主题名称（例如：Agent 记忆压缩与 Prompt Cache 演进）',
    });
    const evInput = el('input', {
      id: 'radar-new-evidence-input',
      type: 'text',
      className: 'grow',
      placeholder: '证据摘录（说明源记录中哪句体现该长期关注点）',
    });
    const actionSel = el('select', {}, [
      el('option', { value: 'approve', textContent: '应该追踪 (approve)' }),
      el('option', { value: 'reject', textContent: '不应建项 (reject)' }),
    ]);
    const draftSearch = el('input', {
      type: 'search',
      placeholder: '搜索并勾选关联源记录（默认隐藏推广/验证码）…',
      value: state.radarDraftSearch || '',
      onInput: (e) => {
        state.radarDraftSearch = e.target.value;
        renderRadarDraftSelector(candidate);
      },
    });

    const addForm = el('div', { className: 'radar-card', id: 'radar-add-form' }, [
      el('div', { className: 'insp-title' }, [
        el('span', { textContent: '+ 添加新的公开关注主题' }),
        el('span', { className: 'muted', textContent: '将自动编译为「公开关注雷达」评测用例' }),
      ]),
      el('div', { className: 'row' }, [topicNameInput, actionSel]),
      el('div', { className: 'row' }, [
        evInput,
        el('button', {
          type: 'button',
          className: 'xs ghost',
          textContent: '填入划词',
          onClick: () => {
            const sel = readActiveSelection();
            if (!sel) { showToast('请先在页面划选一段证据文本', 'warn'); return; }
            evInput.value = sel;
          },
        }),
      ]),
      el('div', { className: 'chip-row', id: 'radar-draft-rec-chips' }),
      draftSearch,
      el('div', { className: 'radar-rec-selector', id: 'radar-draft-rec-list' }),
      el('div', { className: 'row-between' }, [
        el('span', { className: 'muted', textContent: '支持关联多条源记录作为同一主题的跨源证据' }),
        el('button', {
          type: 'button',
          className: 'sm primary',
          textContent: '+ 添加公开关注主题',
          onClick: () => {
            const cur = currentLabel(candidate);
            if (!cur) return;
            const topic = topicNameInput.value.trim();
            const ev = evInput.value.trim();
            const rids = state.radarDraftRecordIds.length
              ? [...state.radarDraftRecordIds]
              : (state.focusedRecordId ? [state.focusedRecordId] : (candidate.records[0] ? [candidate.records[0].recordId] : []));
            if (!topic || !ev || !rids.length) {
              showToast('请填写「主题名称」、「证据摘录」并至少关联 1 条源记录', 'warn');
              return;
            }
            cur.watchTopics.push({
              topic,
              records: rids,
              evidence: [ev],
              approvalAction: actionSel.value,
              source: 'human',
            });
            cur.status = 'labeled';
            topicNameInput.value = '';
            evInput.value = '';
            state.radarDraftRecordIds = [];
            scheduleSave(candidate.candidateId);
            updateOverallProgress();
            renderSidebarList();
            renderBatchModeTabs(candidate, cur);
            renderRadarDraftSelector(candidate);
            renderRadarTopicsBody(candidate);
            renderRadarInspectorSummary(candidate);
            showToast('已添加公开关注主题：「' + topic + '」', 'ok');
          },
        }),
      ]),
    ]);

    const bodyWrap = el('div', { className: 'center-body' }, [
      addForm,
      el('div', { id: 'radar-topics-body', style: 'display:flex;flex-direction:column;gap:10px' }),
    ]);

    workspace.appendChild(sticky);
    workspace.appendChild(bodyWrap);

    renderBatchModeTabs(candidate, label);
    renderBatchReviewBanner(candidate, label);
    renderRadarDraftSelector(candidate);
    renderRadarTopicsBody(candidate);
  }

  function renderRadarInspectorSummary(candidate) {
    const slot = document.getElementById('radar-summary-slot');
    const liveLabel = currentLabel(candidate);
    if (!slot || !liveLabel) return;
    const topics = liveLabel.watchTopics || [];
    const byId = new Map(candidate.records.map((r) => [r.recordId, r]));
    let approved = 0; let rejected = 0; let aiPending = 0;
    const coveredConnectors = new Set();
    for (const wt of topics) {
      if (wt.approvalAction === 'reject') rejected++;
      else approved++;
      if (wt.source === 'ai') aiPending++;
      for (const rid of wt.records || []) {
        const rec = byId.get(rid);
        if (rec) coveredConnectors.add(connectorLabel(rec.connector));
      }
    }

    const statusSel = el('select', {
      onChange: (e) => {
        const cur = currentLabel(candidate);
        if (!cur) return;
        cur.status = e.target.value;
        scheduleSave(candidate.candidateId);
        updateOverallProgress();
        renderSidebarList();
      },
    }, [
      el('option', { value: 'pending', textContent: '待标注' }),
      el('option', { value: 'labeled', textContent: '已标注' }),
      el('option', { value: 'excluded', textContent: '已排除' }),
    ]);
    statusSel.value = liveLabel.status;

    const netSel = el('select', {
      onChange: (e) => {
        const cur = currentLabel(candidate);
        if (!cur) return;
        cur.network = e.target.value;
        scheduleSave(candidate.candidateId);
      },
    }, [
      el('option', { value: 'sealed', textContent: '离线封闭' }),
      el('option', { value: 'live', textContent: '联网实测' }),
    ]);
    netSel.value = liveLabel.network || 'sealed';

    slot.replaceChildren(
      el('div', { className: 'insp-title' }, [
        el('span', { textContent: '雷达评测集概览' }),
        el('span', { className: 'badge accent', textContent: '共 ' + topics.length + ' 项主题' }),
      ]),
      el('div', { className: 'chip-row' }, [
        el('span', { className: 'badge ok', textContent: '批准追踪 ' + approved + ' 项' }),
        el('span', { className: 'badge warn', textContent: '不应建项反例 ' + rejected + ' 项' }),
        aiPending > 0 ? el('span', { className: 'badge indigo', textContent: 'AI 待确认 ' + aiPending + ' 项' }) : null,
      ]),
      el('div', {
        className: 'muted',
        textContent: '来源覆盖：' + (coveredConnectors.size ? [...coveredConnectors].join(' / ') : '尚未覆盖来源'),
      }),
      aiPending > 0
        ? el('button', {
          type: 'button',
          className: 'sm confirm-ai',
          textContent: '✓ 一键确认全部 AI 预提主题 (' + aiPending + ')',
          onClick: () => {
            const cur = currentLabel(candidate);
            if (!cur) return;
            for (const wt of cur.watchTopics) wt.source = 'human';
            cur.status = 'labeled';
            scheduleSave(candidate.candidateId);
            updateOverallProgress();
            renderSidebarList();
            renderRadarTopicsBody(candidate);
            renderRadarInspectorSummary(candidate);
            showToast('已确认全部 ' + aiPending + ' 项 AI 预提关注主题', 'ok');
          },
        })
        : null,
      el('div', { className: 'field-grid' }, [
        el('label', { className: 'field-col' }, [el('span', { textContent: '批次状态' }), statusSel]),
        el('label', { className: 'field-col' }, [el('span', { textContent: '评测网络' }), netSel]),
      ]),
    );
  }

  function renderRadarPickerList(candidate) {
    const list = document.getElementById('radar-picker-list');
    if (!list) return;
    const promoSet = new Set(candidate.promoRecordIds || []);
    const q = (state.radarPickerSearch || '').trim().toLowerCase();
    const matched = candidate.records.filter((r) => {
      if (state.radarPickerHidePromo && promoSet.has(r.recordId)) return false;
      if (state.radarPickerConnector !== 'all' && r.connector !== state.radarPickerConnector) return false;
      if (q) {
        const hay = ((r.subject || '') + ' ' + (r.sender || '') + ' ' + (r.repository || '') + ' ' + cleanDisplayText(r.body)).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }).slice(0, 60);

    if (!matched.length) {
      list.replaceChildren(el('div', { className: 'empty-state', textContent: '没有匹配的外部源记录。' }));
      return;
    }

    list.replaceChildren(...matched.map((r) => {
      const cleanSubj = cleanDisplayText(r.subject) || '(无主题)';
      const cleanBody = cleanDisplayText(r.body);
      const snippet = cleanBody.length > 90 ? cleanBody.slice(0, 90) + '…' : cleanBody;
      return el('div', { className: 'radar-picker-item' }, [
        el('div', { className: 'row-between' }, [
          el('span', { className: 'badge accent', textContent: connectorLabel(r.connector) }),
          el('span', { className: 'muted', textContent: formatTime(r.recordedAt, false) }),
        ]),
        el('div', { style: 'font-weight:600;font-size:12.5px;word-break:break-word', textContent: cleanSubj }),
        snippet ? el('div', { className: 'muted', style: 'font-size:11.5px', textContent: snippet }) : null,
        el('div', { className: 'row-between', style: 'margin-top:2px' }, [
          el('span', { className: 'muted', style: 'font-size:11px', textContent: r.repository || r.sender || '' }),
          el('button', {
            type: 'button',
            className: 'xs primary',
            textContent: '+ 提取为关注主题',
            onClick: () => {
              if (!state.radarDraftRecordIds.includes(r.recordId)) {
                state.radarDraftRecordIds.push(r.recordId);
              }
              renderRadarDraftSelector(candidate);
              const topicEl = document.getElementById('radar-new-topic-input');
              const evEl = document.getElementById('radar-new-evidence-input');
              if (evEl && !evEl.value.trim()) {
                evEl.value = cleanSubj.slice(0, 80);
              }
              const formEl = document.getElementById('radar-add-form');
              if (formEl) formEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
              if (topicEl) topicEl.focus();
              showToast('已关联记录，请输入主题名称并保存', 'ok');
            },
          }),
        ]),
      ]);
    }));
  }

  function renderRadarInspector(candidate) {
    const insp = document.getElementById('inspector');
    if (!insp) return;
    insp.replaceChildren();

    const stats = batchStats(candidate, currentLabel(candidate));
    const connTabs = [['all', '全部'], ...stats.connectors.map(([k]) => [k, connectorLabel(k)])];
    const connHost = el('div', { className: 'chip-row' });
    const renderConnTabs = () => {
      connHost.replaceChildren(...connTabs.map(([k, name]) =>
        el('button', {
          type: 'button',
          className: 'chip-btn' + (state.radarPickerConnector === k ? ' active' : ''),
          textContent: name,
          onClick: () => {
            state.radarPickerConnector = k;
            renderConnTabs();
            renderRadarPickerList(candidate);
          },
        }),
      ));
    };
    renderConnTabs();

    insp.appendChild(el('div', { className: 'insp-section', id: 'radar-summary-slot' }));
    insp.appendChild(el('div', { className: 'insp-section' }, [
      el('div', { className: 'insp-title' }, [
        el('span', { textContent: '外部源速查（' + candidate.records.length + ' 条）' }),
        el('label', { className: 'check-row', style: 'font-size:11.5px' }, [
          el('input', {
            type: 'checkbox',
            checked: state.radarPickerHidePromo,
            onChange: (e) => {
              state.radarPickerHidePromo = e.target.checked;
              renderRadarPickerList(candidate);
            },
          }),
          el('span', { textContent: '藏推广' }),
        ]),
      ]),
      connHost,
      el('input', {
        type: 'search',
        placeholder: '搜索 GitHub / Drive / Gmail 原文以补充主题…',
        value: state.radarPickerSearch || '',
        onInput: (e) => {
          state.radarPickerSearch = e.target.value;
          renderRadarPickerList(candidate);
        },
      }),
      el('div', { className: 'radar-picker-list', id: 'radar-picker-list' }),
    ]));

    renderRadarInspectorSummary(candidate);
    renderRadarPickerList(candidate);
  }
`
}
