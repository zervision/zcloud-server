// playback.js：录像回放（与 ipc-mini 云端页面一致：日期下拉 + 主画面播放）。
// 云端录像按 fMP4 存储，服务端以 HLS（m3u8 + init.mp4 + m4s，路径
// /zcs_server/hls/<object>/...）经 Go 反代提供，页面用 hls.js 播放。
// PS/MP4 格式录像仅桌面客户端可播，列表里过滤掉不可网页回放的片段。
// 同一天的录像按时间顺序连续播放，一段结束自动接下一段。
//
// AI 事件融合（卷四）：录制期间检测帧已入事件库，回放时按
//   utc = clip.startMs + video.currentTime * 1000
// 把事件时间映射到画面 —— canvas 叠加目标框（与实时页同款归一化坐标/配色），
// 日期时间轴（参考 CS 客户端）带时间刻度：蓝色块=录像段、红色块=有事件的段、
// 黄线=当前段内的事件时刻；滚轮缩放、拖动平移、点击跳到任意时刻/段。

import { api, getToken } from './api.js';
import { fmtClock, fmtDate } from './ui.js';

const MAX_BACK_DAYS = 6;
// 事件框与画面时刻的匹配窗口：设备侧检测约 500ms 一帧，向后保持 800ms。
const BOX_HOLD_MS = 800;
// 时间轴相邻事件合并为同一色条的间隔（避免密集目标画成碎点）。
const SEG_GAP_MS = 1500;
// 时间轴最小可视跨度（放大上限 1 分钟）与刻度候选步长。
const MIN_VIEW_SPAN_MS = 60000;
const TICK_STEPS = [1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000,
  600000, 900000, 1800000, 3600000, 7200000, 10800000, 21600000, 43200000];
const CLS_COLORS = ['#2ecc71', '#3d8bfd', '#f1c40f', '#e74c3c', '#9b59b6', '#1abc9c'];
// 事件类别位图（与存储/接口一致）：1=人 2=车 4=宠物 8=其它
const EVT_PERSON = 1, EVT_VEHICLE = 2, EVT_PET = 4, EVT_OTHER = 8;

