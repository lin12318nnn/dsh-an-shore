  // --- 可靠发件箱：本地编号、顺序递进、回执状态持久化 ---
  // 这段只存手机端状态，不改 World 原始记录。状态含义：
  // local       尚未拿到服务端编号（未送出或网络状态未知）
  // accepted    服务端已经受理，等待第一次非排队回执
  // delivered   已经离开插件队列，输入已递进 World，等待回答
  // done        回答已收口
  // failed      递进失败，输入没有确认送达
  // cancelled   用户取消排队，输入没有递进
  var OUTBOX_KEY = 'an.outbox.v3:' + currentWorld();
  var LEGACY_OUTBOX_KEY = 'an.outbox.v2:' + currentWorld();
  var DRAFT_KEY = 'an.draft:' + currentWorld();
  var transfers = new Set();
  var postBusy = false;
  var outboxBlocked = false;
  var nextSeq = 0;
  var MAX_OUTBOX = 20;
  var UNKNOWN_RETRY_WINDOW = 23 * 60 * 60 * 1000;
  var delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  // 连发合并：把一句长话分几段发的，停手后合并成一条递给她，免得她对着每段「秒回」一遍。
  // 最后一段之后静等 2.2 秒再发；最多合并 9 秒（防止一直续下去永远发不出去）。
  var MERGE_WAIT_MS = 2200;
  var MERGE_MAX_MS = 9000;
  var mergeHold = { id: '', until: 0, startedAt: 0, timer: null };
  var MERGE_TIP = '连发中 · 停手后合成一条发给她';
  function endMergeHold() {
    if (mergeHold.timer) { clearTimeout(mergeHold.timer); mergeHold.timer = null; }
    mergeHold.id = ''; mergeHold.until = 0; mergeHold.startedAt = 0;
  }
  function scheduleMergeFlush() {
    if (mergeHold.timer) clearTimeout(mergeHold.timer);
    mergeHold.timer = setTimeout(function () {
      endMergeHold();
      scheduleNext();
    }, Math.max(0, mergeHold.until - Date.now()));
  }

  function newClientId(prefix) {
    return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  }
  async function checkedJSON(r) {
    const v = await r.json().catch(() => ({}));
    if (!r.ok && !(r.status === 404 && v.status === 'unknown')) {
      throw Object.assign(new Error(v.error || 'HTTP ' + r.status), { status: r.status });
    }
    return v;
  }
  async function requestJSON(path, opts) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 15000);
    try { return await checkedJSON(await fetch(path, { cache: 'no-store', ...opts, signal: ctl.signal })); }
    finally { clearTimeout(t); }
  }
  function cleanItem(x, index) {
    if (!x || typeof x.text !== 'string' || !x.text) return null;
    const item = { ...x };
    const validId = typeof item.id === 'string' && item.id;
    if (!validId) item.id = 'unconfirmed-' + index;
    item.at = Number.isSafeInteger(item.at) && item.at > 0 && item.at <= Date.now() ? item.at : 0;
    item.seq = Number.isSafeInteger(item.seq) && item.seq > 0 ? item.seq : (item.at * 1000 + index + 1);
    item.recordKey = typeof item.recordKey === 'string' && item.recordKey ? item.recordKey : item.id;
    item.legacy = item.legacy === true;
    item.phase = item.phase || (item.replyText ? 'done' : item.job ? 'accepted' : 'local');
    if (!validId || (item.job && typeof item.job !== 'string')) {
      item.phase = 'conflict';
      item.replyError = '旧消息缺少有效编号，请先核对聊天记录';
    }
    return item;
  }
  function phaseRank(phase) {
    return ({ local: 0, sending: 1, unknown: 2, accepted: 3, handing: 3, delivered: 4,
      done: 5, failed: 5, cancelled: 5, 'reply-error': 5, 'unknown-stopped': 5, conflict: 6 })[phase] ?? 0;
  }
  function normalizeOutbox(items) {
    const groups = new Map();
    for (const item of items) {
      const group = groups.get(item.id) || [];
      group.push(item); groups.set(item.id, group);
    }
    const normalized = [];
    for (const [id, group] of groups) {
      const jobs = [...new Set(group.map(one => one.job).filter(Boolean))];
      const terminalPhases = [...new Set(group.map(one => one.phase).filter(phase =>
        ['done', 'failed', 'cancelled', 'reply-error', 'unknown-stopped'].includes(phase)))];
      const sameMessage = group.every(one => one.text === group[0].text);
      const compatibleJobs = jobs.length <= 1;
      const compatibleTerminal = terminalPhases.length <= 1;
      if (group.length === 1 || (sameMessage && compatibleJobs && compatibleTerminal)) {
        const winner = group.reduce((a, b) => phaseRank(b.phase) > phaseRank(a.phase) ? b : a);
        const item = { ...group[0], ...winner, recordKey: winner.phase === 'conflict' ? winner.recordKey : id };
        if (!item.job && jobs.length) item.job = jobs[0];
        if (!item.replyText) item.replyText = group.find(one => one.replyText)?.replyText;
        if (!item.replyError) item.replyError = group.find(one => one.replyError)?.replyError;
        item.legacy = group.some(one => one.legacy);
        normalized.push(item);
        continue;
      }
      group.forEach((item, index) => {
        item.recordKey = item.recordKey !== id && !group.some(other => other !== item && other.recordKey === item.recordKey)
          ? item.recordKey : id + '::conflict::' + index;
        item.phase = 'conflict';
        item.replyError = '发送编号重复但内容或任务不一致，已暂停自动处理';
        normalized.push(item);
      });
    }
    return normalized.sort((a, b) => a.seq - b.seq || a.at - b.at || a.recordKey.localeCompare(b.recordKey));
  }
  function loadOutbox(key) {
    try {
      const raw = JSON.parse(localStorage.getItem(key || OUTBOX_KEY) || '[]');
      if (!Array.isArray(raw)) return [];
      return normalizeOutbox(raw.map(cleanItem).filter(Boolean));
    } catch { return []; }
  }
  function persistOutbox(list) {
    try {
      localStorage.setItem(OUTBOX_KEY, JSON.stringify(list.map(x => {
        const item = { id: x.id, text: x.text, at: x.at, seq: x.seq, phase: x.phase };
        item.recordKey = x.recordKey || x.id;
        if (x.job) item.job = x.job;
        if (x.replyText) item.replyText = String(x.replyText).slice(0, 32000);
        if (x.replyError) item.replyError = String(x.replyError).slice(0, 500);
        if (x.cancelled) item.cancelled = true;
        if (x.attempts) item.attempts = x.attempts;
        if (x.retryAs) item.retryAs = x.retryAs;
        if (x.legacy) item.legacy = true;
        return item;
      })));
      return true;
    } catch { toast('本机空间不足，无法保存发件箱'); return false; }
  }
  function storeOutbox(item, drop) {
    if (outboxBlocked) { toast('发件箱未能恢复，原消息仍保留在本机'); return false; }
    const list = loadOutbox();
    const recordKey = item.recordKey || item.id;
    const index = list.findIndex(x => x.recordKey === recordKey);
    if (drop) {
      if (index >= 0) list.splice(index, 1);
      return persistOutbox(list);
    }
    if (index >= 0) list.splice(index, 1, { ...item, recordKey }); else list.push({ ...item, recordKey });
    list.sort((a, b) => a.seq - b.seq || a.at - b.at);
    return persistOutbox(list);
  }
  function saveDraft() {
    try { if (input.value) localStorage.setItem(DRAFT_KEY, input.value); else localStorage.removeItem(DRAFT_KEY); return true; }
    catch { toast('无法保存本机草稿'); return false; }
  }
  function appendDraft(text) {
    if (!text) return;
    navigate('chat');
    input.value += (input.value ? '\n' : '') + text;
    const saved = saveDraft(); autosize(); input.focus();
    if (saved) toast('已放进草稿，可编辑后再发');
    return saved;
  }
  try { input.value = localStorage.getItem(DRAFT_KEY) || ''; } catch {}
  autosize();
  input.addEventListener('input', saveDraft);

  function actionIn(parent, label, fn) {
    if (!parent) return null;
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'retry'; btn.textContent = label;
    btn.addEventListener('click', e => {
      e.stopPropagation();
      Promise.resolve(fn(btn)).catch(error => toast(error?.message || '操作失败'));
    });
    parent.appendChild(btn); return btn;
  }
  function findOutboxBubble(item) {
    const recordKey = item.recordKey || item.id;
    const bubbles = Array.from(log.querySelectorAll('.row.me .bubble'));
    const own = bubbles.filter(one => one.getAttribute('data-outbox-record') === recordKey);
    if (own.length === 1) return own[0];
    if (item.phase === 'conflict') return null;
    // 历史里的同文、同编号都可能有多条。只绑定唯一匹配且未被占用的气泡。
    const matches = bubbles.filter(one => !one.dataset.outboxRecord &&
      one.dataset.outboxId === item.id && one.dataset.raw === item.text &&
      (!one.dataset.jobId || one.dataset.jobId === item.job));
    return matches.length === 1 ? matches[0] : null;
  }
  function renderMine(item) {
    let b = findOutboxBubble(item);
    if (!b) b = paint(item.text, true, 'pending', item.at);
    b.setAttribute('data-outbox-id', item.id);
    b.setAttribute('data-outbox-record', item.recordKey || item.id);
    if (item.job) b.setAttribute('data-job-id', item.job);
    return b;
  }
  function setOutboxState(item, text, kind) {
    const b = renderMine(item);
    b.classList.toggle('pending', kind === 'pending' || kind === 'sending' || kind === 'unknown');
    b.classList.toggle('outbox-failed', kind === 'failed' || kind === 'cancelled' || kind === 'conflict');
    // 操作按钮挂在同一个气泡里。离开排队后，取消按钮必须消失，避免点到过期操作。
    if (kind !== 'pending' || !/排队/.test(String(text || ''))) {
      b.querySelectorAll('.retry').forEach(one => one.remove());
      delete b.dataset.cancelAction;
    }
    let state = b.querySelector('.outbox-state');
    if (!state) { state = document.createElement('span'); state.className = 'outbox-state'; b.appendChild(state); }
    state.dataset.state = kind || ''; state.textContent = text; return b;
  }
  function removeOutboxState(item) {
    const b = findOutboxBubble(item); if (!b) return;
    b.classList.remove('pending'); const state = b.querySelector('.outbox-state'); if (state) state.remove();
    b.querySelectorAll('.retry').forEach(one => one.remove());
    delete b.dataset.cancelAction; delete b.dataset.actions;
  }
  function historyLinkConflict(item) {
    const linked = history.filter(one => one.t === 'me' && one.clientId === item.id);
    if (!linked.length) return '';
    if (!item.job) return '本机历史已有相同编号但发件箱没有任务编号，已暂停自动发送';
    const exact = linked.filter(one => one.job === item.job && one.text === item.text);
    if (exact.length === 1) return '';
    return '本机历史中的发送编号与当前任务不唯一，已暂停自动处理';
  }
  function hasHistoryFor(item) {
    const exact = history.filter(one => one.t === 'me' && one.clientId === item.id && one.text === item.text &&
      (!item.job || !one.job || one.job === item.job));
    if (exact.length !== 1) return false;
    if (item.job && !exact[0].job) {
      exact[0].job = item.job;
      saveHistory();
    }
    return true;
  }
  function historyStored(item) {
    try {
      const saved = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
      return Array.isArray(saved) && saved.some(one => one && one.t === 'me' && one.clientId === item.id && one.job === item.job && one.text === item.text) &&
        saved.some(one => one && one.t === 'her' && item.job && one.job === item.job);
    } catch { return false; }
  }
  // 只有首次回执确认已经离开插件队列，才写入本机历史，取消排队不会留下伪成功记录。
  function commitMine(item) {
    if (hasHistoryFor(item)) return;
    history.push({ t: 'me', text: item.text, at: item.at, clientId: item.id, job: item.job });
    saveHistory();
  }
  function displayReply(item, said, dock, thought) {
    const text = String(said || '').trim() || '（这轮没有文字）';
    const parts = splitSpeech(text);
    if (item.job && history.some(one => one.t === 'her' && one.job === item.job)) return;
    parts.forEach((part,index) => {
      const reply=bubble(part, false);
      reply.dataset.jobId=item.job;
      if(!index&&thought){
        const block=dock||thinkDock(reply.parentElement);
        reply.parentElement.prepend(block.el);
        block.done(thought);
      }
      history[history.length - 1].job = item.job;
    });
    saveHistory();
  }
  function isTerminal(item) { return ['done', 'failed', 'cancelled', 'reply-error', 'unknown-stopped', 'conflict'].includes(item.phase); }
  function actionableCount() { return loadOutbox().filter(item => !isTerminal(item)).length; }
  function predecessorBlocks(item) {
    return loadOutbox().some(one => one.seq < item.seq && !isTerminal(one) && (!one.job || one.phase === 'unknown'));
  }
  function nextLocal() { return loadOutbox().find(one => !one.job && one.phase === 'local'); }
  function retryWindowClosed(item) {
    const age = Date.now() - item.at;
    return !item.at || age < 0 || age >= UNKNOWN_RETRY_WINDOW;
  }
  function addRetryActions(item, message, unknown) {
    const retryExpired = unknown && !item.job && retryWindowClosed(item);
    if (retryExpired) message = '发送时间异常或已过重试时限，请先核对聊天记录';
    const b = setOutboxState(item, message, unknown ? 'unknown' : item.phase === 'failed' ? 'failed' : 'pending');
    const key = item.phase + ':' + Boolean(unknown) + ':' + retryExpired;
    if (b.dataset.actions === key) return b;
    b.dataset.actions = key;
    if (unknown) {
      if (item.job) {
        actionIn(b, '继续查回执', () => {
          b.dataset.actions = ''; item.phase = 'accepted'; storeOutbox(item); pollItem(item);
        });
      } else if (!retryExpired) {
        actionIn(b, '继续发送', () => {
          if (retryWindowClosed(item)) return addRetryActions(item, message, true);
          // 旧记录可能没有次数。标记为重试，以便离线等待后再次核对时间。
          if (!item.attempts) item.attempts = 1;
          b.dataset.actions = ''; item.phase = 'local'; storeOutbox(item); scheduleNext();
        });
      } else {
        actionIn(b, '核对后移到草稿', () => {
          if (!window.confirm('这条消息可能已在 World 出现。移到草稿前请先核对聊天记录，避免重复发送。')) return;
          if (appendDraft(item.text) && storeOutbox(item, true)) { b.closest('.row')?.remove(); scheduleNext(); }
        });
      }
      actionIn(b, '停止追踪', () => {
        item.phase = 'unknown-stopped'; item.replyError = '已停止追踪，送达状态未知'; storeOutbox(item);
        setOutboxState(item, item.replyError, 'failed');
        scheduleNext();
      });
    } else {
      actionIn(b, '重试', () => {
        // 明确失败的 job 在服务端有终态幂等记录，不能复用旧 clientId 建新 job。
        if (item.job) return retryFailedAsNew(item);
        b.dataset.actions = ''; item.phase = item.job ? 'accepted' : 'local'; item.replyError = ''; storeOutbox(item); scheduleNext();
      });
      actionIn(b, '放进草稿', () => {
        if (!window.confirm('这句未确认送达，将停止自动重试并放进草稿。')) return;
        if (appendDraft(item.text) && storeOutbox(item, true)) b.closest('.row')?.remove();
      });
    }
    return b;
  }
  function retryFailedAsNew(item) {
    if (item.retryAs) return;
    const list = loadOutbox();
    const seq = Math.max(nextSeq, ...list.map(one => one.seq || 0), 0) + 1;
    nextSeq = seq;
    const replacement = { id: newClientId('o'), text: item.text, at: Date.now(), seq, phase: 'local' };
    if (!storeOutbox(replacement)) return;
    item.retryAs = replacement.id;
    storeOutbox(item);
    setOutboxState(item, '已另建一条重新发送', 'failed');
    renderMine(replacement);
    setOutboxState(replacement, '重新发送 · 等待连接', 'pending');
    resume(replacement);
  }
  function markFailed(item, message, unknown) {
    if (unknown) {
      // 请求状态未知时停止自动重发。无 job 时保留同 clientId 给用户显式重试，
      // 有 job 时只允许手动再查回执，绝不创建第二条消息。
      item.phase = 'unknown'; item.replyError = message; storeOutbox(item);
      addRetryActions(item, message, true); return;
    }
    item.phase = 'failed'; item.replyError = message; storeOutbox(item);
    addRetryActions(item, '发送失败 · ' + message, false); scheduleNext();
  }
  async function postItem(item) {
    if (outboxBlocked || postBusy || item.job || item.phase !== 'local' || predecessorBlocks(item)) return;
    // 用户主动重试后仍可能离线或排队很久。首次离线发送不受重试时限影响。
    if ((item.attempts || item.legacy) && retryWindowClosed(item)) {
      markFailed(item, '送达状态未知，请先核对聊天记录', true);
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      item.phase = 'local'; storeOutbox(item);
      setOutboxState(item, '离线 · 已排队等待连接', 'pending');
      return;
    }
    item.phase = 'sending'; item.attempts = Number(item.attempts || 0) + 1;
    if (!storeOutbox(item)) return;
    postBusy = true;
    setOutboxState(item, '发送中 · 未确认送达', 'sending');
    try {
      const response = await requestJSON('say', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: item.text, clientId: item.id })
      });
      if (!response.id) throw new Error('未收到服务端编号');
      item.job = String(response.id); item.phase = 'accepted'; item.replyError = ''; storeOutbox(item);
      setOutboxState(item, '已受理 · 等待她回应', 'pending'); postBusy = false; scheduleNext(); pollItem(item);
    } catch (error) {
      postBusy = false; const status = Number(error?.status || 0);
      if (status >= 400 && status < 500) markFailed(item, error.message || '服务端拒绝', false);
      else markFailed(item, '发送状态未知，保留编号等待重试', true);
    }
  }
  async function pollItem(item) {
    if (outboxBlocked || transfers.has(item.id) || !item.job || isTerminal(item)) return;
    let dock;
    transfers.add(item.id); let failures = 0; setOutboxState(item, '已受理 · 正在等回执', 'pending');
    try {
      for (;;) {
        let j;
        try { j = await requestJSON('result?id=' + encodeURIComponent(item.job)); failures = 0; }
        catch (error) {
          if (++failures < 5) { setOutboxState(item, '暂时断开 · 正在重连 ' + failures + '/5', 'unknown'); await delay(Math.min(12000, 800 * Math.pow(2, failures - 1))); continue; }
          markFailed(item, '回执未知，服务可能刚重启', true); return;
        }
        if (j.status === 'pending') {
          if(j.thought&&!j.queued){
            if(!dock){
              const row=renderMine(item).closest('.row');
              dock=thinkDock(log);
              dock.el.dataset.jobId=item.job;
              row.after(dock.el);
            }
            dock.update(j.thought);
          }else if(dock){dock.el.remove();dock=null}
          if (j.queued) {
            setOutboxState(item, '排队第 ' + (j.position || 1) + ' 条 · 可取消', 'pending');
            const b = renderMine(item);
            if (!b.dataset.cancelAction) {
              b.dataset.cancelAction = '1';
              actionIn(b, '取消排队', async btn => {
                btn.disabled = true;
                try { await requestJSON('queue/cancel?id=' + encodeURIComponent(item.job), { method: 'POST' }); item.cancelRequested = true; setOutboxState(item, '正在取消排队…', 'pending'); }
                catch (error) { btn.disabled = false; toast(error.message || '暂时无法取消'); }
              });
            }
            await delay(document.hidden ? 5000 : 2000);
          } else {
            if (j.handed === true && item.phase !== 'delivered') {
              item.phase = 'delivered'; commitMine(item); storeOutbox(item);
            } else if (j.handed !== true && item.phase !== 'delivered') {
              item.phase = 'handing'; storeOutbox(item);
            }
            setOutboxState(item, j.handed === true ? '已递给 World · 等待回应' : '正在递给 World · 尚未确认', 'pending');
            // 只有这条任务已有稳定服务端编号后，才继续递进后续任务。
            scheduleNext();
            await (typeof waitReply==='function'?waitReply(item.job,document.hidden?5000:thinkOn()?550:1200):delay(document.hidden?5000:thinkOn()?550:1200));
          }
          continue;
        }
        if (j.status === 'done') {
          item.phase = 'done'; item.replyText = String(j.text || '').trim() || '（这轮没有文字）';
          if (j.handed === true) commitMine(item);
          storeOutbox(item); removeOutboxState(item);
          displayReply(item,item.replyText,dock,j.thought);
          if(dock?.el.parentElement?.classList.contains('row'))dock=null;
          storeOutbox(item);
          // 两边对话都已可靠写进本机历史后，发件箱任务可删，避免无限增长。
          if (historyStored(item)) storeOutbox(item, true);
          scheduleNext();
          return;
        }
        if (j.status === 'error') {
          const cancelled = Boolean(j.cancelled || item.cancelRequested || j.error === '已取消排队');
          if (cancelled) {
            item.phase = 'cancelled'; item.cancelled = true; item.replyError = '已取消排队 · 未送出'; storeOutbox(item);
            setOutboxState(item, item.replyError, 'cancelled'); scheduleNext(); return;
          }
          if (j.uncertain === true) {
            markFailed(item, String(j.error || '服务重启，送达状态待核对'), true);
            return;
          }
          item.replyError = String(j.error || '这一轮没有收到回复');
          if (j.handed === true || item.phase === 'delivered') {
            item.phase = 'reply-error'; commitMine(item); storeOutbox(item);
            setOutboxState(item, '已递给 World · 回复失败：' + item.replyError, 'failed');
          } else {
            item.phase = 'failed'; storeOutbox(item);
            addRetryActions(item, '递送失败 · ' + item.replyError, false);
          }
          scheduleNext();
          return;
        }
        markFailed(item, '回执已失效，请先核对聊天记录', true); return;
      }
    } finally { dock?.el.remove(); transfers.delete(item.id); }
  }
  function scheduleNext() {
    if (postBusy) return;
    const item = nextLocal();
    if (!item || predecessorBlocks(item)) return;
    if (mergeHold.id === item.id) {
      if (Date.now() < mergeHold.until) { scheduleMergeFlush(); return; }
      endMergeHold();
    }
    postItem(item);
  }
  function resume(item) {
    if (!item) return; renderMine(item);
    if (item.phase === 'conflict') {
      const b = setOutboxState(item, item.replyError, 'conflict');
      actionIn(b, '核对后移到草稿', () => {
        if (!window.confirm('这句可能已送达，请核对记录。移到草稿后不会自动发送。')) return;
        if (appendDraft(item.text) && storeOutbox(item, true)) b.closest('.row')?.remove();
      });
      return;
    }
    if (item.phase === 'done') { removeOutboxState(item); if (item.replyText) displayReply(item, item.replyText); return; }
    if (item.phase === 'reply-error') { setOutboxState(item, '已递给她 · 回复失败：' + (item.replyError || '未知错误'), 'failed'); return; }
    if (item.phase === 'failed') {
      if (item.retryAs) setOutboxState(item, '已另建一条重新发送', 'failed');
      else addRetryActions(item, item.replyError || '发送失败', false);
      return;
    }
    if (item.phase === 'cancelled' || item.phase === 'unknown-stopped') { setOutboxState(item, item.replyError || '未送出', item.phase); return; }
    if (item.phase === 'unknown') { addRetryActions(item, item.replyError || '送达状态未知，请核对后再处理', true); return; }
    if (item.job) { if (item.phase === 'delivered') commitMine(item); pollItem(item); } else scheduleNext();
  }
  function deliver(text, shown) {
    const body = String(text || '').trim(); if (!body) return false;
    if (Array.from(body).length > 2000) { toast('每条消息最多 2000 字，请分开发送'); return false; }
    if (actionableCount() >= MAX_OUTBOX) { toast('有 20 条消息还没确认，处理后再发'); return false; }
    // 还在连发窗口里：并进上一条尚未发出的消息（换行连接），不新建一条。
    if (mergeHold.id) {
      const held = loadOutbox().find(one => one.id === mergeHold.id && one.phase === 'local' && !one.job);
      if (held) {
        const combined = held.text + '\n' + body;
        if (Array.from(combined).length <= 2000) {
          const changed = { ...held, text: combined };
          if (!storeOutbox(changed)) return false;
          const b = findOutboxBubble(changed);
          if (b) { b.textContent = combined; b.setAttribute('data-raw', combined); }
          const now = Date.now();
          mergeHold.until = Math.min(now + MERGE_WAIT_MS, mergeHold.startedAt + MERGE_MAX_MS);
          if (mergeHold.until <= now) { endMergeHold(); scheduleNext(); return true; }
          scheduleMergeFlush();
          setOutboxState(changed, MERGE_TIP, 'pending');
          return true;
        }
      }
      endMergeHold();
      scheduleNext();
    }
    const item = { id: newClientId('o'), text: body, at: Date.now(), seq: ++nextSeq, phase: 'local' };
    if (!storeOutbox(item)) return false;
    renderMine(item);
    // 「已发出」的即时感由气泡给出，但先等一小会儿：后面的短句会并进来，合成一条才算发。
    mergeHold.id = item.id; mergeHold.startedAt = Date.now(); mergeHold.until = mergeHold.startedAt + MERGE_WAIT_MS;
    scheduleMergeFlush();
    setOutboxState(item, MERGE_TIP, 'pending');
    scheduleNext();
    return true;
  }
  function submit() {
    const text = input.value.trim(); if (!text || !deliver(text)) return;
    input.value = ''; autosize(); saveDraft();
  }
  function flushOutbox() {
    // 先合并再启动任何网络任务。旧版没有区分尚未发送与请求中断，不能猜测为未发。
    let items;
    try {
      const current = JSON.parse(localStorage.getItem(OUTBOX_KEY) || '[]');
      const legacy = JSON.parse(localStorage.getItem(LEGACY_OUTBOX_KEY) || '[]');
      if (![current, legacy].every(list => Array.isArray(list) && list.every(x => x && typeof x.text === 'string' && x.text))) {
        throw new Error('invalid outbox');
      }
      const merged = current.concat(legacy.map(x => ({ ...x, legacy: true, phase: x.job ? 'accepted' : 'unknown' })));
      items = normalizeOutbox(merged.map(cleanItem));
      for (const item of items) {
        if (item.phase === 'sending') item.phase = item.job ? 'accepted' : 'unknown';
        if (isTerminal(item)) continue;
        const reason = historyLinkConflict(item);
        if (reason) { item.phase = 'conflict'; item.replyError = reason; }
      }
      if (merged.length && !persistOutbox(items)) throw new Error('failed to save outbox');
      if (legacy.length) localStorage.removeItem(LEGACY_OUTBOX_KEY);
    } catch {
      outboxBlocked = true;
      sys('本机发件箱未能完整恢复，已暂停发送。请保留应用数据，检查可用空间后重开。');
      return;
    }
    nextSeq = items.reduce((seq, one) => Math.max(seq, one.seq), 0);
    items.forEach(resume);
    const old = loadOutbox('an.outbox');
    old.forEach(item => {
      const box = errorBubble('旧版有一条未确认消息，所属世界未知\\n' + item.text.slice(0, 80));
      actionIn(box, '移到当前草稿', () => {
        if (!window.confirm('将这条旧消息放到「' + currentWorld() + '」的草稿？不会自动发送。')) return;
        if (!appendDraft(item.text)) return;
        const legacy = loadOutbox('an.outbox'); const i = legacy.findIndex(x => x.id === item.id && x.text === item.text);
        if (i >= 0) legacy.splice(i, 1);
        try { localStorage.setItem('an.outbox', JSON.stringify(legacy)); box.parentElement?.remove(); }
        catch { toast('草稿已保存，旧记录未能移除'); }
      });
    });
  }

  function reconnectOutbox() {
    scheduleNext();
    loadOutbox().forEach(item => {
      if (item.job && (item.phase === 'accepted' || item.phase === 'delivered')) pollItem(item);
    });
  }
  // 浏览器初次载入也可能派发一次 online。跳过这次启动噪声，避免刚显示“未送出”就暗中重复递送。
  let onlineReady = false;
  setTimeout(() => { onlineReady = true; }, 1200);
  window.addEventListener('online', () => {
    if (onlineReady) setTimeout(reconnectOutbox, 600);
  });
  setInterval(reconnectOutbox, 30000);
