package media

import (
	"context"
	"encoding/json"
	"log/slog"
	"sort"
	"sync"
	"time"

	"github.com/zeroo-tech/zcloud/internal/signaling"
)

// FormatFMP4 是存储模块的录制格式编码（1=ps，2=mp4，3=fmp4）。
const FormatFMP4 = 3

// Recorder 实现 signaling.RecorderHook：设备流推流上线时在媒体引擎上启动 fMP4
// 录制任务，流停止（或设备离线）时停止任务。
//
// 录制通道键（channel_key）直接取流名（设备 signaling.streams，如 main/sub），
// 录像目录为 <record.dir>/fmp4/<channel_key>/<日期>/<时分秒>/。
// Hub 的事件协程串行回调本类型，故这里可以同步做 HTTP（每次 5s 超时）。
type Recorder struct {
	client  *Client
	format  int
	mu      sync.Mutex
	pushing map[string]int // channel -> 正在推该流的流数（通常为 1）

	// StreamDetect 的落库节流与告警节流（仅 Hub 录制事件协程调用，无并发）。
	lastDetect map[string]time.Time
	lastWarn   time.Time
}

// kDetectMinInterval 检测事件落库节流：与设备侧录制事件上报同节奏（500ms 一帧，
// 回放叠加保持窗口 800ms 与之配套）。实时的 ai.detect 转发不受此限。
const kDetectMinInterval = 500 * time.Millisecond

// kMaxEventBoxes 单条事件最多保留的目标框数（按置信度取前 N）：引擎事件库
// boxes 上限 1280 字节，16 个框约 1KB。
const kMaxEventBoxes = 16

type detectBox struct {
	Cls int     `json:"cls"`
	S   float64 `json:"s"`
	X   float64 `json:"x"`
	Y   float64 `json:"y"`
	Bw  float64 `json:"bw"`
	Bh  float64 `json:"bh"`
}

// NewRecorder 构造录制管理器；format 取 FormatFMP4 等。
func NewRecorder(client *Client, format int) *Recorder {
	if format <= 0 {
		format = FormatFMP4
	}
	return &Recorder{
		client:     client,
		format:     format,
		pushing:    make(map[string]int),
		lastDetect: make(map[string]time.Time),
	}
}

var _ signaling.RecorderHook = (*Recorder)(nil)
var _ signaling.DetectRecorderHook = (*Recorder)(nil)

// StreamPushing 某路流开始推流：该通道首个流上线时启动录制任务。
func (r *Recorder) StreamPushing(deviceID, app, stream string) {
	r.mu.Lock()
	r.pushing[stream]++
	first := r.pushing[stream] == 1
	r.mu.Unlock()
	if !first {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := r.client.RecordStart(ctx, stream, r.format); err != nil {
		// 任务已存在（auto_resume 恢复）也走这里，仅告警不致命。
		slog.Warn("启动云端录制失败", "channel", stream, "device", deviceID, "err", err)
		return
	}
	slog.Info("云端录制已启动", "channel", stream, "device", deviceID, "app", app)
}

// StreamIdle 某路流停推/设备离线：该通道没有推流中的流后停止录制任务。
func (r *Recorder) StreamIdle(deviceID, app, stream string) {
	r.mu.Lock()
	n := r.pushing[stream]
	if n > 1 {
		r.pushing[stream] = n - 1
		r.mu.Unlock()
		return
	}
	delete(r.pushing, stream)
	r.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := r.client.RecordStop(ctx, stream); err != nil {
		slog.Warn("停止云端录制失败", "channel", stream, "device", deviceID, "err", err)
		return
	}
	slog.Info("云端录制已停止", "channel", stream, "device", deviceID, "app", app)
}

// StreamDetect 实现 signaling.DetectRecorderHook：录制期间把设备 ai.detect 的检测帧
// 写入媒体引擎的录像事件库。时间戳取 payload 的 ts_ms（UTC 毫秒，与录像对象同一
// 时间轴），旧设备只有 pts_ms 时回退用它，都没有取当前时间。
// Hub 录制事件协程串行回调，此处同步走本地 HTTP（2s 超时）。
func (r *Recorder) StreamDetect(deviceID, app, stream string, payload json.RawMessage) {
	now := time.Now()
	if last, ok := r.lastDetect[stream]; ok && now.Sub(last) < kDetectMinInterval {
		return
	}
	var det struct {
		TsMs  int64           `json:"ts_ms"`
		PtsMs int64           `json:"pts_ms"`
		Objs  json.RawMessage `json:"objs"`
	}
	if err := json.Unmarshal(payload, &det); err != nil {
		return
	}
	var objs []detectBox
	if len(det.Objs) == 0 || json.Unmarshal(det.Objs, &objs) != nil || len(objs) == 0 {
		return
	}
	r.lastDetect[stream] = now
	ts := det.TsMs
	if ts <= 0 {
		ts = det.PtsMs
	}
	if ts <= 0 {
		ts = now.UnixMilli()
	}
	best := 0.0
	for _, o := range objs {
		if o.S > best {
			best = o.S
		}
	}
	raw := det.Objs
	if len(objs) > kMaxEventBoxes {
		// 目标过多时按置信度取前 N 个重编码（保证不超过事件库 boxes 上限）。
		sort.SliceStable(objs, func(i, j int) bool { return objs[i].S > objs[j].S })
		trimmed, err := json.Marshal(objs[:kMaxEventBoxes])
		if err != nil {
			return
		}
		raw = trimmed
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := r.client.RecordEventAdd(ctx, stream, ts, best, raw); err != nil {
		if now.Sub(r.lastWarn) >= 5*time.Second {
			r.lastWarn = now
			slog.Warn("检测事件落事件库失败", "channel", stream, "device", deviceID, "err", err)
		}
	}
}