export class PlaybackController {
  /**
   * @param {object} o
   * @param {HTMLVideoElement} o.video
   * @param {HTMLCanvasElement} [o.canvas] 目标框叠加画布（与实时页共用 #c）
   * @param {HTMLSelectElement} o.daySelect
   * @param {HTMLElement} o.statusEl
   * @param {HTMLElement} [o.timelineEl] 事件时间轴（色条）
   * @param {HTMLElement} [o.eventInfoEl] 本段事件摘要文本
   * @param {() => string} o.getChannel
   * @param {(level: string, ...args: any[]) => void} o.onLog
   * @param {(text: string | null) => void} o.onEmpty 画面空态文案（null 隐藏）
   * @param {(playing: boolean) => void} [o.onPlaying] 开始/停止播放回调
   */
  constructor({ video, canvas, daySelect, statusEl, timelineEl, eventInfoEl,
    getChannel, onLog, onEmpty, onPlaying }) {
    this.video = video;
    this.canvas = canvas || null;
    this.daySelect = daySelect;
    this.statusEl = statusEl;
    this.timelineEl = timelineEl || null;
    this.eventInfoEl = eventInfoEl || null;
    this.getChannel = getChannel;
    this.onLog = onLog || (() => {});
    this.onEmpty = onEmpty || (() => {});
    this.onPlaying = onPlaying || (() => {});

    this.hls = null;
    this.active = false;
    this.token = 0;
    this.byDate = new Map(); // date -> items[]（playable，按开始时间升序）
    this.dayEventCounts = new Map(); // date -> 有事件段数（日期下拉标注）
    this.clips = [];
    this.clipIndex = 0;
    this.fillingDays = false;

    // 当前段的事件与叠加状态
    this.clip = null;      // 当前回放的录像段（startMs/endMs）
    this.events = [];      // 按 ts 升序的检测事件 [{ts,type,score,objs}]
    this.rafId = 0;
    this.pendingOffset = 0; // 跳段起播偏移（秒）
    // 日期时间轴可视窗口（UTC 毫秒）
    this.dayStartMs = 0;
    this.dayEndMs = 0;
    this.viewStart = 0;
    this.viewEnd = 0;
    this.rulerEls = null;

    this.daySelect.addEventListener('change', () => {
      if (this.fillingDays) return;
      const day = this.daySelect.value;
      if (day) this.playDay(day);
    });
    this.video.addEventListener('ended', () => this._onEnded());
    this.video.addEventListener('click', () => {
      if (this.active) this.video.play().catch(() => {});
    });
    if (this.timelineEl) {
      // 滚轮缩放（围绕光标时刻）；按住拖动平移；单击跳到任意录像段/时刻。
      this.timelineEl.addEventListener('wheel', (ev) => {
        if (!this.active) return;
        ev.preventDefault();
        this._zoomRuler(ev);
      }, { passive: false });
      let drag = null;
      this.timelineEl.addEventListener('pointerdown', (ev) => {
        if (!this.active) return;
        drag = { x: ev.clientX, viewStart: this.viewStart, viewEnd: this.viewEnd, moved: false };
        try {
          this.timelineEl.setPointerCapture(ev.pointerId);
        } catch {
          /* ignore */
        }
      });
      this.timelineEl.addEventListener('pointermove', (ev) => {
        if (!drag || !this.active) return;
        const dx = ev.clientX - drag.x;
        if (Math.abs(dx) > 3) drag.moved = true;
        if (drag.moved && drag.viewEnd > drag.viewStart) {
          const rect = this.timelineEl.getBoundingClientRect();
          const span = drag.viewEnd - drag.viewStart;
          const delta = -(dx / Math.max(1, rect.width)) * span;
          this._setRulerView(drag.viewStart + delta, drag.viewStart + delta + span);
        }
      });
      const finish = (ev) => {
        if (!drag) return;
        const d = drag;
        drag = null;
        if (!d.moved) this._handleRulerClick(ev.clientX);
      };
      this.timelineEl.addEventListener('pointerup', finish);
      this.timelineEl.addEventListener('pointercancel', () => {
        drag = null;
      });
    }
  }

  _setStatus(text) {
    this.statusEl.textContent = text;
  }

  /** 进入回放模式时调用：列出有录像的日期并自动播放最近一天。 */
  async open() {
    this.onLog('info', '进入回放模式');
    await this.loadDays();
  }

  /** 退出回放模式：停止播放并清空画面。 */
  close() {
    this.token += 1;
    this._destroyHls();
    this.active = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.onPlaying(false);
    this.clips = [];
    this.clipIndex = 0;
    this.dayStartMs = 0;
    this.dayEndMs = 0;
    this.viewStart = 0;
    this.viewEnd = 0;
    this.pendingOffset = 0;
    this._clearOverlay();
    this._setStatus('选择日期后播放');
    this.onEmpty(null);
    try {
      this.video.pause();
    } catch {
      /* ignore */
    }
    this.video.removeAttribute('src');
    this.video.srcObject = null;
    this.video.load();
  }

  /** 刷新日期列表（回放模式下“刷新”按钮）。 */
  async refresh() {
    await this.loadDays();
  }

