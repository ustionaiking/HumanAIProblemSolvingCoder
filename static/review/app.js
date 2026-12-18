/* 浏览器界面层。所有文本通过 textContent / createElement 渲染，不使用 innerHTML。 */
(function () {
  'use strict';
  const C = window.CodingCore;
  const STORAGE_KEY = 'process-coding-lab-v1';
  const $ = id => document.getElementById(id);
  let state = C.sampleState();
  let selectedId = state.records[0] && state.records[0].id;
  let videoURL = null;
  let dirty = false;
  let dialogData = null;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }
  function notify(message, type) {
    $('notice').textContent = message;
    $('notice').className = 'notice' + (type ? ' ' + type : '');
  }
  function selected() { return state.records.find(r => r.id === selectedId) || null; }
  function nextId() {
    const numbers = state.records.map(r => /^R(\d+)$/.exec(r.id)).filter(Boolean).map(m => Number(m[1]));
    return 'R' + String(Math.max(0, ...numbers) + 1).padStart(4, '0');
  }
  function markDirty() {
    dirty = true;
    $('saveBtn').textContent = '保存至本机 *';
  }
  function counts() {
    const eligible = state.records.filter(r => r.role === '学生');
    const reviewed = eligible.filter(r => r.status === 'reviewed');
    return { eligible: eligible.length, reviewed: reviewed.length, pending: eligible.length - reviewed.length };
  }
  function render() {
    const c = counts();
    $('recordCount').textContent = state.records.length + ' 条';
    $('progressText').textContent = '已复核 ' + c.reviewed + ' / ' + c.eligible + '（学生）';
    $('sequenceCount').textContent = '序列 ' + C.buildSequence(state).length + ' 条';
    $('progressBar').style.width = (c.eligible ? c.reviewed / c.eligible * 100 : 0) + '%';
    renderList();
    renderTranscript();
    renderReview();
  }
  function renderList() {
    const list = $('recordList');
    list.replaceChildren();
    const pendingOnly = $('pendingOnly').checked;
    const role = $('roleFilter').value;
    const filtered = C.filterPendingRecords(state, pendingOnly, role);
    if (!filtered.length) list.append(el('div', 'no-results', '没有符合条件的记录'));
    filtered.forEach(r => {
      const b = el('button', 'record-item' + (r.id === selectedId ? ' active' : ''));
      const meta = el('div', 'record-meta');
      meta.append(el('span', '', C.formatTime(r.start)));
      if (r.speakerId) meta.append(el('span', 'speaker-chip', r.speakerId));
      meta.append(el('span', 'record-id', r.id));
      const text = el('div', 'record-text', r.text);
      text.append(el('span', 'role-chip', r.role));
      b.append(meta, text);
      b.addEventListener('click', () => selectRecord(r.id));
      list.append(b);
    });
  }
  function renderTranscript() {
    const box = $('transcript');
    box.replaceChildren();
    if (!state.records.length) { box.append(el('div', 'no-results', '导入 SRT / JSON，或载入虚构示例')); return; }
    state.records.forEach(r => {
      const row = el('article', 'utterance' + (r.id === selectedId ? ' active' : ''));
      const time = el('div');
      const stamp = el('div', 'u-time', C.formatTime(r.start) + ' – ' + C.formatTime(r.end));
      stamp.title = '点击回看本片段';
      stamp.addEventListener('click', event => { event.stopPropagation(); seekTo(r.start); });
      time.append(stamp);
      time.append(el('span', 'u-role', r.role));
      if (r.speakerId) time.append(el('span', 'speaker-chip', r.speakerId));
      const text = el('div', 'u-text', r.text);
      const status = el('div', 'u-status ' + (r.status === 'reviewed' ? 'reviewed' : r.role !== '学生' ? 'nonstudent' : ''), r.status === 'reviewed' ? '已复核' : r.role === '学生' ? '待复核' : '不计入');
      row.append(time, text, status);
      row.addEventListener('click', () => selectRecord(r.id));
      box.append(row);
    });
  }
  function renderReview() {
    const r = selected();
    $('reviewEmpty').hidden = !!r;
    $('reviewForm').hidden = !r;
    if (!r) { $('selectedTime').textContent = '未选择'; return; }
    $('selectedTime').textContent = C.formatTime(r.start) + ' – ' + C.formatTime(r.end);
    $('detailRole').textContent = r.role + ' · ' + r.id;
    $('detailTime').textContent = C.formatTime(r.start);
    $('detailText').textContent = r.text;
    $('roleSelect').value = r.role;
    $('roleWarning').hidden = r.role === '学生';
    $('codeSelect').value = r.status === 'reviewed' ? r.humanCode : '';
    $('codeSelect').disabled = r.role !== '学生';
    $('reviewBtn').disabled = r.role !== '学生';
    $('noteInput').value = r.note || '';
    $('reviewBadge').textContent = r.role !== '学生' ? '不计入学生行为' : r.status === 'reviewed' ? '已复核' : '待复核';
    $('reviewBadge').className = 'badge' + (r.status === 'reviewed' ? ' done' : '');
    $('jumpBtn').disabled = !videoURL;
    const body = $('suggestionBody');
    body.replaceChildren();
    if ($('blindMode').checked) {
      $('suggestionSource').textContent = '盲编中';
      body.textContent = '所有建议已隐藏。请独立查看原话并完成人工定码；关闭盲编后可恢复显示。';
    } else if (!r.suggestion) {
      body.textContent = '尚未生成建议。可应用离线规则示例，或另行导入模型建议。';
      $('suggestionSource').textContent = '';
    } else {
      $('suggestionSource').textContent = r.suggestion.source + ' · 非最终结果';
      body.append(el('strong', '', r.suggestion.code), el('div', '', r.suggestion.rationale), el('blockquote', '', '证据：' + r.suggestion.evidence));
    }
  }
  function selectRecord(id) {
    selectedId = id;
    renderList(); renderTranscript(); renderReview();
    const row = Array.from($('transcript').children).find((n, i) => state.records[i] && state.records[i].id === id);
    if (row) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  function setState(value) {
    state = C.validateState(value);
    if (!state.records.some(r => r.id === selectedId)) selectedId = state.records[0] ? state.records[0].id : null;
    markDirty(); render();
  }
  function resetReview() {
    const r = selected(); if (!r) return;
    if (r.role !== '学生') return;
    const code = $('codeSelect').value;
    if (!code) { notify('请先选择人工定码。', 'error'); return; }
    r.humanCode = code;
    r.status = 'reviewed';
    r.note = $('noteInput').value;
    markDirty(); render();
    notify('已确认 ' + r.id + ' 的人工复核；请点击“保存至本机”持久保存。', 'success');
  }
  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      dirty = false; $('saveBtn').textContent = '保存至本机';
      notify('已保存到本机浏览器。完整 JSON 导出可作为独立备份。', 'success');
    } catch (e) { notify('保存失败：' + e.message + '。请改用完整 JSON 导出。', 'error'); }
  }
  function restore() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) { notify('本机没有可恢复的存档。', 'error'); return; }
      state = C.validateState(JSON.parse(raw));
      selectedId = state.records[0] ? state.records[0].id : null;
      dirty = false; $('saveBtn').textContent = '保存至本机';
      render(); notify('已恢复本机存档。', 'success');
    } catch (e) { notify('恢复失败：' + e.message, 'error'); }
  }
  async function readFile(file) {
    if (!file) throw new Error('未选择文件');
    return file.text();
  }
  function download(name, text, type) {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const a = el('a'); a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function showOutput(title, hint, text, filename, type) {
    $('dialogTitle').textContent = title;
    $('dialogHint').textContent = hint;
    $('dialogOutput').value = text;
    dialogData = { filename, type };
    $('outputDialog').showModal();
  }
  function applyRules() {
    if (!state.records.length) { notify('没有可处理的记录。', 'error'); return; }
    state.records.forEach(r => { r.suggestion = C.ruleSuggestion(r); });
    markDirty(); render();
    notify('已应用 ' + state.records.length + ' 条离线规则示例。规则不是模型，所有建议仍需人工复核。', 'success');
  }
  function exportPrompt() {
    const prompt = C.buildPrompt(state);
    showOutput('离线少样本提示包', '工具未连接任何模型。提示包含定义、正反例、上下文、记录 ID 与 JSON 返回格式；请研究人员自行评估数据外传风险。', JSON.stringify(prompt, null, 2), 'process-coding-prompt.json', 'application/json;charset=utf-8');
  }
  function importModelFile(file) {
    readFile(file).then(text => {
      const result = C.importModelSuggestions(state, JSON.parse(text));
      markDirty(); render();
      notify('已严格导入 ' + result.accepted + ' 条模型建议；保留 ' + result.preserved + ' 条已复核记录的人工结果、备注与状态。', 'success');
    }).catch(e => notify('模型建议导入失败，未写入任何建议：' + e.message, 'error'));
  }
  function importVSSFile(file) {
    readFile(file).then(text => {
      const next = C.importVideoSpeakerStudio(JSON.parse(text));
      if (dirty && !confirm('导入 VSS 分段将替换当前记录，是否继续？')) return;
      setState(next);
      notify('已导入 VSS 分段 ' + next.records.length + ' 条：秒已换成毫秒，保留原始说话人编号，角色一律未知待核。', 'success');
    }).catch(e => notify('VSS 分段导入失败，整批退回且未覆盖当前项目：' + e.message, 'error'));
  }
  function importRTTMFile(file) {
    readFile(file).then(text => {
      const report = C.alignRTTM(state, text);
      markDirty(); render();
      notify('RTTM 对齐完成：唯一归属 ' + report.unique + ' 条、并列留空 ' + report.tied + ' 条、无重叠留空 ' + report.missing + ' 条。仅预填说话人编号，未改角色与人工码。', 'success');
    }).catch(e => notify('RTTM 对齐失败，未写入任何数据：' + e.message, 'error'));
  }
  function compareFile(file) {
    readFile(file).then(text => {
      const report = C.compareProjects(state, JSON.parse(text));
      const summary = {
        '甲项目': report.titleA, '乙项目': report.titleB,
        '片段计数': report.counts,
        '配对覆盖率': report.coverage.toFixed(3),
        '原始一致率': report.rawAgreement == null ? null : report.rawAgreement.toFixed(4),
        '期望一致率': report.expectedAgreement == null ? null : report.expectedAgreement.toFixed(4),
        'Cohen κ': report.cohensKappa == null ? '不可估计' : report.cohensKappa.toFixed(4),
        'κ 说明': report.kappaNote || '可估计',
        '具体分歧': report.disagreements,
        '未配对': report.details.unmatched,
        '内容错位': report.details.mismatched,
        '未复核': report.details.unreviewed,
        '非学生': report.details.nonStudent,
        '乙中未被配对': report.details.unmatchedInB
      };
      showOutput('双人复核比较（只读）', '当前项目为甲，乙为只读对照文件；本次比较不修改甲的任何记录。只有两边均复核的学生片段参与 κ。', JSON.stringify(summary, null, 2), 'reviewer-comparison.json', 'application/json;charset=utf-8');
      notify('已完成只读比较：原始一致率 ' + (report.rawAgreement == null ? '—' : report.rawAgreement.toFixed(2)) + '，Cohen κ ' + (report.cohensKappa == null ? '不可估计' : report.cohensKappa.toFixed(2)) + '。', 'success');
    }).catch(e => notify('对照比较失败，未修改当前项目：' + e.message, 'error'));
  }
  function seekTo(ms) {
    if (!videoURL) { notify('请先选择本地 MP4。', 'error'); return; }
    const video = $('video');
    if (!Number.isFinite(video.duration)) { notify('视频尚未就绪，请稍后重试。', 'error'); return; }
    video.currentTime = Math.min(C.videoSeconds(ms), Math.max(0, video.duration - 0.05));
    video.play().catch(() => {});
    $('videoStatus').textContent = '定位到 ' + C.formatTime(ms);
  }
  function setup() {
    C.TAXONOMY.forEach(group => {
      const g = el('optgroup'); g.label = group.group;
      group.codes.forEach(c => { const o = el('option', '', c.code); o.value = c.code; g.append(o); });
      $('codeSelect').append(g);
    });
    const special = el('optgroup'); special.label = '其他';
    ['无法判断', '无关'].forEach(code => { const o = el('option', '', code); o.value = code; special.append(o); });
    $('codeSelect').append(special);
    C.ROLES.forEach(role => { const o = el('option', '', role); o.value = role; $('roleSelect').append(o); });
    $('saveBtn').addEventListener('click', save);
    $('restoreBtn').addEventListener('click', restore);
    $('reviewBtn').addEventListener('click', resetReview);
    $('resetBtn').addEventListener('click', () => {
      const r = selected(); if (!r || r.role !== '学生') return;
      r.status = 'pending'; r.humanCode = null; r.note = '';
      markDirty(); render(); notify('已撤销 ' + r.id + ' 的人工复核。');
    });
    $('roleSelect').addEventListener('change', () => {
      const r = selected(); if (!r) return;
      if (r.role === $('roleSelect').value) return;
      const cleared = r.status === 'reviewed' || r.humanCode;
      r.role = $('roleSelect').value;
      // 角色变化后旧建议的依据已失效，统一清空，避免恢复备份时出现角色冲突。
      r.suggestion = null;
      if (r.role !== '学生') { r.status = 'pending'; r.humanCode = null; }
      markDirty(); render();
      notify('角色已更新。' + (cleared && r.role !== '学生' ? '原人工结果已清除，避免误计为学生行为。' : ''), r.role !== '学生' ? 'error' : '');
    });
    $('noteInput').addEventListener('input', () => { const r = selected(); if (r) { r.note = $('noteInput').value; markDirty(); } });
    $('pendingOnly').addEventListener('change', renderList);
    $('roleFilter').addEventListener('change', renderList);
    $('blindMode').addEventListener('change', () => { renderReview(); notify($('blindMode').checked ? '盲编已开启：所有建议均隐藏，已有建议仍保留在本机数据中。' : '盲编已关闭：建议恢复显示。'); });
    $('sampleBtn').addEventListener('click', () => { if (dirty && !confirm('载入示例会替换当前未保存内容，是否继续？')) return; setState(C.sampleState()); notify('已载入明确标注的虚构示例，不对应任何真实学生。', 'success'); });
    $('rulesBtn').addEventListener('click', applyRules);
    $('promptBtn').addEventListener('click', exportPrompt);
    $('modelBtn').addEventListener('click', () => $('modelInput').click());
    $('modelInput').addEventListener('change', e => {
      const file = e.target.files[0];
      if (file) importModelFile(file);
      // 清空 value，允许再次选择同一个文件。
      e.target.value = '';
    });
    $('srtInput').addEventListener('change', async e => {
      try {
        const rows = C.parseSRT(await readFile(e.target.files[0]));
        let sequence = Math.max(0, ...state.records.map(r => Number((/^R(\d+)$/.exec(r.id) || [0, 0])[1])));
        const records = rows.map(row => { const id = 'R' + String(++sequence).padStart(4, '0'); return { ...row, id, status: 'pending', humanCode: null, note: '', suggestion: null }; });
        if (dirty && !confirm('导入 SRT 将替换当前记录，是否继续？')) return;
        state = C.validateState({ title: 'SRT 导入会话', records }); selectedId = records[0] ? records[0].id : null;
        markDirty(); render(); notify('已导入 ' + records.length + ' 条 SRT 字幕，角色默认为“未知”，全部待核。', 'success');
      } catch (err) { notify('SRT 导入失败：' + err.message, 'error'); }
      e.target.value = '';
    });
    $('jsonInput').addEventListener('change', async e => {
      try {
        if (dirty && !confirm('导入 JSON 将替换当前记录，是否继续？')) return;
        setState(JSON.parse(await readFile(e.target.files[0]))); notify('已导入并校验完整 JSON。', 'success');
      } catch (err) { notify('JSON 导入失败：' + err.message, 'error'); }
      e.target.value = '';
    });
    $('vssInput').addEventListener('change', e => { const file = e.target.files[0]; if (file) importVSSFile(file); e.target.value = ''; });
    $('rttmInput').addEventListener('change', e => { const file = e.target.files[0]; if (file) importRTTMFile(file); e.target.value = ''; });
    $('compareInput').addEventListener('change', e => { const file = e.target.files[0]; if (file) compareFile(file); e.target.value = ''; });
    $('videoInput').addEventListener('change', e => {
      const file = e.target.files[0]; if (!file) return;
      if (videoURL) URL.revokeObjectURL(videoURL);
      videoURL = URL.createObjectURL(file);
      $('video').src = videoURL; $('video').load();
      $('videoEmpty').hidden = true;
      $('videoStatus').textContent = file.name + ' · 仅本地播放';
      notify('MP4 已在本机载入，不会上传。');
      e.target.value = '';
    });
    $('jumpBtn').addEventListener('click', () => { const r = selected(); if (r) seekTo(r.start); });
    $('fullBtn').addEventListener('click', () => showOutput('完整项目 JSON', '包含所有记录、角色、建议、人工结果和备注。可作为备份重新导入。', JSON.stringify(state, null, 2), 'process-coding-project.json', 'application/json;charset=utf-8'));
    $('csvBtn').addEventListener('click', () => {
      const text = C.sequenceCSV(state);
      showOutput('已复核学生行为序列', 'UTF-8 BOM CSV；仅包含已复核且属于有效行为码的学生记录，排除“无法判断”和“无关”，按时间排序并保留记录 ID。已对公式前缀做安全处理。', text, 'reviewed-student-sequence.csv', 'text/csv;charset=utf-8');
    });
    $('sequenceBtn').addEventListener('click', () => showOutput('可追溯学生行为序列', '仅展示已复核且属于有效行为码的学生记录，排除“无法判断”和“无关”；时间为毫秒，同时提供可读时间。', JSON.stringify(C.buildSequence(state), null, 2), 'reviewed-student-sequence.json', 'application/json;charset=utf-8'));
    $('closeDialog').addEventListener('click', () => $('outputDialog').close());
    $('copyBtn').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText($('dialogOutput').value); notify('内容已复制。', 'success'); }
      catch (e) { notify('复制失败，请手动选择文本复制：' + e.message, 'error'); }
    });
    $('downloadBtn').addEventListener('click', () => { if (dialogData) download(dialogData.filename, $('dialogOutput').value, dialogData.type); });
    render();
  }
  setup();
})();
