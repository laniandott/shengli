(function () {
  'use strict';

  const LEGACY_STORAGE_KEY = 'qingzhouqi_entries_v1';
  const TOKEN_KEY = 'qingzhouqi_auth_token_v1';
  const E = window.CycleEngine;

  let entries = [];
  let viewYear = new Date().getFullYear();
  let viewMonth = new Date().getMonth(); // 0-indexed
  let currentAnalysis = null;
  let authToken = localStorage.getItem(TOKEN_KEY) || '';
  let isSyncing = false;

  // ---------------- DOM 引用 ----------------
  const el = (id) => document.getElementById(id);

  function setSyncBadge(state, text) {
    const badge = el('syncStatus');
    if (!badge) return;
    badge.className = 'sync-badge' + (state ? ' ' + state : '');
    badge.textContent = text;
  }

  function loadLegacyLocalEntries() {
    try {
      const raw = localStorage.getItem(LEGACY_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((x) => x && x.startDate) : [];
    } catch {
      return [];
    }
  }

  async function apiFetch(url, options = {}) {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
    if (authToken) {
      headers.Authorization = `Bearer ${authToken}`;
    }
    const resp = await fetch(url, Object.assign({}, options, { headers, cache: 'no-store' }));
    if (resp.status === 401) {
      authToken = '';
      localStorage.removeItem(TOKEN_KEY);
      openAuthModal();
      throw new Error('AUTH_REQUIRED');
    }
    if (!resp.ok) {
      let msg = `请求失败 (${resp.status})`;
      try {
        const errData = await resp.json();
        if (errData && errData.error) msg = errData.error;
      } catch {}
      throw new Error(msg);
    }
    return resp.json();
  }

  function openAuthModal() {
    const m = el('authModal');
    if (!m || m.open) return;
    el('authError').style.display = 'none';
    el('fieldPassword').value = '';
    m.showModal();
  }

  async function syncFromServer(showTip = false) {
    if (isSyncing) return;
    isSyncing = true;
    setSyncBadge('', '同步中…');
    try {
      const data = await apiFetch('/api/entries');
      entries = Array.isArray(data.entries) ? data.entries : [];

      // 若服务器为空但浏览器里有升级前残留的旧数据，提示一键迁移
      const legacy = loadLegacyLocalEntries();
      if (entries.length === 0 && legacy.length > 0 && !sessionStorage.getItem('qingzhouqi_migrated_ask')) {
        sessionStorage.setItem('qingzhouqi_migrated_ask', '1');
        if (confirm(`检测到当前浏览器里有升级前的 ${legacy.length} 条记录，是否立即上传到服务器实现多端同步？`)) {
          const migrated = await apiFetch('/api/entries', {
            method: 'PUT',
            body: JSON.stringify({ entries: legacy })
          });
          entries = migrated.entries || legacy;
          localStorage.removeItem(LEGACY_STORAGE_KEY);
          showToast(`已将 ${entries.length} 条旧记录迁移到服务器`);
        }
      }

      setSyncBadge('ok', '已同步');
      render();
      if (showTip) showToast('已从服务器同步最新数据');
    } catch (err) {
      if (err.message === 'AUTH_REQUIRED') {
        setSyncBadge('err', '待验证口令');
      } else {
        setSyncBadge('err', '未连接服务器');
        if (showTip) showToast('无法连接服务器，请检查网络或 Docker 状态');
      }
      render();
    } finally {
      isSyncing = false;
    }
  }

  async function upsertEntryOnServer(payload, successMsg) {
    setSyncBadge('', '保存中…');
    try {
      const data = await apiFetch('/api/entries', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      entries = data.entries || entries;
      setSyncBadge('ok', '已同步');
      render();
      if (successMsg) showToast(successMsg);
      return true;
    } catch (err) {
      if (err.message !== 'AUTH_REQUIRED') {
        setSyncBadge('err', '保存失败');
        showToast(err.message || '保存失败，请重试');
      }
      return false;
    }
  }

  async function replaceEntriesOnServer(nextEntries, successMsg) {
    setSyncBadge('', '保存中…');
    try {
      const data = await apiFetch('/api/entries', {
        method: 'PUT',
        body: JSON.stringify({ entries: nextEntries })
      });
      entries = data.entries || [];
      setSyncBadge('ok', '已同步');
      render();
      if (successMsg) showToast(successMsg);
      return true;
    } catch (err) {
      if (err.message !== 'AUTH_REQUIRED') {
        setSyncBadge('err', '保存失败');
        showToast(err.message || '保存失败，请重试');
      }
      return false;
    }
  }

  async function deleteEntryOnServer(dateStr) {
    setSyncBadge('', '删除中…');
    try {
      const data = await apiFetch(`/api/entries/${encodeURIComponent(dateStr)}`, {
        method: 'DELETE'
      });
      entries = data.entries || [];
      setSyncBadge('ok', '已同步');
      render();
      showToast(`已从服务器删除 ${dateStr} 的记录`);
    } catch (err) {
      if (err.message !== 'AUTH_REQUIRED') {
        setSyncBadge('err', '删除失败');
        showToast(err.message || '删除失败，请重试');
      }
    }
  }

  function showToast(msg) {
    const t = el('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => t.classList.remove('show'), 2400);
  }

  function fmtShort(dateStr) {
    if (!dateStr) return '—';
    const [, m, d] = dateStr.split('-');
    return `${Number(m)}月${Number(d)}日`;
  }

  // ---------------- 核心渲染 ----------------
  function render() {
    const today = E.todayStr();
    currentAnalysis = E.analyze(entries, today);
    renderHero(currentAnalysis, today);
    renderStats(currentAnalysis);
    renderCalendar(currentAnalysis, today);
    renderForecastAndPMF(currentAnalysis);
    renderHistoryChart(currentAnalysis);
    renderBacktestAndWeights(currentAnalysis);
    renderTable(currentAnalysis);
  }

  function renderHero(res, today) {
    const pill = el('statusPill');
    const main = el('heroMain');
    const desc = el('heroDesc');
    pill.classList.remove('delayed');

    if (!res.hasData) {
      pill.textContent = '准备开始记录';
      main.textContent = '记下第一次开始日期';
      desc.textContent = '基于分层贝叶斯先验、SkipTrack 漏记检测与 Huber 鲁棒卡尔曼滤波，数据持久化保存在服务器，多设备自动同步。';
      el('win50Text').textContent = '—';
      el('win80Text').textContent = '—';
      el('ovulationText').textContent = '—';
      el('prob1d').textContent = '—';
      el('prob3d').textContent = '—';
      el('prob7d').textContent = '—';
      return;
    }

    const p = res.prediction;
    const s = res.stats;
    const ov = res.ovulation;

    if (p.isDelayed) {
      pill.textContent = `当前周期第 ${s.currentCycleDay} 天 · 动态更新中`;
      pill.classList.add('delayed');
      main.textContent = `预计已推迟 ${p.delayDays} 天`;
      desc.textContent = `已启用在线条件概率更新：假设尚未到来，最可能更新至 ${fmtShort(p.conditionalDate)}。若只是忘记打卡，请直接补记实际日期。`;
    } else if (p.daysUntilPredicted === 0) {
      pill.textContent = `当前周期第 ${s.currentCycleDay} 天`;
      main.textContent = `预计就是今天（${fmtShort(p.predictedDate)}）`;
      desc.textContent = `模型结合你过往 ${s.cycleCount} 个周期特征与人群先验，今日来潮可能性已处于峰值。`;
    } else if (p.daysUntilPredicted > 0) {
      pill.textContent = `当前周期第 ${s.currentCycleDay} 天`;
      main.textContent = `距下次预计还有 ${p.daysUntilPredicted} 天`;
      desc.textContent = `预计 ${fmtShort(p.predictedDate)} 开始（基准周期约 ${p.predictedLength} 天 ± ${p.std.toFixed(1)} 天）。`;
    } else {
      pill.textContent = `当前周期第 ${s.currentCycleDay} 天`;
      main.textContent = `下次预计 ${fmtShort(p.predictedDate)}`;
      desc.textContent = '点击「今天进入生理期」即可实时更新模型。';
    }

    el('win50Text').textContent = `${fmtShort(p.window50.start)} – ${fmtShort(p.window50.end)}`;
    el('win80Text').textContent = `${fmtShort(p.window80.start)} – ${fmtShort(p.window80.end)}`;
    el('ovulationText').textContent = `${fmtShort(ov.ovulationDate)}（易孕 ${fmtShort(ov.fertileStart)}–${fmtShort(ov.fertileEnd)}）`;
    el('prob1d').textContent = `${p.probabilities.next1Day}%`;
    el('prob3d').textContent = `${p.probabilities.next3Days}%`;
    el('prob7d').textContent = `${p.probabilities.next7Days}%`;
  }

  function renderStats(res) {
    const s = res.stats;
    el('statAvgCycle').textContent = res.hasData ? `${s.avgCycleLength.toFixed(1)} 天` : '—';
    el('statCycleRange').textContent =
      s.minCycle !== null ? `历史有效范围 ${s.minCycle}–${s.maxCycle} 天` : '含冷启动人群先验 (29天)';
    el('statRegularity').textContent = s.regularityScore !== null ? `${s.regularityScore} 分` : s.regularityLabel;
    el('statRegularitySub').textContent = s.regularityScore !== null ? s.regularityLabel : '至少 2 个周期后评分';
    el('statPeriodLen').textContent = res.hasData ? `${s.avgPeriodLength.toFixed(1)} 天` : '—';
    el('statSkipped').textContent = `${s.skippedDetected} 次`;
    el('statEntriesCount').textContent = `已记录 ${s.entryCount} 次`;
  }

  function renderCalendar(res, today) {
    el('calTitle').textContent = `${viewYear} 年 ${viewMonth + 1} 月`;
    const grid = el('calGrid');
    grid.innerHTML = '';

    // 预构建日期状态集合
    const actualSet = new Set();
    const predSet = new Set();
    const winSet = new Set();
    const fertileSet = new Set();
    let ovulationDate = null;

    if (res.hasData) {
      const avgPL = Math.max(1, Math.round(res.stats.avgPeriodLength));
      for (const e of res.entries) {
        const len = e.periodLen || avgPL;
        for (let k = 0; k < len; k++) {
          actualSet.add(E.addDays(e.startDate, k));
        }
      }
      for (const f of res.futureForecast) {
        for (let k = 0; k < avgPL; k++) {
          predSet.add(E.addDays(f.predictedDate, k));
        }
        if (f.step === 1) {
          let cur = res.prediction.window80.start;
          const end = res.prediction.window80.end;
          let guard = 0;
          while (E.diffDays(cur, end) >= 0 && guard < 30) {
            winSet.add(cur);
            cur = E.addDays(cur, 1);
            guard++;
          }
        }
      }
      ovulationDate = res.ovulation.ovulationDate;
      let fCur = res.ovulation.fertileStart;
      const fEnd = res.ovulation.fertileEnd;
      let g = 0;
      while (E.diffDays(fCur, fEnd) >= 0 && g < 15) {
        fertileSet.add(fCur);
        fCur = E.addDays(fCur, 1);
        g++;
      }
    }

    const firstDay = new Date(Date.UTC(viewYear, viewMonth, 1));
    const startWeekday = (firstDay.getUTCDay() + 6) % 7; // 周一 = 0
    const startMs = firstDay.getTime() - startWeekday * 86400000;

    for (let i = 0; i < 42; i++) {
      const ms = startMs + i * 86400000;
      const dateStr = E.formatDate(ms);
      const dt = new Date(ms);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cal-day';
      btn.textContent = String(dt.getUTCDate());
      btn.dataset.date = dateStr;

      if (dt.getUTCMonth() !== viewMonth) btn.classList.add('other-month');
      if (dateStr === today) btn.classList.add('is-today');
      if (actualSet.has(dateStr)) {
        btn.classList.add('is-actual-period');
      } else if (predSet.has(dateStr)) {
        btn.classList.add('is-pred-period');
      } else if (winSet.has(dateStr)) {
        btn.classList.add('in-window');
      }
      if (fertileSet.has(dateStr) && !actualSet.has(dateStr)) {
        btn.classList.add('is-fertile');
      }
      if (dateStr === ovulationDate && !actualSet.has(dateStr)) {
        btn.classList.add('is-ovulation');
      }

      btn.addEventListener('click', () => openModalForDate(dateStr));
      grid.appendChild(btn);
    }
  }

  function renderForecastAndPMF(res) {
    const list = el('forecastList');
    const svg = el('pmfChart');
    if (!res.hasData) {
      list.innerHTML = '<div class="empty-tip">记录至少 1 次开始日期后显示预测。</div>';
      svg.innerHTML = '<text x="240" y="96" text-anchor="middle" fill="#9a8882" font-size="13">暂无数据</text>';
      return;
    }

    list.innerHTML = res.futureForecast
      .map(
        (f) => `
      <div class="forecast-row">
        <div>
          <strong>第 ${f.step} 次预计：${fmtShort(f.predictedDate)}</strong>
          <div class="forecast-meta">预计持续至 ${fmtShort(f.endDate)}</div>
        </div>
        <span class="forecast-meta">区间 ${fmtShort(f.windowStart)} – ${fmtShort(f.windowEnd)}</span>
      </div>`
      )
      .join('');

    // 绘制 PMF 柱状图
    const p = res.prediction;
    const minShow = Math.max(15, p.window80.minDays - 5);
    const maxShow = Math.min(60, p.window80.maxDays + 5);
    const slice = p.pmf.filter((it) => it.day >= minShow && it.day <= maxShow);
    const maxP = Math.max(...slice.map((it) => it.prob), 0.01);

    const W = 480, H = 185, padL = 30, padR = 16, padT = 20, padB = 34;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;
    const barW = Math.max(4, innerW / slice.length - 2);

    let html = `<line x1="${padL}" y1="${H - padB}" x2="${W - padR}" y2="${H - padB}" stroke="#e3d6cc" stroke-width="1"/>`;
    slice.forEach((it, idx) => {
      const x = padL + (idx / slice.length) * innerW + 1;
      const bh = (it.prob / maxP) * innerH;
      const y = H - padB - bh;
      let fill = '#e8d8d2';
      if (it.day >= p.window80.minDays && it.day <= p.window80.maxDays) fill = '#f2c4cb';
      if (it.day >= p.window50.minDays && it.day <= p.window50.maxDays) fill = '#e28895';
      if (it.day === p.predictedLength) fill = '#c24c5c';

      html += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="3" fill="${fill}">
        <title>周期第 ${it.day} 天：${(it.prob * 100).toFixed(1)}%</title>
      </rect>`;

      if (it.day === p.predictedLength || it.day === p.window80.minDays || it.day === p.window80.maxDays || idx === 0 || idx === slice.length - 1) {
        html += `<text x="${(x + barW / 2).toFixed(1)}" y="${H - 16}" text-anchor="middle" fill="${it.day === p.predictedLength ? '#b34353' : '#7b6964'}" font-size="10.5" font-weight="${it.day === p.predictedLength ? '700' : '400'}">${it.day}天</text>`;
      }
    });

    html += `<text x="${padL}" y="14" fill="#7b6964" font-size="10.5">峰值 ${(maxP * 100).toFixed(1)}% · 深色为最可能日，浅粉为 80% 区间</text>`;
    svg.innerHTML = html;
  }

  function renderHistoryChart(res) {
    const svg = el('historyChart');
    const badge = el('trendBadge');

    if (!res.hasData || res.cycles.length === 0) {
      badge.textContent = '等待数据';
      badge.className = 'badge';
      svg.innerHTML = '<text x="240" y="104" text-anchor="middle" fill="#9a8882" font-size="13">至少记录 2 次开始日期后绘制周期趋势</text>';
      return;
    }

    const tr = res.prediction.trendPerCycle;
    if (tr > 0.25) {
      badge.textContent = `近期略拉长 (+${tr.toFixed(2)}天/周期)`;
      badge.className = 'badge up';
    } else if (tr < -0.25) {
      badge.textContent = `近期略缩短 (${tr.toFixed(2)}天/周期)`;
      badge.className = 'badge down';
    } else {
      badge.textContent = '近期平稳';
      badge.className = 'badge';
    }

    const data = res.cycles;
    const vals = data.map((c) => c.effectiveLength);
    const predLen = res.prediction.predictedLengthExact;
    const minV = Math.floor(Math.min(...vals, predLen) - 2);
    const maxV = Math.ceil(Math.max(...vals, predLen) + 2);

    const W = 480, H = 200, padL = 38, padR = 20, padT = 22, padB = 34;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;
    const yOf = (v) => padT + (1 - (v - minV) / Math.max(1, maxV - minV)) * innerH;
    const xOf = (i) => (data.length === 1 ? padL + innerW / 2 : padL + (i / (data.length - 1)) * innerW);

    let html = '';
    // 参考网格线
    const ticks = 4;
    for (let t = 0; t <= ticks; t++) {
      const v = Math.round(minV + ((maxV - minV) * t) / ticks);
      const y = yOf(v);
      html += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#eee5de" stroke-width="1"/>`;
      html += `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#8b7973" font-size="10.5">${v}</text>`;
    }

    // 预测基准线
    const py = yOf(predLen);
    html += `<line x1="${padL}" y1="${py.toFixed(1)}" x2="${W - padR}" y2="${py.toFixed(1)}" stroke="#cf5e6d" stroke-width="1.3" stroke-dasharray="5 4" opacity="0.75"/>`;
    html += `<text x="${W - padR}" y="${(py - 5).toFixed(1)}" text-anchor="end" fill="#b34353" font-size="10">预测基准 ${predLen.toFixed(1)}d</text>`;

    // 折线
    if (data.length > 1) {
      const dPath = data
        .map((c, i) => `${i === 0 ? 'M' : 'L'} ${xOf(i).toFixed(1)} ${yOf(c.effectiveLength).toFixed(1)}`)
        .join(' ');
      html += `<path d="${dPath}" fill="none" stroke="#6367a8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`;
    }

    // 数据点
    data.forEach((c, i) => {
      const x = xOf(i);
      const y = yOf(c.effectiveLength);
      if (c.isLikelySkip) {
        html += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="5" fill="#fff" stroke="#c98639" stroke-width="2" stroke-dasharray="2 1">
          <title>${c.toDate}：原始 ${c.length} 天，疑似漏记 ${c.skippedCount} 次，折合 ${c.effectiveLength} 天</title>
        </circle>`;
      } else {
        html += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4.2" fill="#cf5e6d" stroke="#fff" stroke-width="1.5">
          <title>${c.toDate}：周期 ${c.length} 天</title>
        </circle>`;
      }
      if (data.length <= 10 || i === 0 || i === data.length - 1 || i % Math.ceil(data.length / 6) === 0) {
        const lbl = c.toDate.slice(5);
        html += `<text x="${x.toFixed(1)}" y="${H - 12}" text-anchor="middle" fill="#8b7973" font-size="10">${lbl}</text>`;
      }
    });

    svg.innerHTML = html;
  }

  function renderBacktestAndWeights(res) {
    const btGrid = el('backtestGrid');
    if (!res.backtest) {
      btGrid.innerHTML = '<div class="empty-tip">累计至少 3 个有效周期后，自动在你本人的历史数据上做前向滚动回测。</div>';
    } else {
      const bt = res.backtest;
      btGrid.innerHTML = `
        <div class="bt-cell"><div class="bt-val">${bt.mae}天</div><div class="bt-lbl">平均误差 (MAE)</div></div>
        <div class="bt-cell"><div class="bt-val">${bt.hit1}%</div><div class="bt-lbl">±1天命中率</div></div>
        <div class="bt-cell"><div class="bt-val">${bt.hit2}%</div><div class="bt-lbl">±2天命中率</div></div>
        <div class="bt-cell"><div class="bt-val">${bt.coverage80}%</div><div class="bt-lbl">80%区间覆盖</div></div>
      `;
    }

    if (res.prediction) {
      const w = res.prediction.modelWeights;
      el('barEB').style.width = `${w.bayesian}%`;
      el('barKF').style.width = `${w.kalman}%`;
      el('barWM').style.width = `${w.median}%`;
      el('wEB').textContent = `${w.bayesian}%`;
      el('wKF').textContent = `${w.kalman}%`;
      el('wWM').textContent = `${w.median}%`;
    } else {
      el('barEB').style.width = '0%';
      el('barKF').style.width = '0%';
      el('barWM').style.width = '0%';
      el('wEB').textContent = '—';
      el('wKF').textContent = '—';
      el('wWM').textContent = '—';
    }
  }

  function renderTable(res) {
    const tbody = el('recordsBody');
    if (!res.hasData) {
      tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">还没有记录，点击「今天进入生理期」或「补记历史日期」开始。</td></tr>';
      return;
    }

    const cycleByToDate = new Map();
    for (const c of res.cycles) cycleByToDate.set(c.toDate, c);

    const rows = res.entries.slice().reverse();
    tbody.innerHTML = rows
      .map((item) => {
        const c = cycleByToDate.get(item.startDate);
        let gapText = '首条记录';
        let tagHtml = '<span class="tag tag-ok">基准</span>';
        if (c) {
          gapText = `${c.length} 天`;
          if (c.isLikelySkip) {
            gapText = `${c.length} 天 (≈${c.effectiveLength}×${c.skippedCount + 1})`;
            tagHtml = `<span class="tag tag-skip">疑似漏记 ${c.skippedCount} 次</span>`;
          } else if (c.isTooShort) {
            tagHtml = '<span class="tag tag-short">偏短待核对</span>';
          } else {
            tagHtml = '<span class="tag tag-ok">正常</span>';
          }
        }
        const safeNote = escapeHtml(item.note || '');
        return `
        <tr>
          <td><strong>${item.startDate}</strong></td>
          <td>${item.endDate || '—'}</td>
          <td>${item.periodLen ? item.periodLen + ' 天' : '—'}</td>
          <td>${gapText}</td>
          <td>${tagHtml}</td>
          <td>${safeNote || '—'}</td>
          <td>
            <button class="btn btn-xs btn-ghost" data-edit="${item.startDate}">编辑</button>
            <button class="btn btn-xs btn-ghost btn-danger-text" data-del="${item.startDate}">删除</button>
          </td>
        </tr>`;
      })
      .join('');

    tbody.querySelectorAll('[data-edit]').forEach((btn) => {
      btn.addEventListener('click', () => openModalForEdit(btn.dataset.edit));
    });
    tbody.querySelectorAll('[data-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        deleteEntryOnServer(btn.dataset.del);
      });
    });
  }

  function escapeHtml(str) {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ---------------- 弹窗与交互 ----------------
  const modal = el('entryModal');

  function openModalForDate(dateStr) {
    const existing = entries.find((e) => e.startDate === dateStr);
    if (existing) {
      openModalForEdit(dateStr);
      return;
    }
    el('modalTitle').textContent = '记录生理期';
    el('editingId').value = '';
    el('fieldStart').value = dateStr;
    el('fieldEnd').value = '';
    el('fieldNote').value = '';
    modal.showModal();
  }

  function openModalForEdit(dateStr) {
    const existing = entries.find((e) => e.startDate === dateStr);
    if (!existing) return;
    el('modalTitle').textContent = '编辑生理期记录';
    el('editingId').value = existing.startDate;
    el('fieldStart').value = existing.startDate;
    el('fieldEnd').value = existing.endDate || '';
    el('fieldNote').value = existing.note || '';
    modal.showModal();
  }

  el('btnMarkToday').addEventListener('click', () => {
    const today = E.todayStr();
    const exists = entries.some((e) => e.startDate === today);
    if (exists) {
      openModalForEdit(today);
      return;
    }
    upsertEntryOnServer(
      { startDate: today, endDate: null, note: '' },
      `已标记今日（${fmtShort(today)}）并同步到服务器`
    );
  });

  el('btnOpenAdd').addEventListener('click', () => openModalForDate(E.todayStr()));
  el('btnAddRow').addEventListener('click', () => openModalForDate(E.todayStr()));
  el('modalClose').addEventListener('click', () => modal.close());
  el('modalCancel').addEventListener('click', () => modal.close());

  el('entryForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const editingId = el('editingId').value;
    const startDate = el('fieldStart').value;
    const endDate = el('fieldEnd').value || null;
    const note = el('fieldNote').value.trim();

    if (!startDate) return;
    if (endDate && E.diffDays(startDate, endDate) < 0) {
      showToast('结束日期不能早于开始日期');
      return;
    }

    const ok = await upsertEntryOnServer(
      { originalStartDate: editingId || undefined, startDate, endDate, note },
      editingId ? '记录已更新并同步到服务器' : '新记录已保存到服务器，预测已更新'
    );
    if (ok) modal.close();
  });

  // 日历切换
  el('calPrev').addEventListener('click', () => {
    viewMonth--;
    if (viewMonth < 0) {
      viewMonth = 11;
      viewYear--;
    }
    renderCalendar(currentAnalysis, E.todayStr());
  });
  el('calNext').addEventListener('click', () => {
    viewMonth++;
    if (viewMonth > 11) {
      viewMonth = 0;
      viewYear++;
    }
    renderCalendar(currentAnalysis, E.todayStr());
  });
  el('calToday').addEventListener('click', () => {
    const now = new Date();
    viewYear = now.getFullYear();
    viewMonth = now.getMonth();
    renderCalendar(currentAnalysis, E.todayStr());
  });

  // 示例数据（包含轻度波动 + 一次熬夜推迟 + 一次漏记）
  el('btnDemo').addEventListener('click', () => {
    const today = E.todayStr();
    const gaps = [29, 28, 30, 58, 29, 34, 29, 28, 30]; // 包含一次漏记(58)和一次熬夜推迟(34)
    const notes = ['', '', '', '忘了打卡', '', '加班熬夜', '', '', ''];
    const pLens = [5, 5, 4, 5, 6, 5, 5, 5, 4];

    const demo = [];
    let cur = E.addDays(today, -18); // 最近一次是 18 天前，便于直接看到“倒计时预测”
    demo.push({ id: cur, startDate: cur, endDate: E.addDays(cur, 4), note: '最近一次' });
    for (let i = gaps.length - 1; i >= 0; i--) {
      cur = E.addDays(cur, -gaps[i]);
      demo.push({
        id: cur,
        startDate: cur,
        endDate: E.addDays(cur, pLens[i] - 1),
        note: notes[i]
      });
    }
    const nextDemo = demo.reverse();
    replaceEntriesOnServer(nextDemo, '已写入示例数据并同步到服务器（含 1 次漏记和 1 次压力推迟）');
  });

  // 导出备份
  el('btnExport').addEventListener('click', () => {
    if (!entries.length) {
      showToast('当前没有可导出的记录');
      return;
    }
    const blob = new Blob([JSON.stringify({ app: '晴周期', version: 1, entries }, null, 2)], {
      type: 'application/json'
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `period-backup-${E.todayStr()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('已导出 JSON 备份文件');
  });

  // 导入备份
  el('inputImport').addEventListener('change', (ev) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(String(reader.result));
        const list = Array.isArray(data) ? data : data.entries;
        if (!Array.isArray(list)) throw new Error('格式无效');
        const valid = list.filter((x) => x && x.startDate);
        replaceEntriesOnServer(valid, `已导入并同步 ${valid.length} 条记录到服务器`);
      } catch {
        showToast('备份文件格式无法识别');
      }
      ev.target.value = '';
    };
    reader.readAsText(file);
  });

  // 清空
  el('btnClear').addEventListener('click', () => {
    if (!entries.length) return;
    if (!confirm('确定清空服务器上的所有生理期记录吗？所有设备都会同步清空（建议先导出备份）')) return;
    replaceEntriesOnServer([], '已清空服务器上的全部记录');
  });

  // 手动点击同步状态徽章刷新
  const syncBadge = el('syncStatus');
  if (syncBadge) {
    syncBadge.addEventListener('click', () => syncFromServer(true));
  }

  // 口令登录表单
  const authForm = el('authForm');
  if (authForm) {
    authForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const pwd = el('fieldPassword').value;
      const errEl = el('authError');
      errEl.style.display = 'none';
      try {
        const resp = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: pwd })
        });
        const data = await resp.json();
        if (!resp.ok) {
          errEl.textContent = data.error || '口令不正确';
          errEl.style.display = 'block';
          return;
        }
        if (data.token) {
          authToken = data.token;
          localStorage.setItem(TOKEN_KEY, authToken);
        }
        el('authModal').close();
        syncFromServer(true);
      } catch {
        errEl.textContent = '无法连接服务器，请稍后再试';
        errEl.style.display = 'block';
      }
    });
  }

  // 页面从后台切回前台时自动拉取最新数据（多端实时同步）
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      syncFromServer(false);
    }
  });

  // ---------------- PWA Service Worker 与安装提示 ----------------
  let deferredInstallPrompt = null;
  const btnInstall = el('btnInstall');

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.protocol === 'http:')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }

  window.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault();
    deferredInstallPrompt = ev;
    if (btnInstall) btnInstall.hidden = false;
  });

  if (btnInstall) {
    btnInstall.addEventListener('click', async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      const { outcome } = await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      btnInstall.hidden = true;
      if (outcome === 'accepted') {
        showToast('已安装「晴周期」到桌面');
      }
    });
  }

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    if (btnInstall) btnInstall.hidden = true;
  });

  // 初始渲染并从服务器拉取最新数据
  render();
  syncFromServer(false);
})();