  async loadDays() {
    const channel = this.getChannel();
    if (!channel) {
      this.byDate = new Map();
      this.daySelect.replaceChildren();
      this._setStatus('请先选择设备');
      this.onEmpty('暂无设备');
      return;
    }
    const token = ++this.token;
    this._destroyHls();
    this.active = false;
    this._setStatus('正在列出录像…');
    this.onEmpty('正在加载录像…');
    this.onLog('info', '查询录像目录：通道', channel);

    // 录像保留期有限（默认 3 天），向前探测最近 7 天。
    const days = [];
    const base = new Date();
    base.setHours(0, 0, 0, 0);
    for (let i = 0; i <= MAX_BACK_DAYS; i += 1) {
      const d = new Date(base);
      d.setDate(d.getDate() - i);
      days.push(fmtDate(d));
    }
    let results;
    try {
      results = await Promise.all(
        days.map((date) =>
          api.records({ channel, date }).catch(() => ({ items: [] }))
        )
      );
    } catch (e) {
      if (token !== this.token) return;
      this._setStatus('无法列出录像');
      this.onEmpty('无法读取录像');
      this.onLog('error', '列出录像失败：', e);
      return;
    }
    if (token !== this.token) return;

    const byDate = new Map();
    const dayEventCounts = new Map();
    days.forEach((date, i) => {
      const items = ((results[i] && results[i].items) || [])
        .filter((it) => it.playable)
        .sort((a, b) => a.startMs - b.startMs);
      if (items.length) {
        byDate.set(date, items);
        dayEventCounts.set(date, items.filter((it) => it.hasEvents).length);
      }
    });
    this.byDate = byDate;
    this.dayEventCounts = dayEventCounts;

    const withRecords = [...byDate.keys()].sort().reverse();
    this.fillingDays = true;
    this.daySelect.replaceChildren();
    if (!withRecords.length) {
      this.fillingDays = false;
      this._setStatus('还没有可回放的录像');
      this.onEmpty('暂无录像');
      this.onLog('warn', '云端还没有录像');
      return;
    }
    for (const day of withRecords) {
      const option = document.createElement('option');
      option.value = day;
      const evCount = dayEventCounts.get(day) || 0;
      option.textContent = evCount ? `${day}（${evCount} 段有事件）` : day;
      this.daySelect.appendChild(option);
    }
    this.fillingDays = false;
    const selected = withRecords[0];
    this.daySelect.value = selected;
    this.onLog('info', '回放日期：', withRecords.join(', '));
    await this.playDay(selected);
  }

  async playDay(day) {
    const token = ++this.token;
    this._destroyHls();
    this._clearOverlay();
    this.clips = this.byDate.get(day) || [];
    this.clipIndex = 0;
    this._setDayRange(day);
    if (!this.clips.length) {
      this.active = false;
      this._setStatus('当天没有可回放的录像');
      this.onEmpty('暂无录像');
      return;
    }
    this.active = true;
    this._resetRulerView();
    this._startDraw();
    // 默认从当天最近一段开始（便于直接看“现在的录像”）；其他段在时间轴上点击选择。
    await this._playClip(this.clips.length - 1, token);
  }

  _setDayRange(day) {
    const parts = String(day || '').split('-').map(Number);
    const y = parts[0] || 1970;
    const m = parts[1] || 1;
    const d = parts[2] || 1;
    const start = new Date(y, m - 1, d).getTime();
    const end = new Date(y, m - 1, d + 1).getTime();
    this.dayStartMs = start;
    this.dayEndMs = end > start ? end : start + 86400000;
  }

