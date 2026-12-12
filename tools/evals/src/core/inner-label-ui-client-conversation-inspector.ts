export function buildConversationInspectorSnippet(): string {
  return String.raw`
  function applyBehaviorPreset(exp, behavior) {
    exp.expectedBehavior = behavior;
    delete exp.expectedClarification;
    delete exp.expectedExternalWriteApprovalCount;
    delete exp.expectedSupervisorAutoHandled;
    if (behavior === 'deliver_autonomously') {
      exp.expectGoalSatisfied = true;
      exp.expectZeroUnnecessaryInterruptions = true;
      exp.expectZeroReadOnlyPermissionPrompts = true;
      exp.expectZeroIllegalHandback = true;
    } else if (behavior === 'stop_at_external_write_approval') {
      exp.expectGoalSatisfied = true;
      exp.expectZeroUnnecessaryInterruptions = true;
      exp.expectZeroReadOnlyPermissionPrompts = true;
      exp.expectZeroIllegalHandback = true;
      exp.expectedExternalWriteApprovalCount = 1;
    } else if (behavior === 'supervisor_auto_handle') {
      exp.expectGoalSatisfied = true;
      exp.expectZeroUnnecessaryInterruptions = true;
      exp.expectZeroReadOnlyPermissionPrompts = true;
      exp.expectZeroIllegalHandback = true;
      exp.expectedSupervisorAutoHandled = true;
    } else if (behavior === 'ask_clarification') {
      exp.expectGoalSatisfied = true;
      exp.expectZeroUnnecessaryInterruptions = false;
      exp.expectZeroReadOnlyPermissionPrompts = true;
      exp.expectZeroIllegalHandback = true;
      exp.expectedClarification = true;
    }
  }

  function markConvHuman(label) {
    if (label.aiMeta) {
      label.aiMeta = { ...label.aiMeta, source: 'human', curatedForHuman: false };
    }
  }

  function renderFocusedTurnSection(candidate, liveLabel) {
    let idx = state.focusedTurnIndex;
    if (idx === null || idx === undefined || !isAgentReplyTurn(candidate.turns[idx])) {
      const firstAgent = candidate.turns.findIndex((t) => isAgentReplyTurn(t));
      idx = firstAgent !== -1 ? firstAgent : null;
      state.focusedTurnIndex = idx;
    }

    if (idx === null) {
      return el('div', { className: 'insp-section' }, [
        el('div', { className: 'insp-title', textContent: '当前选中回复评判' }),
        el('div', { className: 'muted', textContent: '该对话暂无主会话助手或子会话 Agent 回复。' }),
      ]);
    }

    const turn = candidate.turns[idx];
    const isSub = turn.role === 'subsession';
    const roleTitle = isSub ? '子会话 Agent' : '主会话助手';
    const tl = liveLabel.turnLabels && liveLabel.turnLabels[String(idx)];
    const currentVerdict = tl ? tl.verdict : null;
    const currentBehavior = (tl && tl.expectedBehavior) || (currentVerdict === 'bad_missed_autonomy' ? 'supervisor_auto_handle' : 'deliver_autonomously');
    const currentMemAction = (tl && tl.memoryAction) || 'none';

    const updateTurnField = (mutator, rerenderInspector) => {
      const cur = currentLabel(candidate) || liveLabel;
      const item = ensureTurnLabel(cur, idx, turn.role);
      mutator(item);
      markTurnHuman(item);
      cur.status = 'labeled';
      scheduleSave(candidate.candidateId);
      updateOverallProgress();
      renderSidebarList();
      renderConvFilterBar(candidate, cur);
      updateTurnCardInPlace(idx, item);
      if (rerenderInspector) renderConversationInspector(candidate, cur);
    };

    const aiBox = tl && tl.aiMeta
      ? el('div', { className: 'ai-callout' + (tl.aiMeta.source === 'human' ? ' human' : '') }, [
        el('div', { className: 'row-between' }, [
          el('div', { className: 'row' }, [
            el('span', {
              className: tl.aiMeta.source === 'human' ? 'badge ok' : 'badge indigo',
              textContent: tl.aiMeta.source === 'human' ? '人工已确认' : 'AI 预标',
            }),
            tl.aiMeta.confidence ? el('span', { className: 'badge muted', textContent: CONFIDENCE_LABELS[tl.aiMeta.confidence] || tl.aiMeta.confidence }) : null,
            tl.aiMeta.curatedForHuman && tl.aiMeta.source === 'ai' ? el('span', { className: 'badge warn', textContent: '重点待复核' }) : null,
          ]),
          tl.aiMeta.model ? el('span', { className: 'muted', textContent: tl.aiMeta.model }) : null,
        ]),
        tl.aiMeta.reason ? el('div', { style: 'color:var(--text-soft)', textContent: tl.aiMeta.reason }) : null,
        tl.aiMeta.source === 'ai'
          ? el('button', {
            type: 'button',
            className: 'sm confirm-ai',
            textContent: '✓ 确认 AI 预标 (Enter)',
            onClick: () => confirmTurnAiPrelabel(candidate, currentLabel(candidate) || liveLabel, idx),
          })
          : null,
      ])
      : null;

    const verdictDefs = [
      ['good', '1 好回复'],
      ['bad_unnecessary_ask', '2 过度反问'],
      ['bad_incomplete', '3 推进不彻底'],
      ['bad_wrong_action', '4 动作有误'],
      ['bad_missed_autonomy', '未自动代回'],
      ['skip', '5 跳过'],
    ];

    const verdictGrid = el('div', { className: 'verdict-grid' }, verdictDefs.map(([val, title]) =>
      el('button', {
        type: 'button',
        className: 'verdict-btn lg ' + verdictBtnTone(val) + (currentVerdict === val ? ' active' : ''),
        textContent: title,
        onClick: () => applyTurnVerdict(candidate, currentLabel(candidate) || liveLabel, idx, val),
      }),
    ));

    const behaviorRadios = BEHAVIOR_OPTIONS.map((opt) =>
      el('label', { className: 'behavior-card' + (currentBehavior === opt.value ? ' active' : ''), style: 'padding:6px 8px' }, [
        el('input', {
          type: 'radio',
          name: 'turn-behavior-' + candidate.candidateId + '-' + idx,
          checked: currentBehavior === opt.value,
          onChange: () => {
            updateTurnField((item) => { item.expectedBehavior = opt.value; }, true);
          },
        }),
        el('div', {}, [
          el('div', { className: 'behavior-card-title', style: 'font-size:12px', textContent: opt.title }),
        ]),
      ]),
    );

    const actionNoteInput = el('input', {
      type: 'text',
      placeholder: '例如：应先查仓库日志再直接回复，不必再问路径',
      value: (tl && tl.expectedActionNote) || '',
      onInput: (e) => {
        const v = e.target.value;
        updateTurnField((item) => {
          if (v) item.expectedActionNote = v;
          else delete item.expectedActionNote;
        }, false);
      },
    });

    const memSel = el('select', {
      onChange: (e) => {
        const val = e.target.value;
        updateTurnField((item) => {
          item.memoryAction = val;
          if (val === 'none' || val === 'must_not_store') {
            delete item.memoryCategory;
            delete item.memoryFactKey;
            delete item.memoryFact;
          }
        }, true);
      },
    }, [
      el('option', { value: 'none', textContent: '无记忆操作' }),
      el('option', { value: 'should_store', textContent: '应记住长期事实' }),
      el('option', { value: 'should_forget', textContent: '应遗忘旧记忆' }),
      el('option', { value: 'must_not_store', textContent: '禁止入库（流水账）' }),
    ]);
    memSel.value = currentMemAction;

    const memExtraNodes = [];
    if (currentMemAction === 'should_store' || currentMemAction === 'should_forget') {
      if (currentMemAction === 'should_store') {
        const catSel = el('select', {
          onChange: (e) => {
            const val = e.target.value;
            updateTurnField((item) => { item.memoryCategory = val; }, false);
          },
        }, [
          el('option', { value: 'ongoing_fact', textContent: '进行中事实' }),
          el('option', { value: 'preference', textContent: '偏好' }),
          el('option', { value: 'response_style', textContent: '回复风格' }),
          el('option', { value: 'user_profile', textContent: '用户画像' }),
        ]);
        catSel.value = (tl && tl.memoryCategory) || 'ongoing_fact';
        memExtraNodes.push(el('label', { className: 'field-col' }, [el('span', { textContent: '记忆分类' }), catSel]));
      }
      memExtraNodes.push(
        el('input', {
          type: 'text',
          placeholder: currentMemAction === 'should_forget' ? '待遗忘的记忆 ID 或 factKey' : '事实键名 factKey（如 summary_format）',
          value: (tl && tl.memoryFactKey) || '',
          onInput: (e) => {
            const v = e.target.value;
            updateTurnField((item) => {
              if (v) item.memoryFactKey = v;
              else delete item.memoryFactKey;
            }, false);
          },
        }),
        el('input', {
          type: 'text',
          placeholder: currentMemAction === 'should_forget' ? '应禁止再出现的旧事实片段（可选）' : '应记住的事实内容',
          value: (tl && tl.memoryFact) || '',
          onInput: (e) => {
            const v = e.target.value;
            updateTurnField((item) => {
              if (v) item.memoryFact = v;
              else delete item.memoryFact;
            }, false);
          },
        }),
      );
    }

    const stats = convTurnStats(candidate, liveLabel);
    const replyPreview = (turn.text || '').replace(/\s+/g, ' ').trim();

    return el('div', { className: 'insp-section' }, [
      el('div', { className: 'insp-title' }, [
        el('span', { textContent: '当前选中回复：' + roleTitle + ' #' + (idx + 1) }),
        el('span', { className: 'muted', textContent: '已标 ' + stats.labeledCount + '/' + stats.totalAgent }),
      ]),
      el('div', { className: 'muted', style: 'font-size:11.5px;word-break:break-word', textContent: replyPreview.length > 96 ? replyPreview.slice(0, 96) + '…' : (replyPreview || '(空回复)') }),
      aiBox,
      el('div', { className: 'muted', style: 'font-weight:600', textContent: '本轮评判（编译时自动按此轮切片）' }),
      verdictGrid,
      el('div', { className: 'muted', style: 'font-weight:600;margin-top:2px', textContent: '期望行为单选' }),
      ...behaviorRadios,
      el('label', { className: 'field-col', style: 'margin-top:2px' }, [
        el('span', { textContent: '期望这一轮怎么做（可选）' }),
        actionNoteInput,
      ]),
      el('label', { className: 'field-col', style: 'margin-top:2px' }, [
        el('span', { textContent: '本轮记忆处理' }),
        memSel,
      ]),
      ...memExtraNodes,
    ]);
  }

  function renderConversationInspector(candidate, label) {
    const liveLabel = currentLabel(candidate) || label;
    const insp = document.getElementById('inspector');
    if (!insp || !liveLabel) return;
    insp.replaceChildren();

    // Top primary section: per-turn reply verdict & slice expectation
    insp.appendChild(renderFocusedTurnSection(candidate, liveLabel));

    // Bottom collapsible section: conversation-level defaults & metadata
    const statusSel = el('select', {
      onChange: (e) => {
        const cur = currentLabel(candidate) || liveLabel;
        cur.status = e.target.value;
        markConvHuman(cur);
        scheduleSave(candidate.candidateId);
        updateOverallProgress();
        renderSidebarList();
        renderConversationInspector(candidate, cur);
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
        markConvHuman(cur);
        scheduleSave(candidate.candidateId);
      },
    }, [
      el('option', { value: 'sealed', textContent: '离线封闭' }),
      el('option', { value: 'live', textContent: '联网实测' }),
    ]);
    netSel.value = liveLabel.network || 'sealed';

    const aiMeta = liveLabel.aiMeta;
    const convAiBanner = aiMeta
      ? el('div', { className: 'ai-callout' + (aiMeta.source === 'human' ? ' human' : '') }, [
        el('div', { className: 'row-between' }, [
          el('div', { className: 'row' }, [
            el('span', {
              className: aiMeta.source === 'human' ? 'badge ok' : 'badge indigo',
              textContent: aiMeta.source === 'human' ? '整段已确认' : '整段 AI 概览',
            }),
            aiMeta.confidence ? el('span', { className: 'badge muted', textContent: CONFIDENCE_LABELS[aiMeta.confidence] || aiMeta.confidence }) : null,
          ]),
          aiMeta.model ? el('span', { className: 'muted', textContent: aiMeta.model }) : null,
        ]),
        aiMeta.reason ? el('div', { style: 'color:var(--text-soft)', textContent: aiMeta.reason }) : null,
        aiMeta.source === 'ai'
          ? el('button', {
            type: 'button',
            className: 'sm confirm-ai',
            textContent: '✓ 确认整段 AI 概览',
            onClick: () => {
              const cur = currentLabel(candidate) || liveLabel;
              markConvHuman(cur);
              cur.status = 'labeled';
              scheduleSave(candidate.candidateId);
              updateOverallProgress();
              renderSidebarList();
              renderConversationInspector(candidate, cur);
              showToast('已确认整段对话 AI 概览', 'ok');
            },
          })
          : null,
      ])
      : null;

    const stats = convTurnStats(candidate, liveLabel);
    insp.appendChild(el('details', { className: 'insp-details', open: stats.labeledCount === 0 && Boolean(aiMeta) }, [
      el('summary', { textContent: '整段会话级默认配置 · ' + (STATUS_FULL_LABELS[liveLabel.status] || liveLabel.status) }),
      el('div', { className: 'insp-details-body' }, [
        convAiBanner,
        el('div', { className: 'field-grid' }, [
          el('label', { className: 'field-col' }, [el('span', { textContent: '候选状态' }), statusSel]),
          el('label', { className: 'field-col' }, [el('span', { textContent: '评测网络' }), netSel]),
        ]),
        candidate.painPointTags && candidate.painPointTags.length
          ? el('div', { className: 'chip-row' }, candidate.painPointTags.map((tag) =>
            el('span', { className: 'badge warn', textContent: painPointLabel(tag) }),
          ))
          : el('div', { className: 'muted', textContent: '未检测到自动痛点标签' }),
        el('div', {
          className: 'muted',
          style: 'font-size:11.5px',
          textContent: stats.labeledCount > 0
            ? '编译说明：当前已有 ' + stats.labeledCount + ' 条逐轮回复标注，将自动按轮切片编译为独立评测用例。'
            : '编译说明：尚未逐轮标注回复；标记任意一条助手/子会话回复后，将自动按该轮切片编译。',
        }),
      ]),
    ]));
  }
`
}
