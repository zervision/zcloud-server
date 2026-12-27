// Package media 封装 zcloud 与内嵌媒体引擎（zmedia-fusion 子进程）的交互：
// 子进程守护（proc.go）、运行时配置生成（inigen.go）、本地 HTTP 客户端（client.go）、
// 云端录制自动启停（recorder.go）。
package media

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/zeroo-tech/zcloud/internal/config"
)

// Client 访问媒体引擎本地 HTTP API（仅回环）。
type Client struct {
	base   string
	secret string // 媒体引擎 [api] secret；为空时引擎只接受回环请求
	hc     *http.Client
}

// NewClient 以 addr（如 0.0.0.0:8080）构造本地客户端；通配监听地址自动归一为 127.0.0.1。
// secret 对应 zcloud.toml 的 media.api_secret（为空表示引擎未开 secret）。
func NewClient(addr, secret string) *Client {
	addr = config.DialAddr(addr)
	if !strings.HasPrefix(addr, "http://") && !strings.HasPrefix(addr, "https://") {
		addr = "http://" + addr
	}
	return &Client{
		base:   strings.TrimRight(addr, "/"),
		secret: secret,
		hc:     &http.Client{Timeout: 8 * time.Second},
	}
}

type apiResp struct {
	Code int             `json:"code"`
	Msg  string          `json:"msg"`
	Data json.RawMessage `json:"data"`
}