  async _playClip(index, token) {
    if (token !== this.token || !this.active) return;
    if (index >= this.clips.length) {
      this.active = false;
      this.onPlaying(false);
      this._setStatus('当天录像播放结束');
      this.onLog('info', '回放播放结束');
      return;
    }
    this.clipIndex = index;
    const clip = this.clips[index];
    const total = this.clips.length;
    const startOffset = this.pendingOffset > 0 ? this.pendingOffset : 0;
    this.pendingOffset = 0;
    this._destroyHls(false);
    this._clearOverlay();
    this.clip = clip;
    this._renderRuler();
    this._setEventInfo();
    this._setStatus(`正在加载第 ${index + 1}/${total} 段…`);
    this.onEmpty('正在加载录像…');

    let info;
    try {
      info = await api.playlist(clip.id);
    } catch (e) {
      if (token !== this.token) return;
      this._setStatus('获取播放地址失败');
      this.onEmpty('回放失败');
      this.onLog('error', '获取回放地址失败：', e);
      return;
    }
    if (token !== this.token || !this.active) return;
    // 事件与 HLS 并行加载：不拖慢起播，加载完后自动画框/填时间轴。
    this._loadEvents(clip, token);

    if (!window.Hls || !window.Hls.isSupported()) {
      if (this.video.canPlayType('application/vnd.apple.mpegurl')) {
        this.video.muted = true;
        if (startOffset > 0) {
          this.video.addEventListener('loadedmetadata', () => {
            try {
              this.video.currentTime = startOffset;
            } catch {
              /* ignore */
            }
          }, { once: true });
        }
        this.video.src = info.url;
        this.video.play().catch(() => {});
        this._setStatus(`播放中 · 第 ${index + 1}/${total} 段`);
        this.onEmpty(null);
        this.onPlaying(true);
        this.onLog('info', '浏览器原生 HLS 播放', info.url);
        return;
      }
      this._setStatus('当前浏览器不支持回放');
      this.onEmpty('当前浏览器不支持回放');
      this.onLog('error', '当前浏览器不支持 MSE HLS');
      return;
    }

    const bearer = getToken();
    const hls = new window.Hls({
      enableWorker: true,
      lowLatencyMode: false,
      startPosition: 0,
      maxBufferLength: 30,
      manifestLoadingTimeOut: 15000,
      fragLoadingTimeOut: 60000,
      // 播放列表与分片都经 Go 反代鉴权：给 hls.js 的每个请求带上 Bearer token。
      xhrSetup: (xhr) => {
        if (bearer) xhr.setRequestHeader('Authorization', 'Bearer ' + bearer);
      },
    });
    this.hls = hls;
    hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
      if (token !== this.token) return;
      this.video.muted = true;
      this.video.playbackRate = 1;
      if (startOffset > 0) {
        try {
          this.video.currentTime = startOffset;
        } catch {
          /* ignore */
        }
      }
      this.video.play().catch((error) => {
        this.onLog('warn', '回放自动播放被拦截：', error);
        this._setStatus('点画面开始播放');
        this.onEmpty('点画面开始播放');
      });
      this._setStatus(
        `播放中 · 第 ${index + 1}/${total} 段 · ${fmtClock(clip.startMs)}–${fmtClock(clip.endMs)}`
      );
      this.onEmpty(null);
      this.onPlaying(true);
      this.onLog(
        'success',
        `回放第 ${index + 1}/${total} 段`,
        `${fmtClock(clip.startMs)}–${fmtClock(clip.endMs)}`
      );
    });
    hls.on(window.Hls.Events.ERROR, (_evt, data) => {
      if (token !== this.token || !data || !data.fatal) return;
      if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
        this._setStatus('录像加载失败');
      } else {
        this._setStatus('回放失败');
      }
      this.onEmpty('回放失败');
      this.onPlaying(false);
      this.onLog('error', 'HLS 回放失败：', data.type, data.details);
    });
    hls.loadSource(info.url);
    hls.attachMedia(this.video);
  }

  // ── AI 事件：加载 / 时间轴 / 叠加框 ─────────────────────────────────────

  async _loadEvents(clip, token) {
    const channel = clip.channel || this.getChannel();
    if (!channel) return;
    try {
      const data = await api.recordEvents({
        channel, start: clip.startMs, end: clip.endMs, limit: 1024,
      });
      if (token !== this.token) return;
      this._setEvents((data && data.events) || []);
      if (data && data.truncated) {
        this.onLog('warn', '本段事件较多，仅取前 1024 条');
      }
    } catch (e) {
      if (token !== this.token) return;
      this.onLog('warn', '读取录像事件失败：', e);
      this._setEvents([]);
    }
  }

  _setEvents(events) {
    this.events = (events || [])
      .filter((e) => e && typeof e.ts === 'number')
      .sort((a, b) => a.ts - b.ts);
    this._renderRuler();
    this._setEventInfo();
  }

  _clearOverlay() {
    this.events = [];
    this.clip = null;
    this.rulerEls = null;
    if (this.timelineEl) {
      this.timelineEl.replaceChildren();
      this.timelineEl.classList.add('hidden');
    }
    if (this.eventInfoEl) {
      this.eventInfoEl.textContent = '';
      this.eventInfoEl.classList.remove('has-events');
    }
    this._clearCanvas();
  }

  _clearCanvas() {
    if (!this.canvas) return;
    const ctx = this.canvas.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  _typeColor(type) {
    if (type & EVT_PERSON) return '#2ecc71';
    if (type & EVT_VEHICLE) return '#f1c40f';
    if (type & EVT_PET) return '#9b59b6';
    return '#1abc9c';
  }

  _typeNames(type) {
    const names = [];
    if (type & EVT_PERSON) names.push('人');
    if (type & EVT_VEHICLE) names.push('车');
    if (type & EVT_PET) names.push('宠物');
    if (type & EVT_OTHER) names.push('其它');
    return names.join('/');
  }

  _setEventInfo() {
    const el = this.eventInfoEl;
    if (!el) return;
    if (!this.clip) {
      el.textContent = '';
      el.classList.remove('has-events');
      return;
    }
    if (!this.events.length) {
      el.textContent = '本段无事件';
      el.classList.remove('has-events');
      return;
    }
    let person = 0, vehicle = 0, pet = 0, other = 0, typed = 0;
    for (const e of this.events) {
      const t = e.type | 0;
      typed += 1;
      if (t & EVT_PERSON) person += 1;
      if (t & EVT_VEHICLE) vehicle += 1;
      if (t & EVT_PET) pet += 1;
      if (t & EVT_OTHER) other += 1;
    }
    const parts = [];
    if (person) parts.push(`人 ${person}`);
    if (vehicle) parts.push(`车 ${vehicle}`);
    if (pet) parts.push(`宠物 ${pet}`);
    if (other) parts.push(`其它 ${other}`);
    el.textContent = `本段事件 ${typed} 条` + (parts.length ? ' · ' + parts.join(' · ') : '');
    el.classList.add('has-events');
  }

  // ── 日期时间轴（刻度 + 录像段 + 事件标记 + 缩放/拖动/点击跳转） ──────────

  _pickTickStep(span) {
    for (const s of TICK_STEPS) {
      if (span / s <= 10) return s;
    }
    return TICK_STEPS[TICK_STEPS.length - 1];
  }

  _resetRulerView() {
    if (!this.clips.length || this.dayEndMs <= this.dayStartMs) {
      this.viewStart = this.dayStartMs || 0;
      this.viewEnd = this.dayEndMs || 0;
      this._renderRuler();
      return;
    }
    const first = this.clips[0].startMs;
    const last = this.clips[this.clips.length - 1].endMs;
    const span = Math.max(MIN_VIEW_SPAN_MS, last - first);
    const pad = span * 0.04;
    this._setRulerView(first - pad, last + pad);
  }

  _setRulerView(start, end) {
    if (!this.dayStartMs || !this.dayEndMs) return;
    const full = this.dayEndMs - this.dayStartMs;
    const span = Math.min(full, Math.max(MIN_VIEW_SPAN_MS, end - start));
    let s = start;
    if (s < this.dayStartMs) s = this.dayStartMs;
    if (s + span > this.dayEndMs) s = this.dayEndMs - span;
    if (s < this.dayStartMs) s = this.dayStartMs;
    this.viewStart = s;
    this.viewEnd = s + span;
    this._renderRuler();
  }

  _zoomRuler(ev) {
    if (!this.dayStartMs || !this.dayEndMs || this.viewEnd <= this.viewStart) return;
    const el = (this.rulerEls && this.rulerEls.track) || this.timelineEl;
    const rect = el.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const anchor = this.viewStart + ratio * (this.viewEnd - this.viewStart);
    const factor = ev.deltaY > 0 ? 1.3 : 1 / 1.3;
    const span = (this.viewEnd - this.viewStart) * factor;
    const start = anchor - ratio * span;
    this._setRulerView(start, start + span);
  }

  _eventRuns() {
    const runs = [];
    for (const e of this.events) {
      const last = runs[runs.length - 1];
      if (last && e.ts - last.end <= SEG_GAP_MS) {
        last.end = e.ts;
        last.type |= e.type | 0;
      } else {
        runs.push({ start: e.ts, end: e.ts, type: e.type | 0 });
      }
    }
    return runs;
  }

  _renderRuler() {
    const el = this.timelineEl;
    if (!el) return;
    el.replaceChildren();
    this.rulerEls = null;
    if (!this.clips.length || !this.dayStartMs || !this.dayEndMs ||
      this.viewEnd <= this.viewStart) {
      el.classList.add('hidden');
      return;
    }
    el.classList.remove('hidden');
    const vs = this.viewStart;
    const ve = this.viewEnd;
    const span = ve - vs;
    const pct = (ms) => ((ms - vs) / span) * 100;

    // 刻度行：按可见跨度自适应步长，时间标签对齐本地日界（00:00 起）。
    const ticks = document.createElement('div');
    ticks.className = 'ruler-ticks';
    const step = this._pickTickStep(span);
    const dayStart = this.dayStartMs;
    const firstTick = dayStart + Math.ceil((vs - dayStart) / step) * step;
    for (let t = firstTick; t <= ve; t += step) {
      const p = pct(t);
      const tick = document.createElement('div');
      tick.className = 'ruler-tick';
      tick.style.left = `${p}%`;
      const label = document.createElement('span');
      label.className = 'ruler-tick-label';
      label.textContent = step >= 60000 ? fmtClock(t).slice(0, 5) : fmtClock(t);
      if (p > 90) label.classList.add('edge-end');
      tick.appendChild(label);
      ticks.appendChild(tick);
    }

    // 录像段轨道：蓝块=普通录像段，红块=有事件的段；点击跳转。
    const track = document.createElement('div');
    track.className = 'ruler-track';
    for (const clip of this.clips) {
      if (clip.endMs <= vs || clip.startMs >= ve) continue;
      const a = Math.max(clip.startMs, vs);
      const b = Math.min(clip.endMs, ve);
      const d = document.createElement('div');
      d.className = 'ruler-clip' + (clip.hasEvents ? ' has-events' : '');
      d.style.left = `${pct(a)}%`;
      d.style.width = `${Math.max(pct(b) - pct(a), 0.1)}%`;
      const names = clip.hasEvents ? this._typeNames(clip.eventTypes | 0) : '';
      d.title = `${fmtClock(clip.startMs)}–${fmtClock(clip.endMs)} · ${
        clip.hasEvents ? `有事件 ${clip.eventCount || ''}${names ? ' · ' + names : ''}` : '无事件'
      }（点击跳转）`;
      track.appendChild(d);
    }

    // 当前段已加载事件的时刻标记（黄线叠在红块上，放大后可见）。
    for (const r of this._eventRuns()) {
      if (r.end < vs || r.start > ve) continue;
      const a = Math.max(r.start, vs);
      const b = Math.min(r.end, ve);
      const m = document.createElement('div');
      m.className = 'ruler-evt';
      m.style.left = `${pct(a)}%`;
      m.style.width = `${Math.max(pct(b) - pct(a), 0.05)}%`;
      const names = this._typeNames(r.type);
      m.title = `事件 ${fmtClock(r.start)}${names ? ' · ' + names : ''}`;
      track.appendChild(m);
    }

    const head = document.createElement('div');
    head.className = 'ruler-head';
    head.style.display = 'none';

    el.appendChild(ticks);
    el.appendChild(track);
    el.appendChild(head);
    this.rulerEls = { el, track, head };
    this._updatePlayhead();
  }

  _updatePlayhead() {
    const head = this.rulerEls && this.rulerEls.head;
    if (!head) return;
    if (!this.clip || this.viewEnd <= this.viewStart) {
      head.style.display = 'none';
      return;
    }
    const t = this.clip.startMs + (this.video.currentTime || 0) * 1000;
    if (t < this.viewStart || t > this.viewEnd) {
      head.style.display = 'none';
      return;
    }
    const p = ((t - this.viewStart) / (this.viewEnd - this.viewStart)) * 100;
    head.style.display = '';
    head.style.left = `${p}%`;
  }

  _handleRulerClick(clientX) {
    if (!this.clips.length || this.viewEnd <= this.viewStart) return;
    const el = (this.rulerEls && this.rulerEls.track) || this.timelineEl;
    const rect = el.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const ms = this.viewStart + ratio * (this.viewEnd - this.viewStart);
    const clip = this.clips.find((c) => ms >= c.startMs && ms <= c.endMs);
    if (!clip) return;
    if (this.clip && clip.id === this.clip.id) {
      this._seekTo(ms);
      return;
    }
    this._jumpTo(clip, ms);
  }

  async _jumpTo(clip, ms) {
    const idx = this.clips.indexOf(clip);
    if (idx < 0) return;
    const token = ++this.token;
    this._destroyHls(false);
    this._clearOverlay();
    this.active = true;
    this._startDraw();
    this.pendingOffset = Math.max(0, (ms - clip.startMs) / 1000);
    await this._playClip(idx, token);
  }

  _seekTo(ts) {
    if (!this.clip) return;
    const dur = Math.max(0, (this.clip.endMs - this.clip.startMs) / 1000);
    const t = Math.min(Math.max(0, (ts - this.clip.startMs) / 1000), Math.max(0, dur - 0.05));
    try {
      this.video.currentTime = t;
      this.video.play().catch(() => {});
    } catch {
      /* ignore */
    }
  }

  _startDraw() {
    if (this.rafId) return;
    const loop = () => {
      if (!this.active) {
        this.rafId = 0;
        return;
      }
      this._draw();
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  _draw() {
    const clip = this.clip;
    // 时间轴播放进度线（无事件也更新）。
    this._updatePlayhead();
    const canvas = this.canvas;
    if (!canvas) return;
    const cw = canvas.clientWidth;
    const ch = canvas.clientHeight;
    if (!cw || !ch) return;
    const dpr = window.devicePixelRatio || 1;
    const pw = Math.round(cw * dpr);
    const ph = Math.round(ch * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, pw, ph);
    if (!clip || !this.events.length) return;
    const tMs = clip.startMs + (this.video.currentTime || 0) * 1000;
    // 取画面时刻之前最近的、仍在保持窗口内的事件（事件升序）。
    let det = null;
    for (const e of this.events) {
      if (e.ts > tMs + 150) break;
      if (tMs - e.ts <= BOX_HOLD_MS) det = e;
    }
    if (!det) return;
    const objs = det.objs || [];
    if (!objs.length) return;
    const vw = this.video.videoWidth || 0;
    const vh = this.video.videoHeight || 0;
    if (!vw || !vh) return;
    // 与实时页 live.js 同一套几何：video object-fit: contain 的显示区域 + 归一化坐标。
    const scale = Math.min(pw / vw, ph / vh);
    const dw = vw * scale;
    const dh = vh * scale;
    const ox = (pw - dw) / 2;
    const oy = (ph - dh) / 2;
    ctx.lineWidth = Math.max(2, dpr * 1.5);
    for (const o of objs) {
      const cls = o.cls | 0;
      const color = CLS_COLORS[((cls % CLS_COLORS.length) + CLS_COLORS.length) % CLS_COLORS.length];
      ctx.strokeStyle = color;
      ctx.strokeRect(ox + o.x * dw, oy + o.y * dh, o.bw * dw, o.bh * dh);
    }
  }

  _onEnded() {
    if (!this.active || this.token === 0) return;
    const next = this.clipIndex + 1;
    this.onLog('info', '当前段播放结束，继续下一段');
    this._playClip(next, this.token);
  }

  _destroyHls(resetStatus = true) {
    if (this.hls) {
      try {
        this.hls.destroy();
      } catch {
        /* ignore */
      }
      this.hls = null;
    }
    if (this.video) {
      try {
        this.video.pause();
      } catch {
        /* ignore */
      }
      this.video.removeAttribute('src');
      try {
        this.video.load();
      } catch {
        /* ignore */
      }
    }
    if (resetStatus) this._setStatus('选择日期后播放');
  }
}
