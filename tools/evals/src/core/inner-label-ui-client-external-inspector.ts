export function buildExternalBatchInspectorSnippet(): string {
  return String.raw`
  function renderExternalBatchInspector(candidate, label) {
    const liveLabel = currentLabel(candidate) || label;
    const insp = document.getElementById('inspector');
    if (!insp || !liveLabel) return;
    insp.replaceChildren();

    const stats = batchStats(candidate, liveLabel);
    const pct = stats.total ? Math.round((stats.labeled / stats.total) * 100) : 0;

    // 1. Batch settings & progress summary
    const statusSel = el('select', {
      onChange: (e) => {
        const cur = currentLabel(candidate) || liveLabel;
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
        const cur = currentLabel(candidate) || liveLabel;
        cur.network = e.target.value;
        scheduleSave(candidate.candidateId);
      },
    }, [
      el('option', { value: 'sealed', textContent: '离线封闭' }),
      el('option', { value: 'live', textContent: '联网实测' }),
    ]);
    netSel.value = liveLabel.network || 'sealed';

    const suiteSel = el('select', {
      onChange: (e) => {
        const cur = currentLabel(candidate) || liveLabel;
        cur.targetSuite = e.target.value;
        scheduleSave(candidate.candidateId);
        renderSidebarList();
      },
    }, [
      el('option', { value: 'product-ambient-notify', textContent: '主动通知（兼编雷达）' }),
      el('option', { value: 'product-ambient-radar', textContent: '仅公开关注雷达' }),
    ]);
    suiteSel.value = liveLabel.targetSuite;

    insp.appendChild(el('div', { className: 'insp-section' }, [
      el('div', { className: 'insp-title' }, [
        el('span', { textContent: '批次概览 · 已标 ' + stats.labeled + ' / ' + stats.total + ' (' + pct + '%)' }),
        el('span', { className: 'muted', title: candidate.candidateId, textContent: '通知 ' + stats.mustAlert + ' · 灰度 ' + stats.grayscale + ' · 静默 ' + stats.mustSilent + ' · 多次 ' + stats.alertOnRepeat }),
      ]),
      el('div', { className: 'progress-track' }, [
        el('div', { className: 'progress-fill', style: 'width:' + pct + '%' }),
      ]),
      el('div', { className: 'field-grid' }, [
        el('label', { className: 'field-col' }, [el('span', { textContent: '批次状态' }), statusSel]),
        el('label', { className: 'field-col' }, [el('span', { textContent: '评测网络' }), netSel]),
      ]),
      el('label', { className: 'field-col' }, [el('span', { textContent: '编译套件（添加公开主题时将自动同步编译雷达用例）' }), suiteSel]),
    ]));

    // 2. Focused record detail + 1/2/3 actions
    const rec = candidate.records.find((r) => r.recordId === state.focusedRecordId) || candidate.records[0] || null;
    if (!rec) {
      insp.appendChild(el('div', { className: 'empty-state', textContent: '请选择左侧记录以查看详情并标注。' }));
      return;
    }
    state.focusedRecordId = rec.recordId;
    const dec = liveLabel.recordLabels[rec.recordId] || 'unset';
    const meta = liveLabel.recordAiMeta && liveLabel.recordAiMeta[rec.recordId];

    const subjNode = el('div', { style: 'font-weight:700;font-size:13.5px;word-break:break-word' });
    renderTextWithPills(subjNode, cleanDisplayText(rec.subject) || '(无主题)', candidate.pseudonyms);

    const bodyBox = el('div', { className: 'insp-body-box' });
    const displayBody = state.showRawBody ? rec.body : (cleanDisplayText(rec.body) || rec.body);
    renderTextWithPills(bodyBox, displayBody, candidate.pseudonyms);

    const mkLgDec = (val, title) => el('button', {
      type: 'button',
      className: 'dec-btn lg ' + val + (dec === val ? ' active' : ''),
      textContent: title,
      onClick: () => applyRecordDecision(candidate, currentLabel(candidate) || liveLabel, rec.recordId, val),
    });

    const aiBox = meta
      ? el('div', { className: 'ai-callout' + (meta.source === 'human' ? ' human' : '') }, [
        el('div', { className: 'row-between' }, [
          el('div', { className: 'row' }, [
            el('span', {
              className: meta.source === 'human' ? 'badge ok' : 'badge indigo',
              textContent: meta.source === 'human' ? '人工已确认' : 'AI 预标',
            }),
            meta.confidence ? el('span', { className: 'badge muted', textContent: CONFIDENCE_LABELS[meta.confidence] || meta.confidence }) : null,
            meta.curatedForHuman && meta.source === 'ai' ? el('span', { className: 'badge warn', textContent: '重点待复核' }) : null,
          ]),
          meta.model ? el('span', { className: 'muted', textContent: meta.model }) : null,
        ]),
        meta.reason ? el('div', { style: 'color:var(--text-soft)', textContent: meta.reason }) : null,
        meta.source === 'ai'
          ? el('button', {
            type: 'button',
            className: 'sm confirm-ai',
            textContent: '✓ 确认 AI 预标 (Enter)',
            onClick: () => confirmAiPrelabel(candidate, currentLabel(candidate) || liveLabel, rec.recordId),
          })
          : null,
      ])
      : null;

    let repeatRuleBox = null;
    if (dec === 'alert_on_repeat') {
      const existingRule = (liveLabel.repeatGroups && liveLabel.repeatGroups[rec.recordId]) || {
        topicKey: cleanDisplayText(rec.subject).replace(/\s+/g, ' ').trim().slice(0, 28) || rec.recordId,
        minOccurrences: 2,
      };
      const topicKeyInput = el('input', {
        type: 'text',
        value: existingRule.topicKey,
        placeholder: '例如：CI 构建失败 / 账单扣款提醒',
        onInput: (e) => {
          const cur = currentLabel(candidate) || liveLabel;
          const val = e.target.value.trim();
          if (!val) return;
          if (!cur.repeatGroups) cur.repeatGroups = {};
          const prev = cur.repeatGroups[rec.recordId] || existingRule;
          cur.repeatGroups[rec.recordId] = { topicKey: val, minOccurrences: prev.minOccurrences || 2 };
          markRecordHuman(cur, rec.recordId);
          scheduleSave(candidate.candidateId);
        },
      });
      const minOccInput = el('input', {
        type: 'number',
        min: 2,
        max: 10,
        value: existingRule.minOccurrences || 2,
        onInput: (e) => {
          const cur = currentLabel(candidate) || liveLabel;
          const n = Math.max(2, Math.min(10, parseInt(e.target.value, 10) || 2));
          if (!cur.repeatGroups) cur.repeatGroups = {};
          const prev = cur.repeatGroups[rec.recordId] || existingRule;
          cur.repeatGroups[rec.recordId] = { topicKey: prev.topicKey || rec.recordId, minOccurrences: n };
          markRecordHuman(cur, rec.recordId);
          scheduleSave(candidate.candidateId);
        },
      });
      repeatRuleBox = el('div', { className: 'repeat-rule-box' }, [
        el('div', { className: 'muted', style: 'font-weight:600;color:#c7d2fe', textContent: '重复主题通知规则（达到阈值才触发通知）' }),
        el('div', { className: 'field-grid' }, [
          el('label', { className: 'field-col' }, [el('span', { textContent: '同类主题名' }), topicKeyInput]),
          el('label', { className: 'field-col' }, [el('span', { textContent: '触发次数阈值 (2–10)' }), minOccInput]),
        ]),
      ]);
    }

    insp.appendChild(el('div', { className: 'insp-section' }, [
      el('div', { className: 'insp-title' }, [
        el('div', { className: 'row' }, [
          el('span', { className: 'badge accent', textContent: connectorLabel(rec.connector) }),
          el('span', { className: 'muted', textContent: formatTime(rec.recordedAt, true) }),
        ]),
        el('button', {
          type: 'button',
          className: 'xs ghost',
          textContent: state.showRawBody ? '查看清洗文本' : '查看原文',
          onClick: () => {
            const cur = currentLabel(candidate) || liveLabel;
            state.showRawBody = !state.showRawBody;
            renderExternalBatchInspector(candidate, cur);
            if (state.batchViewMode === 'single') renderBatchRecordsBody(candidate, cur);
          },
        }),
      ]),
      subjNode,
      rec.sender || rec.repository
        ? el('div', { className: 'muted', textContent: [rec.sender ? '发件人：' + rec.sender : '', rec.repository ? '仓库：' + rec.repository : ''].filter(Boolean).join(' · ') })
        : null,
      aiBox,
      bodyBox,
      el('div', { className: 'dec-grid-4' }, [
        mkLgDec('must_alert', '1 必须通知'),
        mkLgDec('grayscale', '2 灰度'),
        mkLgDec('must_silent', '3 必须静默'),
        mkLgDec('alert_on_repeat', '4 多次出现才通知'),
      ]),
      repeatRuleBox,
    ]));

    // 3. Required keywords for notification
    const reqList = liveLabel.requiredInfoSubstrings[rec.recordId] || [];
    const kwInput = el('input', {
      type: 'text',
      className: 'grow',
      placeholder: '输入通知必须包含的关键信息…',
    });
    const addKeyword = (rawVal) => {
      const cur = currentLabel(candidate) || liveLabel;
      const val = (rawVal || '').trim();
      if (!val) {
        showToast('请先划选正文或输入关键词', 'warn');
        return;
      }
      const arr = cur.requiredInfoSubstrings[rec.recordId] || [];
      if (!arr.includes(val)) arr.push(val);
      cur.requiredInfoSubstrings[rec.recordId] = arr;
      if (!cur.recordLabels[rec.recordId]) cur.recordLabels[rec.recordId] = 'must_alert';
      markRecordHuman(cur, rec.recordId);
      cur.status = 'labeled';
      scheduleSave(candidate.candidateId);
      updateOverallProgress();
      renderSidebarList();
      updateRecordCardInPlace(rec.recordId, cur.recordLabels[rec.recordId], cur.recordAiMeta && cur.recordAiMeta[rec.recordId]);
      renderExternalBatchInspector(candidate, cur);
    };

    insp.appendChild(el('div', { className: 'insp-section' }, [
      el('div', { className: 'insp-title' }, [
        el('span', { textContent: '通知必含关键词（当前记录）' }),
        el('button', {
          type: 'button',
          className: 'xs',
          textContent: '划词加入必含词',
          onClick: () => {
            addKeyword(readActiveSelection());
          },
        }),
      ]),
      el('div', { className: 'row' }, [
        kwInput,
        el('button', {
          type: 'button',
          className: 'sm',
          textContent: '添加',
          onClick: () => {
            addKeyword(kwInput.value);
          },
        }),
      ]),
      reqList.length
        ? el('div', { className: 'chip-row' }, reqList.map((kw, idx) =>
          el('span', { className: 'tag-chip' }, [
            el('span', { className: 'tag-chip-text', textContent: kw, title: kw }),
            el('button', {
              type: 'button',
              className: 'tag-chip-del',
              textContent: '×',
              title: '移除关键词',
              onClick: () => {
                const cur = currentLabel(candidate) || liveLabel;
                const list = cur.requiredInfoSubstrings[rec.recordId] || [];
                list.splice(idx, 1);
                if (!list.length) delete cur.requiredInfoSubstrings[rec.recordId];
                scheduleSave(candidate.candidateId);
                renderExternalBatchInspector(candidate, cur);
              },
            }),
          ]),
        ))
        : el('div', { className: 'muted', textContent: '暂无必含关键词；标记为「必须通知」时可添加关键实体/金额/截止时间。' }),
    ]));

    // 4. Quick public watch topics linked to current record (plus shortcut to full Radar tab)
    const topicInput = el('input', { type: 'text', placeholder: '主题名称（如：Agent 记忆压缩演进）' });
    const evInput = el('input', { type: 'text', className: 'grow', placeholder: '证据摘录（关联当前记录）' });
    const actionSel = el('select', {}, [
      el('option', { value: 'approve', textContent: '批准追踪' }),
      el('option', { value: 'reject', textContent: '拒绝忽略' }),
    ]);

    insp.appendChild(el('div', { className: 'insp-section' }, [
      el('div', { className: 'insp-title' }, [
        el('span', { textContent: '公开关注主题（' + (liveLabel.watchTopics || []).length + ' 项）' }),
        el('button', {
          type: 'button',
          className: 'xs ghost',
          textContent: '打开 📡 关注点提取视图',
          onClick: () => {
            state.batchTab = 'radar';
            renderWorkspaceAndInspector();
          },
        }),
      ]),
      topicInput,
      el('div', { className: 'row' }, [
        evInput,
        el('button', {
          type: 'button',
          className: 'xs ghost',
          textContent: '填入划词',
          onClick: () => {
            const sel = readActiveSelection();
            if (!sel) { showToast('请先在正文划选一段证据文本', 'warn'); return; }
            evInput.value = sel;
          },
        }),
      ]),
      el('div', { className: 'row' }, [
        actionSel,
        el('button', {
          type: 'button',
          className: 'sm primary grow',
          textContent: '关联当前记录并添加',
          onClick: () => {
            const cur = currentLabel(candidate) || liveLabel;
            const topic = topicInput.value.trim();
            const ev = evInput.value.trim();
            if (!topic || !ev) {
              showToast('请填写「主题名称」与「证据摘录」', 'warn');
              return;
            }
            cur.watchTopics.push({
              topic,
              records: [rec.recordId],
              evidence: [ev],
              approvalAction: actionSel.value,
              source: 'human',
            });
            cur.status = 'labeled';
            scheduleSave(candidate.candidateId);
            updateOverallProgress();
            renderSidebarList();
            renderBatchModeTabs(candidate, cur);
            renderExternalBatchInspector(candidate, cur);
            showToast('已添加公开关注主题：「' + topic + '」', 'ok');
          },
        }),
      ]),
      ...(liveLabel.watchTopics || []).map((wt, idx) =>
        el('div', { className: 'item-row' }, [
          el('div', { style: 'min-width:0;flex:1' }, [
            el('div', { className: 'row' }, [
              el('span', {
                className: 'badge ' + (wt.approvalAction === 'reject' ? 'warn' : 'ok'),
                textContent: wt.approvalAction === 'reject' ? '拒绝忽略' : '批准追踪',
              }),
              el('strong', { textContent: wt.topic }),
            ]),
            el('div', { className: 'muted', style: 'margin-top:3px', textContent: '证据：' + (wt.evidence || []).join(' / ') }),
          ]),
          el('button', {
            type: 'button',
            className: 'tag-chip-del',
            textContent: '×',
            title: '删除主题',
            onClick: () => {
              const cur = currentLabel(candidate) || liveLabel;
              cur.watchTopics.splice(idx, 1);
              scheduleSave(candidate.candidateId);
              renderSidebarList();
              renderBatchModeTabs(candidate, cur);
              renderExternalBatchInspector(candidate, cur);
            },
          }),
        ]),
      ),
    ]));
  }
`
}
