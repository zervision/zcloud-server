// playback.js：录像回放（与 ipc-mini 云端页面一致：日期下拉 + 主画面播放）。
// 云端录像按 fMP4 存储，服务端以 HLS（m3u8 + init.mp4 + m4s，路径
// /zcs_server/hls/<object>/...）经 Go 反代提供，页面用 hls.js 播放。
// PS/MP4 格式录像仅桌面客户端可播，列表里过滤掉不可网页回放的片段。
// 同一天的录像按时间顺序连续播放，一段结束自动接下一段。
//
// AI 事件融合（卷四）：录制期间检测帧已入事件库，回放时按
//   utc = clip.startMs + video.currentTime * 1000
// 把事件时间映射到画面 —— canvas 叠加目标框（与实时页同款归一化坐标/配色），
// 时间轴色条标出有事件的时段（可点击跳转），日期下拉标出有事件的段数。

import { api, getToken } from './api.js';
import { fmtClock, fmtDate } from './ui.js';

const MAX_BACK_DAYS = 6;
// 事件框与画面时刻的匹配窗口：设备侧检测约 500ms 一帧，向后保持 800ms。
const BOX_HOLD_MS = 800;
// 时间轴相邻事件合并为同一色条的间隔（避免密集目标画成碎点）。
const SEG_GAP_MS = 1500;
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
    this.playhead = null;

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
      this.timelineEl.addEventListener('click', (ev) => {
        const seg = ev.target && ev.target.closest ? ev.target.closest('.evt-seg') : null;
        if (!seg || !this.clip) return;
        const ts = Number(seg.dataset.ms);
        if (Number.isFinite(ts)) this._seekTo(ts);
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
    if (!this.clips.length) {
      this.active = false;
      this._setStatus('当天没有可回放的录像');
      this.onEmpty('暂无录像');
      return;
    }
    this.active = true;
    this._startDraw();
    await this._playClip(0, token);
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
    this._destroyHls(false);
    this._clearOverlay();
    this.clip = clip;
    this._renderTimeline();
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
    this._renderTimeline();
    this._setEventInfo();
  }

  _clearOverlay() {
    this.events = [];
    this.clip = null;
    this.playhead = null;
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

  _renderTimeline() {
    const el = this.timelineEl;
    if (!el) return;
    el.replaceChildren();
    this.playhead = null;
    const clip = this.clip;
    if (!clip || clip.endMs <= clip.startMs) {
      el.classList.add('hidden');
      return;
    }
    el.classList.remove('hidden');
    const span = clip.endMs - clip.startMs;
    // 相邻事件（间隔 <= SEG_GAP_MS）合并为一个色条；类别位取并集。
    const segs = [];
    for (const e of this.events) {
      const last = segs[segs.length - 1];
      if (last && e.ts - last.start <= SEG_GAP_MS) {
        last.end = e.ts;
        last.type |= e.type | 0;
      } else {
        segs.push({ start: e.ts, end: e.ts, type: e.type | 0 });
      }
    }
    for (const s of segs) {
      const div = document.createElement('div');
      div.className = 'evt-seg';
      const left = Math.max(0, Math.min(100, ((s.start - clip.startMs) / span) * 100));
      const width = Math.max(0.6, Math.min(100 - left, ((s.end - s.start) / span) * 100));
      div.style.left = `${left}%`;
      div.style.width = `${width}%`;
      div.style.background = this._typeColor(s.type);
      div.dataset.ms = String(s.start);
      const label = this._typeNames(s.type);
      div.title = `事件 ${fmtClock(s.start)}${label ? ' · ' + label : ''}（点击跳转）`;
      el.appendChild(div);
    }
    const head = document.createElement('div');
    head.className = 'evt-playhead';
    head.style.left = '0%';
    el.appendChild(head);
    this.playhead = head;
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
    // 时间轴播放进度白线（无事件也更新）。
    if (clip && this.playhead && clip.endMs > clip.startMs) {
      const span = clip.endMs - clip.startMs;
      const ratio = Math.max(0, Math.min(1, ((this.video.currentTime || 0) * 1000) / span));
      this.playhead.style.left = `${ratio * 100}%`;
    }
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
