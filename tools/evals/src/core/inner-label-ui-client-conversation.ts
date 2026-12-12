export function buildConversationViewSnippet(): string {
  return String.raw`
  const CONV_PAGE_SIZE = 50;

  function isTurnLong(text) {
    if (!text) return false;
    if (text.length > 400) return true;
    return text.split('\n').length > 6;
  }

  function verdictBadgeClass(verdict) {
    if (verdict === 'good') return 'badge ok';
    if (isBadTurnVerdict(verdict)) return 'badge alert';
    if (verdict === 'skip') return 'badge muted';
    return 'badge muted';
  }

  function verdictBtnTone(verdict) {
    if (verdict === 'good') return 'good';
    if (verdict === 'skip') return 'skip';
    if (verdict === 'bad_incomplete' || verdict === 'bad_missed_autonomy') return 'warn';
    return 'bad';
  }

  function ensureTurnLabel(liveLabel, turnIndex, role) {
    if (!liveLabel.turnLabels) liveLabel.turnLabels = {};
    const key = String(turnIndex);
    if (!liveLabel.turnLabels[key]) {
      liveLabel.turnLabels[key] = {
        turnIndex,
        role: role === 'subsession' ? 'subsession' : 'assistant',
        verdict: 'good',
      };
    }
    return liveLabel.turnLabels[key];
  }

  function markTurnHuman(tl) {
    if (!tl.aiMeta) {
      tl.aiMeta = { source: 'human', curatedForHuman: false };
    } else {
      tl.aiMeta = { ...tl.aiMeta, source: 'human', curatedForHuman: false };
    }
  }

  function getFilteredTurns(candidate, label) {
    const liveLabel = currentLabel(candidate) || label;
    const turnLabels = (liveLabel && liveLabel.turnLabels) || {};
    const q = (state.convSearch || '').trim().toLowerCase();
    const out = [];
    for (let i = 0; i < candidate.turns.length; i++) {
      const turn = candidate.turns[i];
      const tl = turnLabels[String(i)];
      if (state.convRoleFilter === 'curated') {
        if (!isAgentReplyTurn(turn) || !(tl && tl.aiMeta && tl.aiMeta.curatedForHuman === true && tl.aiMeta.source === 'ai')) continue;
      } else if (state.convRoleFilter === 'assistant') {
        if (turn.role !== 'assistant') continue;
      } else if (state.convRoleFilter === 'subsession') {
        if (turn.role !== 'subsession') continue;
      } else if (state.convRoleFilter === 'bad') {
        if (!isAgentReplyTurn(turn) || !(tl && isBadTurnVerdict(tl.verdict))) continue;
      } else if (state.convRoleFilter === 'labeled') {
        if (!isAgentReplyTurn(turn) || !(tl && tl.verdict && tl.verdict !== 'skip')) continue;
      }
      if (q) {
        const hay = ((turn.text || '') + '\n' + (tl && tl.aiMeta && tl.aiMeta.reason ? tl.aiMeta.reason : '') + '\n' + (tl && tl.expectedActionNote ? tl.expectedActionNote : '')).toLowerCase();
        if (!hay.includes(q)) continue;
      }
      out.push({ index: i, turn });
    }
    return out;
  }

  function getFilteredAgentTurns(candidate, label) {
    return getFilteredTurns(candidate, label).filter((entry) => isAgentReplyTurn(entry.turn));
  }

  function findPrecedingUserTurn(candidate, turnIndex) {
    for (let i = turnIndex - 1; i >= 0; i--) {
      const t = candidate.turns[i];
      if (t && t.role === 'user' && t.text && t.text.trim()) {
        return { index: i, turn: t };
      }
    }
    return null;
  }

  function syncFocusedTurnRing(nextIndex) {
    const prev = document.querySelector('.turn-card.agent-reply.focused');
    if (prev) prev.classList.remove('focused');
    if (nextIndex === null || nextIndex === undefined) return null;
    const next = document.querySelector('.turn-card.agent-reply[data-turn-index="' + nextIndex + '"]');
    if (next) next.classList.add('focused');
    return next;
  }

  function updateTurnCardInPlace(turnIndex, tl) {
    const card = document.querySelector('.turn-card.agent-reply[data-turn-index="' + turnIndex + '"]');
    if (!card) return;
    const badge = card.querySelector('[data-role="turn-verdict-badge"]');
    if (badge) {
      badge.className = verdictBadgeClass(tl ? tl.verdict : null);
      badge.textContent = tl && tl.verdict ? (TURN_VERDICT_LABELS[tl.verdict] || tl.verdict) : '未评判';
    }
    const aiBadge = card.querySelector('[data-role="turn-ai-badge"]');
    if (aiBadge && tl && tl.aiMeta) {
      aiBadge.className = tl.aiMeta.source === 'human' ? 'badge ok' : 'badge indigo';
      aiBadge.textContent = tl.aiMeta.source === 'human'
        ? '人工已确认'
        : ('AI 预标' + (tl.aiMeta.confidence ? ' · ' + (CONFIDENCE_LABELS[tl.aiMeta.confidence] || tl.aiMeta.confidence) : ''));
    }
    const confirmBtn = card.querySelector('[data-role="turn-confirm-ai"]');
    if (confirmBtn && tl && tl.aiMeta && tl.aiMeta.source === 'human') confirmBtn.remove();
    const btns = card.querySelectorAll('button[data-verdict]');
    for (const btn of btns) {
      btn.classList.toggle('active', Boolean(tl && btn.getAttribute('data-verdict') === tl.verdict));
    }
  }

  function focusTurnInConversation(candidate, label, turnIndex, shouldScrollIntoView) {
    const liveLabel = currentLabel(candidate) || label;
    state.focusedTurnIndex = turnIndex;
    const filtered = getFilteredTurns(candidate, liveLabel);
    const pos = filtered.findIndex((e) => e.index === turnIndex);
    if (!state.convShowAllPages && pos !== -1) {
      const targetPage = Math.floor(pos / CONV_PAGE_SIZE);
      if (targetPage !== state.convPage) {
        state.convPage = targetPage;
        renderConvTurnsBody(candidate, liveLabel);
      } else {
        const card = syncFocusedTurnRing(turnIndex);
        if (card && shouldScrollIntoView) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    } else {
      const card = syncFocusedTurnRing(turnIndex);
      if (card && shouldScrollIntoView) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    renderConversationInspector(candidate, liveLabel);
  }

  function pickNextAgentTurn(agentTurns, liveLabel, currentTurnIndex) {
    const curPos = agentTurns.findIndex((e) => e.index === currentTurnIndex);
    const map = (liveLabel && liveLabel.turnLabels) || {};
    const needsWork = (entry) => {
      const tl = map[String(entry.index)];
      return !tl || (tl.aiMeta && tl.aiMeta.source === 'ai');
    };
    for (let i = curPos + 1; i < agentTurns.length; i++) {
      if (needsWork(agentTurns[i])) return agentTurns[i];
    }
    for (let i = 0; i < curPos; i++) {
      if (needsWork(agentTurns[i])) return agentTurns[i];
    }
    return curPos + 1 < agentTurns.length ? agentTurns[curPos + 1] : null;
  }

  function finalizeTurnMutation(candidate, liveLabel, turnIndex, prevAgentPos, allowAdvance) {
    scheduleSave(candidate.candidateId);
    updateOverallProgress();
    renderSidebarList();
    renderConvFilterBar(candidate, liveLabel);

    const nextFiltered = getFilteredTurns(candidate, liveLabel);
    const stillVisible = nextFiltered.some((e) => e.index === turnIndex);
    if (!stillVisible) {
      const ws = document.getElementById('workspace');
      const savedScroll = ws ? ws.scrollTop : 0;
      const nextAgentTurns = nextFiltered.filter((e) => isAgentReplyTurn(e.turn));
      const nextTarget = nextAgentTurns[Math.min(Math.max(prevAgentPos, 0), Math.max(nextAgentTurns.length - 1, 0))] || null;
      state.focusedTurnIndex = nextTarget ? nextTarget.index : null;
      const maxPage = Math.max(0, Math.ceil(nextFiltered.length / CONV_PAGE_SIZE) - 1);
      if (state.convPage > maxPage) state.convPage = maxPage;
      renderConvTurnsBody(candidate, liveLabel);
      if (ws) ws.scrollTop = savedScroll;
      renderConversationInspector(candidate, liveLabel);
      return;
    }

    const tl = liveLabel.turnLabels && liveLabel.turnLabels[String(turnIndex)];
    updateTurnCardInPlace(turnIndex, tl);

    if (allowAdvance && state.autoAdvance) {
      const nextAgentTurns = nextFiltered.filter((e) => isAgentReplyTurn(e.turn));
      if (nextAgentTurns.length > 1) {
        const nextEntry = pickNextAgentTurn(nextAgentTurns, liveLabel, turnIndex);
        if (nextEntry && nextEntry.index !== turnIndex) {
          focusTurnInConversation(candidate, liveLabel, nextEntry.index, true);
          return;
        }
      }
    }
    renderConversationInspector(candidate, liveLabel);
  }

  function applyTurnVerdict(candidate, label, turnIndex, verdict) {
    const liveLabel = currentLabel(candidate) || label;
    if (!liveLabel) return;
    const turn = candidate.turns[turnIndex];
    if (!isAgentReplyTurn(turn)) return;
    const prevAgentTurns = getFilteredAgentTurns(candidate, liveLabel);
    const prevPos = prevAgentTurns.findIndex((e) => e.index === turnIndex);

    const tl = ensureTurnLabel(liveLabel, turnIndex, turn.role);
    tl.verdict = verdict;
    if (verdict === 'bad_missed_autonomy' && !tl.expectedBehavior) {
      tl.expectedBehavior = 'supervisor_auto_handle';
    } else if (verdict === 'bad_unnecessary_ask' && !tl.expectedBehavior) {
      tl.expectedBehavior = 'deliver_autonomously';
    }
    markTurnHuman(tl);
    liveLabel.status = 'labeled';
    state.focusedTurnIndex = turnIndex;
    finalizeTurnMutation(candidate, liveLabel, turnIndex, prevPos, true);
  }

  function confirmTurnAiPrelabel(candidate, label, turnIndex) {
    const liveLabel = currentLabel(candidate) || label;
    if (!liveLabel || !liveLabel.turnLabels) return false;
    const tl = liveLabel.turnLabels[String(turnIndex)];
    if (!tl || !tl.aiMeta || tl.aiMeta.source !== 'ai') return false;
    const prevAgentTurns = getFilteredAgentTurns(candidate, liveLabel);
    const prevPos = prevAgentTurns.findIndex((e) => e.index === turnIndex);
    markTurnHuman(tl);
    liveLabel.status = 'labeled';
    state.focusedTurnIndex = turnIndex;
    finalizeTurnMutation(candidate, liveLabel, turnIndex, prevPos, true);
    showToast('已确认 #' + (turnIndex + 1) + ' 回复的 AI 预标', 'ok');
    return true;
  }

  function stepFocusedConvTurn(delta) {
    const candidate = currentCandidate();
    if (!candidate || candidate.kind !== 'conversation_replay') return;
    const liveLabel = currentLabel(candidate);
    if (!liveLabel) return;
    const agentTurns = getFilteredAgentTurns(candidate, liveLabel);
    if (!agentTurns.length) return;
    const curPos = agentTurns.findIndex((e) => e.index === state.focusedTurnIndex);
    const nextPos = curPos === -1
      ? 0
      : Math.max(0, Math.min(agentTurns.length - 1, curPos + delta));
    focusTurnInConversation(candidate, liveLabel, agentTurns[nextPos].index, true);
  }

  function renderConvReviewBanner(candidate, label) {
    const liveLabel = currentLabel(candidate) || label;
    const slot = document.getElementById('conv-review-slot');
    if (!slot || !liveLabel) return;
    slot.replaceChildren();
    if (!liveLabel.needsReview) return;
    slot.appendChild(el('div', { className: 'review-banner' }, [
      el('span', {
        textContent: '待复核：该对话内容已更新或经历黑名单替换，请复核后再编译。',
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
          renderConvReviewBanner(candidate, cur);
          showToast('已标记为复核完成', 'ok');
        },
      }),
    ]));
  }

  function renderConvFilterBar(candidate, label) {
    const liveLabel = currentLabel(candidate) || label;
    const tabsHost = document.getElementById('conv-filter-tabs');
    const bulkHost = document.getElementById('conv-bulk-bar');
    if (!tabsHost || !liveLabel) return;
    const stats = convTurnStats(candidate, liveLabel);

    const filterItems = [
      ['curated', '重点待复核回复', stats.curatedAiCount, ' curated'],
      ['all', '全部回合', stats.totalTurns, ''],
      ['assistant', '仅主会话助手', stats.assistantCount, ''],
      ['subsession', '仅子会话 Agent', stats.subsessionCount, ''],
      ['bad', '问题回复', stats.badCount, ''],
      ['labeled', '已标回复', stats.labeledCount, ''],
    ];

    tabsHost.replaceChildren(...filterItems.map(([key, title, count, extraCls]) =>
      el('button', {
        type: 'button',
        className: 'chip-btn' + extraCls + (state.convRoleFilter === key ? ' active' : ''),
        textContent: title + ' (' + count + ')',
        onClick: () => {
          const cur = currentLabel(candidate) || liveLabel;
          state.convRoleFilter = key;
          state.convPage = 0;
          const agents = getFilteredAgentTurns(candidate, cur);
          if (agents.length && !agents.some((e) => e.index === state.focusedTurnIndex)) {
            state.focusedTurnIndex = agents[0].index;
          }
          renderConvFilterBar(candidate, cur);
          renderConvTurnsBody(candidate, cur);
          renderConversationInspector(candidate, cur);
        },
      }),
    ));

    if (bulkHost) {
      const nodes = [
        el('button', {
          type: 'button',
          className: 'chip-btn' + (state.convExpandAll ? ' active' : ''),
          textContent: state.convExpandAll ? '收起长消息' : '展开全部长消息',
          onClick: () => {
            const cur = currentLabel(candidate) || liveLabel;
            state.convExpandAll = !state.convExpandAll;
            state.convExpandedTurns.clear();
            renderConvFilterBar(candidate, cur);
            renderConvTurnsBody(candidate, cur);
          },
        }),
        stats.totalTurns > CONV_PAGE_SIZE
          ? el('button', {
            type: 'button',
            className: 'chip-btn' + (state.convShowAllPages ? ' active' : ''),
            textContent: state.convShowAllPages ? '分页浏览 (50条/页)' : '显示全部回合',
            onClick: () => {
              const cur = currentLabel(candidate) || liveLabel;
              state.convShowAllPages = !state.convShowAllPages;
              renderConvFilterBar(candidate, cur);
              renderConvTurnsBody(candidate, cur);
            },
          })
          : null,
        el('label', { className: 'check-row', style: 'font-size:12px;margin-left:4px' }, [
          el('input', {
            type: 'checkbox',
            checked: state.autoAdvance,
            onChange: (e) => { state.autoAdvance = e.target.checked; },
          }),
          el('span', { textContent: '打标后自动下一条' }),
        ]),
      ];

      if (stats.nonCuratedAiCount > 0) {
        nodes.push(el('button', {
          type: 'button',
          className: 'sm confirm-ai',
          textContent: '一键确认其余 AI 预标回复 (' + stats.nonCuratedAiCount + ')',
          onClick: () => {
            const cur = currentLabel(candidate) || liveLabel;
            const map = cur.turnLabels || {};
            let confirmed = 0;
            for (const tl of Object.values(map)) {
              if (tl && tl.aiMeta && tl.aiMeta.source === 'ai' && !tl.aiMeta.curatedForHuman) {
                markTurnHuman(tl);
                confirmed++;
              }
            }
            if (!confirmed) return;
            cur.status = 'labeled';
            scheduleSave(candidate.candidateId);
            updateOverallProgress();
            renderSidebarList();
            renderConvFilterBar(candidate, cur);
            renderConvTurnsBody(candidate, cur);
            renderConversationInspector(candidate, cur);
            showToast('已批量确认 ' + confirmed + ' 条非重点 AI 预标回复', 'ok');
          },
        }));
      }
      bulkHost.replaceChildren(...nodes);
    }
  }

  function buildAgentReplyCard(candidate, liveLabel, entry) {
    const { index, turn } = entry;
    const turnKey = candidate.candidateId + ':' + index;
    const tl = liveLabel.turnLabels && liveLabel.turnLabels[String(index)];
    const isExpanded = state.convExpandAll || state.convExpandedTurns.has(turnKey);
    const longTurn = isTurnLong(turn.text);
    const isSub = turn.role === 'subsession';
    const roleText = isSub ? '子会话 Agent' : '主会话助手';
    const roleBadgeCls = isSub ? 'badge purple' : 'badge accent';

    const bodyEl = el('div', { className: 'turn-body' + (longTurn && !isExpanded ? ' collapsed' : '') });
    renderTextWithPills(bodyEl, turn.text || '', candidate.pseudonyms);

    const mkVerdictBtn = (val, text) => el('button', {
      type: 'button',
      className: 'verdict-btn ' + verdictBtnTone(val) + (tl && tl.verdict === val ? ' active' : ''),
      'data-verdict': val,
      textContent: text,
      onClick: (e) => {
        e.stopPropagation();
        applyTurnVerdict(candidate, liveLabel, index, val);
      },
    });

    const aiBadgeNode = tl && tl.aiMeta
      ? el('span', {
        'data-role': 'turn-ai-badge',
        className: tl.aiMeta.source === 'human' ? 'badge ok' : 'badge indigo',
        textContent: tl.aiMeta.source === 'human'
          ? '人工已确认'
          : ('AI 预标' + (tl.aiMeta.confidence ? ' · ' + (CONFIDENCE_LABELS[tl.aiMeta.confidence] || tl.aiMeta.confidence) : '')),
      })
      : null;

    const card = el('div', {
      className: 'turn-card agent-reply role-' + turn.role + (state.focusedTurnIndex === index ? ' focused' : ''),
      'data-turn-index': index,
      onClick: () => {
        const cur = currentLabel(candidate) || liveLabel;
        state.focusedTurnIndex = index;
        syncFocusedTurnRing(index);
        renderConversationInspector(candidate, cur);
      },
    }, [
      el('div', { className: 'row-between' }, [
        el('div', { className: 'row' }, [
          el('span', { className: roleBadgeCls, textContent: roleText + ' #' + (index + 1) }),
          el('span', {
            'data-role': 'turn-verdict-badge',
            className: verdictBadgeClass(tl ? tl.verdict : null),
            textContent: tl && tl.verdict ? (TURN_VERDICT_LABELS[tl.verdict] || tl.verdict) : '未评判',
          }),
          aiBadgeNode,
          tl && tl.memoryAction && tl.memoryAction !== 'none'
            ? el('span', { className: 'badge warn', textContent: TURN_MEMORY_LABELS[tl.memoryAction] || tl.memoryAction })
            : null,
        ]),
        el('div', { className: 'row' }, [
          turn.timestamp ? el('span', { className: 'muted', title: formatTime(turn.timestamp, true), textContent: formatTime(turn.timestamp, false) }) : null,
          longTurn
            ? el('button', {
              type: 'button',
              className: 'xs ghost',
              textContent: isExpanded ? '收起' : '展开全文 (' + (turn.text || '').length + '字)',
              onClick: (e) => {
                e.stopPropagation();
                if (isExpanded) state.convExpandedTurns.delete(turnKey);
                else state.convExpandedTurns.add(turnKey);
                renderConvTurnsBody(candidate, currentLabel(candidate) || liveLabel);
              },
            })
            : null,
        ]),
      ]),
      tl && tl.aiMeta && tl.aiMeta.reason
        ? el('div', { className: 'muted', style: 'margin-top:5px;color:#c7d2fe', textContent: 'AI 理由：' + tl.aiMeta.reason })
        : null,
      bodyEl,
      el('div', { className: 'verdict-bar' }, [
        mkVerdictBtn('good', '1 好回复'),
        mkVerdictBtn('bad_unnecessary_ask', '2 过度反问'),
        mkVerdictBtn('bad_incomplete', '3 推进不彻底'),
        mkVerdictBtn('bad_wrong_action', '4 动作有误'),
        mkVerdictBtn('skip', '5 跳过'),
        tl && tl.aiMeta && tl.aiMeta.source === 'ai'
          ? el('button', {
            type: 'button',
            className: 'verdict-btn confirm-ai',
            'data-role': 'turn-confirm-ai',
            textContent: '✓ 确认',
            onClick: (e) => {
              e.stopPropagation();
              confirmTurnAiPrelabel(candidate, liveLabel, index);
            },
          })
          : null,
      ]),
    ]);

    if (state.convRoleFilter !== 'all') {
      const prevUser = findPrecedingUserTurn(candidate, index);
      if (prevUser) {
        const ctxKey = candidate.candidateId + ':ctx:' + prevUser.index;
        const ctxExpanded = state.convExpandAll || state.convExpandedTurns.has(ctxKey);
        const ctxText = prevUser.turn.text || '';
        const ctxLong = ctxText.length > 260;
        const ctxBody = el('div', { style: 'margin-top:3px;white-space:pre-wrap;word-break:break-word' });
        renderTextWithPills(ctxBody, !ctxExpanded && ctxLong ? ctxText.slice(0, 260) + '…' : ctxText, candidate.pseudonyms);
        return el('div', { className: 'turn-pair-wrap' }, [
          el('div', { className: 'turn-context-prompt' }, [
            el('div', { className: 'row-between' }, [
              el('span', { style: 'font-weight:600;color:#93c5fd', textContent: '触发用户输入 #' + (prevUser.index + 1) }),
              ctxLong
                ? el('button', {
                  type: 'button',
                  className: 'xs ghost',
                  textContent: ctxExpanded ? '收起' : '展开输入',
                  onClick: () => {
                    if (ctxExpanded) state.convExpandedTurns.delete(ctxKey);
                    else state.convExpandedTurns.add(ctxKey);
                    renderConvTurnsBody(candidate, currentLabel(candidate) || liveLabel);
                  },
                })
                : null,
            ]),
            ctxBody,
          ]),
          card,
        ]);
      }
    }
    return card;
  }

  function buildTurnCardNode(candidate, liveLabel, entry) {
    const { index, turn } = entry;
    if (isAgentReplyTurn(turn)) {
      return buildAgentReplyCard(candidate, liveLabel, entry);
    }
    const turnKey = candidate.candidateId + ':' + index;
    const isTool = turn.role === 'tool';
    const isExpanded = state.convExpandAll || state.convExpandedTurns.has(turnKey);
    const roleText = ROLE_LABELS[turn.role] || turn.role;
    const roleBadgeCls = turn.role === 'user' ? 'badge accent' : 'badge muted';

    if (isTool && !isExpanded) {
      const singleLine = (turn.text || '').replace(/\s+/g, ' ').trim();
      const preview = singleLine.length > 84 ? singleLine.slice(0, 84) + '…' : (singleLine || '(空)');
      return el('div', {
        className: 'turn-card role-tool',
        onClick: () => {
          state.convExpandedTurns.add(turnKey);
          renderConvTurnsBody(candidate, currentLabel(candidate) || liveLabel);
        },
      }, [
        el('div', { className: 'turn-compact-row' }, [
          el('span', { className: roleBadgeCls, textContent: roleText }),
          el('span', { className: 'muted', textContent: '#' + (index + 1) }),
          el('span', { className: 'turn-compact-preview', textContent: preview }),
          el('span', { className: 'muted', textContent: formatTime(turn.timestamp, false) }),
          el('button', { type: 'button', className: 'xs ghost', textContent: '展开' }),
        ]),
      ]);
    }

    const longTurn = !isTool && isTurnLong(turn.text);
    const bodyEl = el('div', { className: 'turn-body' + (longTurn && !isExpanded ? ' collapsed' : '') });
    renderTextWithPills(bodyEl, turn.text || '', candidate.pseudonyms);

    return el('div', { className: 'turn-card role-' + turn.role }, [
      el('div', { className: 'row-between' }, [
        el('div', { className: 'row' }, [
          el('span', { className: roleBadgeCls, textContent: roleText }),
          el('span', { className: 'muted', textContent: '#' + (index + 1) }),
        ]),
        el('div', { className: 'row' }, [
          turn.timestamp ? el('span', { className: 'muted', title: formatTime(turn.timestamp, true), textContent: formatTime(turn.timestamp, false) }) : null,
          (isTool || longTurn)
            ? el('button', {
              type: 'button',
              className: 'xs ghost',
              textContent: isExpanded ? '收起' : '展开全文 (' + (turn.text || '').length + '字)',
              onClick: () => {
                if (isExpanded) state.convExpandedTurns.delete(turnKey);
                else state.convExpandedTurns.add(turnKey);
                renderConvTurnsBody(candidate, currentLabel(candidate) || liveLabel);
              },
            })
            : null,
        ]),
      ]),
      bodyEl,
    ]);
  }

  function renderConvTurnsBody(candidate, label) {
    const liveLabel = currentLabel(candidate) || label;
    const body = document.getElementById('conv-turns-body');
    if (!body || !liveLabel) return;
    body.replaceChildren();

    const memList = candidate.activeMemory || [];
    body.appendChild(el('details', { className: 'memory-capsule', open: memList.length > 0 && memList.length <= 2 }, [
      el('summary', { textContent: '初始记忆胶囊 (' + memList.length + ')' }),
      memList.length
        ? el('div', {}, memList.map((m) =>
          el('div', { className: 'memory-capsule-item' }, [
            el('div', { className: 'row-between' }, [
              el('div', { className: 'row' }, [
                el('span', { className: 'badge accent', textContent: MEMORY_CATEGORY_LABELS[m.category] || m.category }),
                el('strong', { textContent: m.factKey }),
              ]),
              el('span', { className: 'muted', textContent: 'ID: ' + m.id }),
            ]),
            el('div', { style: 'margin-top:4px', textContent: m.content }),
          ]),
        ))
        : el('div', { className: 'muted', style: 'margin-top:6px', textContent: '本对话开始时无预置记忆条目。' }),
    ]));

    const filtered = getFilteredTurns(candidate, liveLabel);
    if (!filtered.length) {
      body.appendChild(el('div', { className: 'empty-state', textContent: '当前筛选条件下没有匹配的回复或回合，可切换「全部回合」查看完整上下文。' }));
      return;
    }

    const visibleAgents = filtered.filter((e) => isAgentReplyTurn(e.turn));
    if (visibleAgents.length && !visibleAgents.some((e) => e.index === state.focusedTurnIndex)) {
      state.focusedTurnIndex = visibleAgents[0].index;
    }

    const totalPages = state.convShowAllPages ? 1 : Math.max(1, Math.ceil(filtered.length / CONV_PAGE_SIZE));
    if (state.convPage >= totalPages) state.convPage = totalPages - 1;
    const slice = state.convShowAllPages
      ? filtered
      : filtered.slice(state.convPage * CONV_PAGE_SIZE, (state.convPage + 1) * CONV_PAGE_SIZE);

    const buildPager = () => el('div', { className: 'pager' }, [
      el('span', {
        textContent: (state.convShowAllPages
          ? '显示全部 ' + filtered.length + ' 条'
          : '第 ' + (state.convPage + 1) + ' / ' + totalPages + ' 页 · 共 ' + filtered.length + ' 条')
          + '（快捷键 1–5 评判回复，Enter 确认 AI，J/K 切换回复）',
      }),
      !state.convShowAllPages && totalPages > 1
        ? el('div', { className: 'row' }, [
          el('button', {
            type: 'button',
            className: 'sm',
            disabled: state.convPage <= 0,
            textContent: '上一页',
            onClick: () => {
              state.convPage = Math.max(0, state.convPage - 1);
              renderConvTurnsBody(candidate, currentLabel(candidate) || liveLabel);
              const ws = document.getElementById('workspace');
              if (ws) ws.scrollTop = 0;
            },
          }),
          el('button', {
            type: 'button',
            className: 'sm',
            disabled: state.convPage >= totalPages - 1,
            textContent: '下一页',
            onClick: () => {
              state.convPage = Math.min(totalPages - 1, state.convPage + 1);
              renderConvTurnsBody(candidate, currentLabel(candidate) || liveLabel);
              const ws = document.getElementById('workspace');
              if (ws) ws.scrollTop = 0;
            },
          }),
        ])
        : null,
    ]);

    body.appendChild(buildPager());
    for (const entry of slice) {
      body.appendChild(buildTurnCardNode(candidate, liveLabel, entry));
    }
    if (!state.convShowAllPages && totalPages > 1 && slice.length >= 8) {
      body.appendChild(buildPager());
    }
  }

  function renderConversationShell(workspace, candidate, label) {
    const liveLabel = currentLabel(candidate) || label;
    workspace.replaceChildren();
    const searchInput = el('input', {
      id: 'conv-search-input',
      type: 'search',
      className: 'grow',
      placeholder: '搜索对话内容或 AI 评判理由…',
      value: state.convSearch,
      onInput: (e) => {
        const cur = currentLabel(candidate) || liveLabel;
        state.convSearch = e.target.value;
        state.convPage = 0;
        renderConvTurnsBody(candidate, cur);
      },
    });

    workspace.appendChild(el('div', { className: 'center-sticky' }, [
      el('div', { id: 'conv-review-slot' }),
      el('div', { className: 'row' }, [
        el('div', { className: 'chip-row', id: 'conv-filter-tabs', style: 'flex:1 1 auto' }),
        searchInput,
      ]),
      el('div', { className: 'row', id: 'conv-bulk-bar' }),
    ]));
    workspace.appendChild(el('div', { className: 'center-body', id: 'conv-turns-body' }));

    renderConvReviewBanner(candidate, liveLabel);
    renderConvFilterBar(candidate, liveLabel);
    renderConvTurnsBody(candidate, liveLabel);
  }
`
}
