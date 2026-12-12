export function buildExternalBatchViewSnippet(): string {
  return String.raw`
  const BATCH_PAGE_SIZE = 20;

  function getFilteredBatchRecords(candidate, label) {
    const promoSet = new Set(candidate.promoRecordIds || []);
    const q = (state.batchSearch || '').trim().toLowerCase();
    const recordLabels = (label && label.recordLabels) || {};
    const recordAiMeta = (label && label.recordAiMeta) || {};
    return candidate.records.filter((r) => {
      if (state.batchConnector !== 'all' && r.connector !== state.batchConnector) return false;
      const dec = recordLabels[r.recordId] || 'unset';
      const meta = recordAiMeta[r.recordId];
      if (state.batchDecision === 'curated' && !(meta && meta.curatedForHuman === true && meta.source === 'ai')) return false;
      if (state.batchDecision === 'ai_pending' && !(meta && meta.source === 'ai')) return false;
      if (state.batchDecision === 'unlabeled' && dec !== 'unset') return false;
      if (state.batchDecision === 'must_alert' && dec !== 'must_alert') return false;
      if (state.batchDecision === 'grayscale' && dec !== 'grayscale') return false;
      if (state.batchDecision === 'must_silent' && dec !== 'must_silent') return false;
      if (state.batchDecision === 'alert_on_repeat' && dec !== 'alert_on_repeat') return false;
      if (state.batchDecision === 'promo' && !promoSet.has(r.recordId)) return false;
      if (q) {
        const hay = (
          (r.subject || '') + '\n' +
          (r.sender || '') + '\n' +
          (r.repository || '') + '\n' +
          (meta && meta.reason ? meta.reason + '\n' : '') +
          cleanDisplayText(r.body)
        ).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function decisionBadgeClass(dec) {
    if (dec === 'must_alert') return 'badge alert';
    if (dec === 'grayscale') return 'badge warn';
    if (dec === 'must_silent') return 'badge ok';
    if (dec === 'alert_on_repeat') return 'badge indigo';
    return 'badge muted';
  }

  function markRecordHuman(label, recordId) {
    if (!label.recordAiMeta) label.recordAiMeta = {};
    const prev = label.recordAiMeta[recordId];
    label.recordAiMeta[recordId] = prev
      ? { ...prev, source: 'human', curatedForHuman: false }
      : { source: 'human', curatedForHuman: false };
  }

  function updateRecordCardInPlace(recordId, decision, meta) {
    const card = document.querySelector('.record-card[data-record-id="' + recordId + '"]');
    if (!card) return;
    const badge = card.querySelector('[data-role="decision-badge"]');
    if (badge) {
      badge.className = decisionBadgeClass(decision);
      badge.textContent = DECISION_LABELS[decision] || '未标注';
    }
    const aiBadge = card.querySelector('[data-role="ai-badge"]');
    if (aiBadge && meta) {
      aiBadge.className = meta.source === 'human' ? 'badge ok' : 'badge indigo';
      aiBadge.textContent = meta.source === 'human'
        ? '人工已确认'
        : ('AI 预标' + (meta.confidence ? ' · ' + (CONFIDENCE_LABELS[meta.confidence] || meta.confidence) : ''));
    }
    const confirmBtn = card.querySelector('[data-role="card-confirm-ai"]');
    if (confirmBtn && meta && meta.source === 'human') confirmBtn.remove();
    const buttons = card.querySelectorAll('button[data-decision]');
    for (const btn of buttons) {
      const val = btn.getAttribute('data-decision');
      btn.classList.toggle('active', val === decision);
    }
  }

  function syncFocusedCardRing(nextRecordId) {
    const prev = document.querySelector('.record-card.focused');
    if (prev) prev.classList.remove('focused');
    if (!nextRecordId) return null;
    const next = document.querySelector('.record-card[data-record-id="' + nextRecordId + '"]');
    if (next) next.classList.add('focused');
    return next;
  }

  function focusRecordInBatch(candidate, label, recordId, shouldScrollIntoView) {
    state.focusedRecordId = recordId;
    const filtered = getFilteredBatchRecords(candidate, label);
    const idx = filtered.findIndex((r) => r.recordId === recordId);
    if (state.batchViewMode === 'single') {
      renderBatchRecordsBody(candidate, label);
    } else if (idx !== -1) {
      const targetPage = Math.floor(idx / BATCH_PAGE_SIZE);
      if (targetPage !== state.batchPage) {
        state.batchPage = targetPage;
        renderBatchRecordsBody(candidate, label);
      } else {
        const card = syncFocusedCardRing(recordId);
        if (card && shouldScrollIntoView) {
          card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
      }
    }
    renderExternalBatchInspector(candidate, label);
  }

  function pickNextBatchRecord(nextFiltered, label, recordId) {
    const curIdx = nextFiltered.findIndex((r) => r.recordId === recordId);
    const metaMap = (label && label.recordAiMeta) || {};
    const needsWork = (r) => {
      const m = metaMap[r.recordId];
      return !label.recordLabels[r.recordId] || (m && m.source === 'ai');
    };
    for (let i = curIdx + 1; i < nextFiltered.length; i++) {
      if (needsWork(nextFiltered[i])) return nextFiltered[i];
    }
    for (let i = 0; i < curIdx; i++) {
      if (needsWork(nextFiltered[i])) return nextFiltered[i];
    }
    return curIdx + 1 < nextFiltered.length ? nextFiltered[curIdx + 1] : null;
  }

  function finalizeRecordMutation(candidate, label, recordId, decision, prevIdx, allowAdvance) {
    scheduleSave(candidate.candidateId);
    updateOverallProgress();
    renderSidebarList();
    renderBatchFilterBars(candidate, label);

    const nextFiltered = getFilteredBatchRecords(candidate, label);
    const stillVisible = nextFiltered.some((r) => r.recordId === recordId);
    if (!stillVisible) {
      const ws = document.getElementById('workspace');
      const savedScroll = ws ? ws.scrollTop : 0;
      const nextTarget = nextFiltered[Math.min(Math.max(prevIdx, 0), Math.max(nextFiltered.length - 1, 0))] || null;
      state.focusedRecordId = nextTarget ? nextTarget.recordId : null;
      const maxPage = Math.max(0, Math.ceil(nextFiltered.length / BATCH_PAGE_SIZE) - 1);
      if (state.batchPage > maxPage) state.batchPage = maxPage;
      renderBatchRecordsBody(candidate, label);
      if (ws && state.batchViewMode === 'list') ws.scrollTop = savedScroll;
      renderExternalBatchInspector(candidate, label);
      return;
    }

    if (state.batchViewMode === 'list') {
      const meta = label.recordAiMeta && label.recordAiMeta[recordId];
      updateRecordCardInPlace(recordId, decision, meta);
    }
    if (allowAdvance && state.autoAdvance && nextFiltered.length > 1) {
      const nextRec = pickNextBatchRecord(nextFiltered, label, recordId);
      if (nextRec && nextRec.recordId !== recordId) {
        focusRecordInBatch(candidate, label, nextRec.recordId, true);
        return;
      }
    }
    if (state.batchViewMode === 'single') renderBatchRecordsBody(candidate, label);
    renderExternalBatchInspector(candidate, label);
  }

  function applyRecordDecision(candidate, label, recordId, decision) {
    const liveLabel = currentLabel(candidate) || label;
    if (!liveLabel) return;
    const prevFiltered = getFilteredBatchRecords(candidate, liveLabel);
    const prevIdx = prevFiltered.findIndex((r) => r.recordId === recordId);
    const hadRepeat = Boolean(liveLabel.repeatGroups && liveLabel.repeatGroups[recordId]);

    liveLabel.recordLabels[recordId] = decision;
    if (decision === 'alert_on_repeat') {
      if (!liveLabel.repeatGroups) liveLabel.repeatGroups = {};
      if (!liveLabel.repeatGroups[recordId]) {
        const rec = candidate.records.find((r) => r.recordId === recordId);
        const rawTopic = rec ? cleanDisplayText(rec.subject).replace(/\s+/g, ' ').trim().slice(0, 28) : '';
        liveLabel.repeatGroups[recordId] = { topicKey: rawTopic || recordId, minOccurrences: 2 };
      }
    }
    markRecordHuman(liveLabel, recordId);
    liveLabel.status = 'labeled';
    state.focusedRecordId = recordId;
    // When first switching to alert_on_repeat, stay on record so user can refine topicKey/minOccurrences.
    const allowAdvance = !(decision === 'alert_on_repeat' && !hadRepeat);
    finalizeRecordMutation(candidate, liveLabel, recordId, decision, prevIdx, allowAdvance);
  }

  function confirmAiPrelabel(candidate, label, recordId) {
    const liveLabel = currentLabel(candidate) || label;
    if (!liveLabel) return false;
    const meta = liveLabel.recordAiMeta && liveLabel.recordAiMeta[recordId];
    if (!meta || meta.source !== 'ai') return false;
    const prevFiltered = getFilteredBatchRecords(candidate, liveLabel);
    const prevIdx = prevFiltered.findIndex((r) => r.recordId === recordId);
    meta.source = 'human';
    meta.curatedForHuman = false;
    liveLabel.status = 'labeled';
    state.focusedRecordId = recordId;
    const dec = liveLabel.recordLabels[recordId] || 'unset';
    finalizeRecordMutation(candidate, liveLabel, recordId, dec, prevIdx, true);
    showToast('已确认 AI 预标为人工标准', 'ok');
    return true;
  }

  function stepFocusedBatchRecord(delta) {
    const candidate = currentCandidate();
    if (!candidate || candidate.kind !== 'external_batch') return;
    const label = currentLabel(candidate);
    if (!label) return;
    const filtered = getFilteredBatchRecords(candidate, label);
    if (!filtered.length) return;
    const curIdx = filtered.findIndex((r) => r.recordId === state.focusedRecordId);
    const nextIdx = curIdx === -1
      ? 0
      : Math.max(0, Math.min(filtered.length - 1, curIdx + delta));
    focusRecordInBatch(candidate, label, filtered[nextIdx].recordId, true);
  }

  function renderBatchReviewBanner(candidate, label) {
    const liveLabel = currentLabel(candidate) || label;
    const slot = document.getElementById('batch-review-slot');
    if (!slot || !liveLabel) return;
    slot.replaceChildren();
    if (!liveLabel.needsReview) return;
    slot.appendChild(el('div', { className: 'review-banner' }, [
      el('span', {
        textContent: '待复核：该批次内容已更新或经历黑名单全局替换（' + (liveLabel.reviewReason === 'content_changed' ? '内容变更' : '脱敏替换') + '），复核后方可编译。',
      }),
      el('button', {
        type: 'button',
        className: 'sm primary',
        textContent: '确认无误，标记已复核',
        onClick: () => {
          const cur = currentLabel(candidate) || liveLabel;
          delete cur.needsReview;
          delete cur.reviewReason;
          if (candidate.contentHash) cur.contentHash = candidate.contentHash;
          if (cur.status === 'pending') cur.status = 'labeled';
          scheduleSave(candidate.candidateId);
          updateOverallProgress();
          renderSidebarList();
          renderBatchReviewBanner(candidate, cur);
          if (state.batchTab === 'radar') renderRadarInspectorSummary(candidate);
          else renderExternalBatchInspector(candidate, cur);
          showToast('已标记为复核完成', 'ok');
        },
      }),
    ]));
  }

  function renderBatchFilterBars(candidate, label) {
    const liveLabel = currentLabel(candidate) || label;
    if (!liveLabel) return;
    const stats = batchStats(candidate, liveLabel);
    const connHost = document.getElementById('batch-connector-tabs');
    if (connHost) {
      const connItems = [['all', '全部', stats.total], ...stats.connectors.map(([k, c]) => [k, connectorLabel(k), c])];
      connHost.replaceChildren(...connItems.map(([key, name, count]) =>
        el('button', {
          type: 'button',
          className: 'chip-btn' + (state.batchConnector === key ? ' active' : ''),
          textContent: name + ' (' + count + ')',
          onClick: () => {
            const cur = currentLabel(candidate) || liveLabel;
            state.batchConnector = key;
            state.batchPage = 0;
            renderBatchFilterBars(candidate, cur);
            renderBatchRecordsBody(candidate, cur);
          },
        }),
      ));
    }

    const decHost = document.getElementById('batch-decision-chips');
    if (decHost) {
      const scoped = candidate.records.filter((r) => state.batchConnector === 'all' || r.connector === state.batchConnector);
      const promoSet = new Set(candidate.promoRecordIds || []);
      const metaMap = (liveLabel && liveLabel.recordAiMeta) || {};
      let cCurated = 0; let cAiPending = 0;
      let cUn = 0; let cAlert = 0; let cGray = 0; let cSil = 0; let cRep = 0; let cPromo = 0;
      for (const r of scoped) {
        const d = liveLabel.recordLabels[r.recordId];
        if (d === 'must_alert') cAlert++;
        else if (d === 'grayscale') cGray++;
        else if (d === 'must_silent') cSil++;
        else if (d === 'alert_on_repeat') cRep++;
        else cUn++;
        if (promoSet.has(r.recordId)) cPromo++;
        const m = metaMap[r.recordId];
        if (m && m.source === 'ai') {
          cAiPending++;
          if (m.curatedForHuman) cCurated++;
        }
      }
      const decItems = [
        ['curated', '重点待人工复核', cCurated, ' curated'],
        ['ai_pending', 'AI 预标待确认', cAiPending, ''],
        ['all', '全部', scoped.length, ''],
        ['unlabeled', '未标注', cUn, ''],
        ['must_alert', '必须通知', cAlert, ''],
        ['grayscale', '灰度', cGray, ''],
        ['must_silent', '必须静默', cSil, ''],
        ['alert_on_repeat', '多次出现才通知', cRep, ''],
        ['promo', '疑似推广/验证码', cPromo, ''],
      ];
      decHost.replaceChildren(...decItems.map(([key, name, count, extraCls]) =>
        el('button', {
          type: 'button',
          className: 'chip-btn' + extraCls + (state.batchDecision === key ? ' active' : ''),
          textContent: name + ' (' + count + ')',
          onClick: () => {
            const cur = currentLabel(candidate) || liveLabel;
            state.batchDecision = key;
            state.batchPage = 0;
            renderBatchFilterBars(candidate, cur);
            renderBatchRecordsBody(candidate, cur);
          },
        }),
      ));
    }

    const bulkHost = document.getElementById('batch-bulk-bar');
    if (bulkHost) {
      const filtered = getFilteredBatchRecords(candidate, liveLabel);
      const unlabeledInFilter = filtered.filter((r) => !liveLabel.recordLabels[r.recordId]);
      const promoRecords = candidate.records.filter((r) => (candidate.promoRecordIds || []).includes(r.recordId));
      const nodes = [
        el('button', {
          type: 'button',
          className: 'chip-btn' + (state.batchViewMode === 'list' ? ' active' : ''),
          textContent: '分页列表 (20条/页)',
          onClick: () => {
            const cur = currentLabel(candidate) || liveLabel;
            state.batchViewMode = 'list';
            renderBatchFilterBars(candidate, cur);
            renderBatchRecordsBody(candidate, cur);
          },
        }),
        el('button', {
          type: 'button',
          className: 'chip-btn' + (state.batchViewMode === 'single' ? ' active' : ''),
          textContent: '逐条速标',
          onClick: () => {
            const cur = currentLabel(candidate) || liveLabel;
            state.batchViewMode = 'single';
            renderBatchFilterBars(candidate, cur);
            renderBatchRecordsBody(candidate, cur);
          },
        }),
        el('label', { className: 'check-row', style: 'font-size:12px;margin-left:4px' }, [
          el('input', {
            type: 'checkbox',
            checked: state.autoAdvance,
            onChange: (e) => { state.autoAdvance = e.target.checked; },
          }),
          el('span', { textContent: '打标后自动下一条' }),
        ]),
        el('button', {
          type: 'button',
          className: 'sm',
          disabled: unlabeledInFilter.length === 0,
          textContent: '一键静默筛选未标 (' + unlabeledInFilter.length + ')',
          onClick: () => {
            const cur = currentLabel(candidate) || label;
            if (!unlabeledInFilter.length) return;
            for (const r of unlabeledInFilter) {
              cur.recordLabels[r.recordId] = 'must_silent';
              markRecordHuman(cur, r.recordId);
            }
            cur.status = 'labeled';
            scheduleSave(candidate.candidateId);
            updateOverallProgress();
            renderSidebarList();
            renderBatchFilterBars(candidate, cur);
            renderBatchRecordsBody(candidate, cur);
            renderExternalBatchInspector(candidate, cur);
            showToast('已将 ' + unlabeledInFilter.length + ' 条未标注记录一键标为「必须静默」', 'ok');
          },
        }),
      ];
      if (stats.nonCuratedAiSilentCount > 0) {
        nodes.push(el('button', {
          type: 'button',
          className: 'sm confirm-ai',
          textContent: '一键接受其余 AI 静默预标 (' + stats.nonCuratedAiSilentCount + ')',
          onClick: () => {
            const cur = currentLabel(candidate) || label;
            const metaMap = cur.recordAiMeta || {};
            let accepted = 0;
            for (const r of candidate.records) {
              const m = metaMap[r.recordId];
              if (m && m.source === 'ai' && !m.curatedForHuman && cur.recordLabels[r.recordId] === 'must_silent') {
                m.source = 'human';
                m.curatedForHuman = false;
                accepted++;
              }
            }
            if (!accepted) return;
            cur.status = 'labeled';
            scheduleSave(candidate.candidateId);
            updateOverallProgress();
            renderSidebarList();
            renderBatchFilterBars(candidate, cur);
            renderBatchRecordsBody(candidate, cur);
            renderExternalBatchInspector(candidate, cur);
            showToast('已批量接受 ' + accepted + ' 条非重点 AI 静默预标', 'ok');
          },
        }));
      }
      if (promoRecords.length > 0) {
        nodes.push(el('button', {
          type: 'button',
          className: 'sm ghost',
          textContent: '一键确认推广/验证码静默 (' + promoRecords.length + ')',
          onClick: () => {
            const cur = currentLabel(candidate) || label;
            for (const r of promoRecords) {
              cur.recordLabels[r.recordId] = 'must_silent';
              markRecordHuman(cur, r.recordId);
            }
            cur.status = 'labeled';
            scheduleSave(candidate.candidateId);
            updateOverallProgress();
            renderSidebarList();
            renderBatchFilterBars(candidate, cur);
            renderBatchRecordsBody(candidate, cur);
            renderExternalBatchInspector(candidate, cur);
            showToast('已确认 ' + promoRecords.length + ' 条疑似推广/验证码为「必须静默」', 'ok');
          },
        }));
      }
      bulkHost.replaceChildren(...nodes);
    }
  }

  function buildRecordCardNode(candidate, label, r, promoSet) {
    const dec = label.recordLabels[r.recordId] || 'unset';
    const meta = label.recordAiMeta && label.recordAiMeta[r.recordId];
    const subjEl = el('span', { className: 'record-subject' });
    renderTextWithPills(subjEl, cleanDisplayText(r.subject) || '(无主题)', candidate.pseudonyms);

    const previewEl = el('div', { className: 'record-preview' });
    renderTextWithPills(previewEl, cleanDisplayText(r.body) || '(空正文)', candidate.pseudonyms);

    const reqCount = (label.requiredInfoSubstrings[r.recordId] || []).length;
    const isPromo = promoSet.has(r.recordId);

    const mkBtn = (val, text) => el('button', {
      type: 'button',
      className: 'dec-btn ' + val + (dec === val ? ' active' : ''),
      'data-decision': val,
      textContent: text,
      onClick: (e) => {
        e.stopPropagation();
        applyRecordDecision(candidate, label, r.recordId, val);
      },
    });

    const metaLeft = [];
    if (r.sender) metaLeft.push('发件人：' + r.sender);
    if (r.repository) metaLeft.push('仓库：' + r.repository);
    if (reqCount > 0) metaLeft.push('必含词 ' + reqCount + ' 个');

    const aiBadgeNode = meta
      ? el('span', {
        'data-role': 'ai-badge',
        className: meta.source === 'human' ? 'badge ok' : 'badge indigo',
        textContent: meta.source === 'human'
          ? '人工已确认'
          : ('AI 预标' + (meta.confidence ? ' · ' + (CONFIDENCE_LABELS[meta.confidence] || meta.confidence) : '')),
      })
      : null;

    return el('div', {
      className: 'record-card' + (state.focusedRecordId === r.recordId ? ' focused' : ''),
      'data-record-id': r.recordId,
      onClick: () => {
        state.focusedRecordId = r.recordId;
        syncFocusedCardRing(r.recordId);
        renderExternalBatchInspector(candidate, currentLabel(candidate) || label);
      },
    }, [
      el('div', { className: 'record-card-top' }, [
        el('div', { className: 'record-title-wrap' }, [
          el('span', { className: 'badge accent', textContent: connectorLabel(r.connector) }),
          isPromo ? el('span', { className: 'badge muted', textContent: '推广/验证码' }) : null,
          aiBadgeNode,
          subjEl,
        ]),
        el('span', { className: 'muted', title: formatTime(r.recordedAt, true), textContent: formatTime(r.recordedAt, false) }),
      ]),
      el('div', { className: 'record-meta' }, [
        el('span', { textContent: metaLeft.join(' · ') || '无附加发件人信息' }),
        el('span', { 'data-role': 'decision-badge', className: decisionBadgeClass(dec), textContent: DECISION_LABELS[dec] }),
      ]),
      meta && meta.reason ? el('div', { className: 'muted', style: 'margin-top:4px;color:#c7d2fe', textContent: 'AI 理由：' + meta.reason }) : null,
      previewEl,
      el('div', { className: 'record-actions' }, [
        mkBtn('must_alert', '1 通知'),
        mkBtn('grayscale', '2 灰度'),
        mkBtn('must_silent', '3 静默'),
        mkBtn('alert_on_repeat', '4 多次才通知'),
        meta && meta.source === 'ai'
          ? el('button', {
            type: 'button',
            className: 'dec-btn confirm-ai',
            'data-role': 'card-confirm-ai',
            textContent: '✓ 确认',
            onClick: (e) => {
              e.stopPropagation();
              confirmAiPrelabel(candidate, label, r.recordId);
            },
          })
          : null,
      ]),
    ]);
  }

  function renderBatchRecordsBody(candidate, label) {
    const liveLabel = currentLabel(candidate) || label;
    const body = document.getElementById('batch-records-body');
    if (!body || !liveLabel) return;
    body.replaceChildren();
    const filtered = getFilteredBatchRecords(candidate, liveLabel);
    if (!filtered.length) {
      body.appendChild(el('div', { className: 'empty-state', textContent: '当前筛选条件下没有匹配的外部记录，可切换来源或清空搜索关键词。' }));
      return;
    }

    if (!filtered.some((r) => r.recordId === state.focusedRecordId)) {
      state.focusedRecordId = filtered[0].recordId;
    }

    const promoSet = new Set(candidate.promoRecordIds || []);

    if (state.batchViewMode === 'single') {
      const idx = Math.max(0, filtered.findIndex((r) => r.recordId === state.focusedRecordId));
      const rec = filtered[idx];
      const dec = label.recordLabels[rec.recordId] || 'unset';
      const subjEl = el('div', { style: 'font-size:15px;font-weight:700' });
      renderTextWithPills(subjEl, cleanDisplayText(rec.subject) || '(无主题)', candidate.pseudonyms);
      const bodyEl = el('div', { className: 'single-view-body' });
      const shownText = state.showRawBody ? rec.body : (cleanDisplayText(rec.body) || rec.body);
      renderTextWithPills(bodyEl, shownText, candidate.pseudonyms);

      body.appendChild(el('div', { className: 'pager' }, [
        el('span', { textContent: '逐条速标：第 ' + (idx + 1) + ' / ' + filtered.length + ' 条（1/2/3/4 打标，Enter 确认 AI，J/K 切条）' }),
        el('div', { className: 'row' }, [
          el('button', {
            type: 'button',
            className: 'sm',
            disabled: idx <= 0,
            textContent: '上一条 (K)',
            onClick: () => stepFocusedBatchRecord(-1),
          }),
          el('button', {
            type: 'button',
            className: 'sm',
            disabled: idx >= filtered.length - 1,
            textContent: '下一条 (J)',
            onClick: () => stepFocusedBatchRecord(1),
          }),
        ]),
      ]));

      body.appendChild(el('div', { className: 'single-view-card' }, [
        el('div', { className: 'row-between' }, [
          el('div', { className: 'row' }, [
            el('span', { className: 'badge accent', textContent: connectorLabel(rec.connector) }),
            promoSet.has(rec.recordId) ? el('span', { className: 'badge muted', textContent: '推广/验证码' }) : null,
            el('span', { className: decisionBadgeClass(dec), textContent: DECISION_LABELS[dec] }),
          ]),
          el('span', { className: 'muted', textContent: formatTime(rec.recordedAt, true) }),
        ]),
        subjEl,
        el('div', { className: 'muted', textContent: [
          rec.sender ? '发件人：' + rec.sender : '',
          rec.repository ? '仓库：' + rec.repository : '',
          rec.direction ? '方向：' + (rec.direction === 'outbound' ? '我发出' : '收到') : '',
        ].filter(Boolean).join(' · ') }),
        bodyEl,
      ]));
      return;
    }

    const totalPages = Math.max(1, Math.ceil(filtered.length / BATCH_PAGE_SIZE));
    if (state.batchPage >= totalPages) state.batchPage = totalPages - 1;
    const start = state.batchPage * BATCH_PAGE_SIZE;
    const pageRecords = filtered.slice(start, start + BATCH_PAGE_SIZE);

    const buildPager = () => el('div', { className: 'pager' }, [
      el('span', { textContent: '第 ' + (state.batchPage + 1) + ' / ' + totalPages + ' 页 · 共 ' + filtered.length + ' 条（1/2/3/4 打标，Enter 确认 AI，J/K 切条）' }),
      el('div', { className: 'row' }, [
        el('button', {
          type: 'button',
          className: 'sm',
          disabled: state.batchPage <= 0,
          textContent: '上一页',
          onClick: () => {
            state.batchPage = Math.max(0, state.batchPage - 1);
            renderBatchRecordsBody(candidate, currentLabel(candidate) || liveLabel);
            const ws = document.getElementById('workspace');
            if (ws) ws.scrollTop = 0;
          },
        }),
        el('button', {
          type: 'button',
          className: 'sm',
          disabled: state.batchPage >= totalPages - 1,
          textContent: '下一页',
          onClick: () => {
            state.batchPage = Math.min(totalPages - 1, state.batchPage + 1);
            renderBatchRecordsBody(candidate, currentLabel(candidate) || liveLabel);
            const ws = document.getElementById('workspace');
            if (ws) ws.scrollTop = 0;
          },
        }),
      ]),
    ]);

    body.appendChild(buildPager());
    for (const r of pageRecords) {
      body.appendChild(buildRecordCardNode(candidate, liveLabel, r, promoSet));
    }
    if (pageRecords.length >= 6) {
      body.appendChild(buildPager());
    }
  }

  function renderExternalBatchShell(workspace, candidate, label) {
    const liveLabel = currentLabel(candidate) || label;
    workspace.replaceChildren();
    const searchInput = el('input', {
      id: 'batch-search-input',
      type: 'search',
      className: 'grow',
      placeholder: '搜索主题、发件人、仓库或清洗后的正文…',
      value: state.batchSearch,
      onInput: (e) => {
        const cur = currentLabel(candidate) || liveLabel;
        state.batchSearch = e.target.value;
        state.batchPage = 0;
        renderBatchFilterBars(candidate, cur);
        renderBatchRecordsBody(candidate, cur);
      },
    });

    const sticky = el('div', { className: 'center-sticky' }, [
      el('div', { className: 'mode-tabs', id: 'batch-mode-tabs' }),
      el('div', { id: 'batch-review-slot' }),
      el('div', { className: 'chip-row', id: 'batch-connector-tabs' }),
      el('div', { className: 'row' }, [
        el('div', { className: 'chip-row', id: 'batch-decision-chips', style: 'flex:1 1 auto' }),
        searchInput,
      ]),
      el('div', { className: 'row', id: 'batch-bulk-bar' }),
    ]);
    workspace.appendChild(sticky);
    workspace.appendChild(el('div', { className: 'center-body', id: 'batch-records-body' }));

    renderBatchModeTabs(candidate, liveLabel);
    renderBatchReviewBanner(candidate, liveLabel);
    renderBatchFilterBars(candidate, liveLabel);
    renderBatchRecordsBody(candidate, liveLabel);
  }
`
}