func (c *Client) getRaw(ctx context.Context, path string, q url.Values) ([]byte, error) {
	u := c.base + path
	if c.secret != "" {
		nq := make(url.Values, len(q)+1)
		for k, v := range q {
			nq[k] = v
		}
		nq.Set("secret", c.secret)
		q = nq
	}
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		return nil, fmt.Errorf("媒体引擎请求失败 %s: %w", path, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("媒体引擎 %s 返回 HTTP %d: %s", path, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return body, nil
}

// getData 调用媒体引擎 API，校验 code==0 并返回 data 字段原始 JSON。
func (c *Client) getData(ctx context.Context, path string, q url.Values) (json.RawMessage, error) {
	body, err := c.getRaw(ctx, path, q)
	if err != nil {
		return nil, err
	}
	var r apiResp
	if err := json.Unmarshal(body, &r); err != nil {
		return nil, fmt.Errorf("媒体引擎 %s 响应非 JSON: %w", path, err)
	}
	if r.Code != 0 {
		return nil, fmt.Errorf("媒体引擎 %s 返回错误 code=%d msg=%s", path, r.Code, r.Msg)
	}
	return r.Data, nil
}

// Health 探测媒体引擎是否可服务。
func (c *Client) Health(ctx context.Context) error {
	_, err := c.getRaw(ctx, "/index/api/system/health", nil)
	return err
}

// TurnCredentials 签发 TURN 临时凭证，返回 data 对象原样 JSON
// （{username,password,realm,ttl,expiresAt}）。
func (c *Client) TurnCredentials(ctx context.Context, user string, ttlSec int) (json.RawMessage, error) {
	q := url.Values{}
	if user != "" {
		q.Set("user", user)
	}
	if ttlSec > 0 {
		q.Set("ttl", strconv.Itoa(ttlSec))
	}
	return c.getData(ctx, "/index/api/turn/credentials", q)
}

// RecordStart 在媒体引擎上为 channel 启动录制（format: 3=fmp4）。
func (c *Client) RecordStart(ctx context.Context, channel string, format int) error {
	q := url.Values{"channel": {channel}}
	if format > 0 {
		q.Set("format", strconv.Itoa(format))
	}
	_, err := c.getData(ctx, "/index/api/storage/record/start", q)
	return err
}

// RecordStop 停止 channel 的录制任务。
func (c *Client) RecordStop(ctx context.Context, channel string) error {
	_, err := c.getData(ctx, "/index/api/storage/record/stop", url.Values{"channel": {channel}})
	return err
}

// Segment 是录像库里的一段（对应存储模块 DB 的一个对象）。
type Segment struct {
	Channel string `json:"channel"`
	Slot    uint32 `json:"slot"`
	Object  int64  `json:"object"`
	Format  int    `json:"format"`
	Locator string `json:"locator"`
	Start   int64  `json:"start"`
	End     int64  `json:"end"`
	Size    int64  `json:"size"`
}

// RecordQuery 查询 [fromMs, toMs] 内的录像分段；channel 空表示全部通道。
func (c *Client) RecordQuery(ctx context.Context, channel string, fromMs, toMs int64) ([]Segment, error) {
	q := url.Values{"start": {strconv.FormatInt(fromMs, 10)}, "end": {strconv.FormatInt(toMs, 10)}}
	if channel != "" {
		q.Set("channel", channel)
	}
	data, err := c.getData(ctx, "/index/api/storage/record/query", q)
	if err != nil {
		return nil, err
	}
	var out struct {
		Total    int       `json:"total"`
		Segments []Segment `json:"segments"`
	}
	if err := json.Unmarshal(data, &out); err != nil {
		return nil, fmt.Errorf("解析录像查询结果失败: %w", err)
	}
	return out.Segments, nil
}

// RecordEventAdd 上报一条检测事件到录像事件库（boxes 为归一化目标框 JSON 数组，
// 格式与 ai.detect 的 objs 一致：[{"cls","s","x","y","bw","bh"}]）。
func (c *Client) RecordEventAdd(ctx context.Context, channel string, utcMs int64, score float64,
	boxes json.RawMessage) error {
	q := url.Values{
		"channel": {channel},
		"utc_ms":  {strconv.FormatInt(utcMs, 10)},
		"score":   {strconv.FormatFloat(score, 'f', 3, 64)},
		"boxes":   {string(boxes)},
	}
	_, err := c.getData(ctx, "/index/api/storage/record/event/add", q)
	return err
}

// DetectEvent 是事件库的一条检测事件。
type DetectEvent struct {
	UtcMs int64           `json:"utcMs"`
	Type  uint32          `json:"type"`
	Score float64         `json:"score"`
	Boxes json.RawMessage `json:"boxes"`
}

// RecordEvents 查询 [fromMs, toMs] 内的检测事件（按时间升序，最多 limit 条）。
// truncated 为 true 表示超出 limit 被截断。
func (c *Client) RecordEvents(ctx context.Context, channel string, fromMs, toMs int64,
	limit int) ([]DetectEvent, bool, error) {
	q := url.Values{
		"start": {strconv.FormatInt(fromMs, 10)},
		"end":   {strconv.FormatInt(toMs, 10)},
	}
	if channel != "" {
		q.Set("channel", channel)
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	data, err := c.getData(ctx, "/index/api/storage/record/event/query", q)
	if err != nil {
		return nil, false, err
	}
	var out struct {
		Total     int           `json:"total"`
		Truncated bool          `json:"truncated"`
		Events    []DetectEvent `json:"events"`
	}
	if err := json.Unmarshal(data, &out); err != nil {
		return nil, false, fmt.Errorf("解析事件查询结果失败: %w", err)
	}
	return out.Events, out.Truncated, nil
}

// EventBucket 是事件时间轴汇总的一个桶：起点时刻、桶内事件数、类别位图（OR）。
type EventBucket struct {
	T    int64  `json:"t"`
	N    int    `json:"n"`
	Type uint32 `json:"type"`
}

// RecordEventSummary 把 [fromMs, toMs] 内事件按 bucketMs 分桶汇总。
func (c *Client) RecordEventSummary(ctx context.Context, channel string, fromMs, toMs,
	bucketMs int64) ([]EventBucket, error) {
	q := url.Values{
		"start":  {strconv.FormatInt(fromMs, 10)},
		"end":    {strconv.FormatInt(toMs, 10)},
		"bucket": {strconv.FormatInt(bucketMs, 10)},
	}
	if channel != "" {
		q.Set("channel", channel)
	}
	data, err := c.getData(ctx, "/index/api/storage/record/event/summary", q)
	if err != nil {
		return nil, err
	}
	var out struct {
		BucketMs int64         `json:"bucketMs"`
		Buckets  []EventBucket `json:"buckets"`
	}
	if err := json.Unmarshal(data, &out); err != nil {
		return nil, fmt.Errorf("解析事件汇总结果失败: %w", err)
	}
	return out.Buckets, nil
}

// MediaOnline 返回媒体引擎当前在线源集合，key 为 "app/stream"。
func (c *Client) MediaOnline(ctx context.Context) (map[string]bool, error) {
	data, err := c.getData(ctx, "/index/api/media/list", nil)
	if err != nil {
		return nil, err
	}
	var items []struct {
		App    string `json:"app"`
		Stream string `json:"stream"`
	}
	if err := json.Unmarshal(data, &items); err != nil {
		return nil, fmt.Errorf("解析 media/list 失败: %w", err)
	}
	set := make(map[string]bool, len(items))
	for _, it := range items {
		set[it.App+"/"+it.Stream] = true
	}
	return set, nil
}
