const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "statusline.js"), "utf8");

function createHarness(language = "zh-CN") {
  let now = new Date(2026, 11, 31, 12, 0, 0).getTime();
  class FixedDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
    static now() {
      return now;
    }
  }
  const sandbox = {
    console,
    document: { documentElement: { lang: language } },
    navigator: { language },
    Date: FixedDate,
    Map,
    Set,
    Promise,
    Math,
    Number,
    String,
    Array,
    Object,
  };
  vm.runInNewContext(
    `${source}
    globalThis.__pluginTest = {
      codexPlusUsageCompactNumber,
      codexPlusUsageContextLevel,
      codexPlusUsageDailySnapshot,
      codexPlusUsageLocalDateKey,
      codexPlusUsageLiveSpeed,
      codexPlusUsageRemember,
      codexPlusUsageRefreshDaily,
      codexPlusUsageSnapshot,
      codexPlusUsageSpeedDisplay,
      codexPlusUsageState,
      codexPlusUsageText,
      codexPlusUsageTokenNumber,
      codexPlusUsageToggleDailyView,
      codexPlusUsageHost,
      setSyncPlacement(fn) { codexPlusUsageSyncPlacement = fn; },
    };`,
    sandbox,
  );
  return {
    api: sandbox.__pluginTest,
    advance(ms) {
      now += ms;
    },
  };
}

test("今日总量遵循 Codex++ 用量面板口径，缓存输入不重复相加", () => {
  const { api } = createHarness();
  const snapshot = api.codexPlusUsageDailySnapshot({
    status: "ok",
    source: "gateway-usage",
    day: "2026-12-31",
    updatedAt: 123,
    totals: {
      inputTokens: 13_000_000,
      cachedTokens: 12_000_000,
      cachedKnown: true,
      outputTokens: 72_000,
      totalTokens: 13_072_000,
      calls: 95,
      errors: 2,
    },
    monthTotals: {
      inputTokens: 40_000_000,
      cachedTokens: 38_000_000,
      cachedKnown: true,
      outputTokens: 200_000,
      totalTokens: 40_200_000,
      calls: 240,
      errors: 3,
    },
    allTotals: {
      inputTokens: 120_000_000,
      cachedTokens: 110_000_000,
      cachedKnown: true,
      outputTokens: 500_000,
      totalTokens: 120_500_000,
      calls: 720,
      errors: 8,
    },
  }, "2026-12-31");
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.total, 13_072_000);
  assert.equal(snapshot.input, 13_000_000);
  assert.equal(snapshot.output, 72_000);
  assert.equal(snapshot.cached, 12_000_000);
  assert.equal(snapshot.monthTotal, 40_200_000);
  assert.equal(snapshot.monthInput, 40_000_000);
  assert.equal(snapshot.monthOutput, 200_000);
  assert.equal(snapshot.allTotal, 120_500_000);
  assert.equal(snapshot.allInput, 120_000_000);
  assert.equal(snapshot.allOutput, 500_000);
  assert.equal(api.codexPlusUsageCompactNumber(snapshot.total), "1.31千万");
  assert.equal(api.codexPlusUsageText().month("40.2M"), "本月 Token 40.2M");
  assert.equal(api.codexPlusUsageText().total("120.5M"), "总 Token 120.5M");
  const tooltip = api.codexPlusUsageText().dailyTooltip(snapshot);
  assert.match(tooltip, /总 Token 1.21亿/);
  assert.match(tooltip, /输入 1.2亿 · 输出 50万/);
  assert.match(tooltip, /请求 720（失败 8）/);
  assert.match(tooltip, /本月 4.02千万 · 今日 1.31千万/);
  assert.match(tooltip, /今日 → 本月 → 总计/);
});

test("点击累计项在今日、本月与总计之间循环，再点恢复", () => {
  const { api } = createHarness();
  api.setSyncPlacement(() => null);
  api.codexPlusUsageState.dailyUsage = { available: true, dayKey: "2026-12-31" };
  assert.equal(api.codexPlusUsageState.dailyView, "today");
  api.codexPlusUsageToggleDailyView();
  assert.equal(api.codexPlusUsageState.dailyView, "month");
  api.codexPlusUsageToggleDailyView();
  assert.equal(api.codexPlusUsageState.dailyView, "total");
  api.codexPlusUsageToggleDailyView();
  assert.equal(api.codexPlusUsageState.dailyView, "today");
});

test("缓存命中弹框展示本轮输入、缓存、未命中、调用次数与最近一次命中", () => {
  const { api } = createHarness();
  const t = Date.UTC(2026, 11, 31, 4, 0, 0);
  const snapshot = api.codexPlusUsageSnapshot({
    threadId: "thread-cache",
    events: [
      { t: new Date(t).toISOString(), turn_id: "old", input_tokens: 500, cached_input_tokens: 0, total_tokens: 520, context_window: 10000 },
      { t: new Date(t + 1000).toISOString(), turn_id: "turn-1", input_tokens: 100, cached_input_tokens: 40, total_tokens: 120, context_window: 10000 },
      { t: new Date(t + 2000).toISOString(), turn_id: "turn-1", input_tokens: 900, cached_input_tokens: 810, total_tokens: 1000, context_window: 10000 },
    ],
    requests: [],
    liveRequests: [],
  });
  assert.equal(snapshot.cache, 85);
  assert.deepEqual(
    {
      input: snapshot.cacheDetail.input,
      cached: snapshot.cacheDetail.cached,
      uncached: snapshot.cacheDetail.uncached,
      calls: snapshot.cacheDetail.calls,
      latestPercent: snapshot.cacheDetail.latestPercent,
    },
    { input: 1000, cached: 850, uncached: 150, calls: 2, latestPercent: 90 },
  );
  const tooltip = api.codexPlusUsageText().cacheTooltip(snapshot.cacheDetail);
  assert.match(tooltip, /本轮缓存命中 85\.0%/);
  assert.match(tooltip, /输入 Token 1,000/);
  assert.match(tooltip, /缓存读取 850/);
  assert.match(tooltip, /未缓存输入 150/);
  assert.match(tooltip, /模型调用 2 次/);
  assert.match(tooltip, /最近一次命中 90\.0%/);
});

test("缓存字段缺失时显示数据不完整，不把缺失值当成 0%", () => {
  const { api } = createHarness();
  const snapshot = api.codexPlusUsageSnapshot({
    threadId: "thread-missing-cache",
    events: [{
      t: "2026-12-31T04:00:00.000Z",
      turn_id: "turn-1",
      input_tokens: 100,
      total_tokens: 120,
      context_window: 10000,
    }],
    requests: [],
    liveRequests: [],
  });
  assert.equal(snapshot.cache, null);
  assert.equal(snapshot.cacheDetail.incomplete, true);
  assert.match(api.codexPlusUsageText().cacheTooltip(snapshot.cacheDetail), /缓存数据不完整/);
});

test("速度弹框在生成中对比实时估算与真实值，空闲时显示最近范围和样本数", () => {
  const { api } = createHarness();
  const now = new Date(2026, 11, 31, 12, 0, 0).getTime();
  const requests = [{
    threadId: "thread-test",
    success: true,
    durationMs: 5000,
    firstTokenMs: 1000,
    usage: { outputTokens: 800 },
  }];
  const liveRequests = [{
    threadId: "thread-test",
    phase: "generating",
    startedAtMs: now - 5000,
    firstTokenMs: 2000,
    estimatedOutputTokens: 900,
  }];
  const liveSnapshot = api.codexPlusUsageSnapshot({ threadId: "thread-test", events: [], requests, liveRequests });
  const liveDisplay = api.codexPlusUsageSpeedDisplay(liveSnapshot);
  assert.equal(liveDisplay.source, "live");
  assert.equal(liveDisplay.value, "300");
  const liveTip = api.codexPlusUsageText().speedTooltip({
    source: liveDisplay.source,
    value: liveDisplay.value,
    live: liveSnapshot.liveSpeedDetail,
    decode: liveSnapshot.decodeDetail,
  });
  assert.match(liveTip, /当前实时估算 ≈ 300 tok\/s/);
  assert.match(liveTip, /已估算输出 900 tokens · 首响应后 3\.0s/);
  assert.match(liveTip, /近期平均生成 200 tok\/s/);
  assert.match(liveTip, /上次回复 200 tok\/s/);

  const idleSnapshot = api.codexPlusUsageSnapshot({ threadId: "thread-test", events: [], requests, liveRequests: [] });
  const idleDisplay = api.codexPlusUsageSpeedDisplay(idleSnapshot);
  assert.equal(idleDisplay.source, "decode");
  const idleTip = api.codexPlusUsageText().speedTooltip({
    source: idleDisplay.source,
    value: idleDisplay.value,
    live: idleSnapshot.liveSpeedDetail,
    decode: idleSnapshot.decodeDetail,
  });
  assert.match(idleTip, /近期平均生成 200 tok\/s/);
  assert.match(idleTip, /上次回复 200 tok\/s/);
  assert.match(idleTip, /近 1 次：最慢 200 tok\/s · 最快 200 tok\/s/);

  const fallbackTip = api.codexPlusUsageText().speedTooltip({
    source: "throughput",
    value: "160",
    live: null,
    decode: null,
  });
  assert.match(fallbackTip, /本轮预估生成 160 tok\/s/);
  assert.match(fallbackTip, /使用会话事件估算/);
});

test("首响应弹框紧凑展示当前请求、最近一次和样本范围", () => {
  const { api } = createHarness();
  const now = new Date(2026, 11, 31, 12, 0, 0).getTime();
  const requests = [
    { threadId: "thread-test", success: true, durationMs: 5000, firstTokenMs: 1000, usage: { outputTokens: 800 } },
    { threadId: "thread-test", success: true, durationMs: 6000, firstTokenMs: 2000, usage: { outputTokens: 200 } },
  ];
  const waiting = api.codexPlusUsageSnapshot({
    threadId: "thread-test",
    events: [],
    requests,
    liveRequests: [{ threadId: "thread-test", phase: "waiting", startedAtMs: now - 2100 }],
  });
  assert.equal(waiting.firstTokenMs, 1200);
  assert.equal(waiting.firstTokenDetail.samples, 2);
  assert.equal(waiting.firstTokenDetail.minMs, 1000);
  assert.equal(waiting.firstTokenDetail.maxMs, 2000);
  assert.equal(waiting.activeRequest.elapsedMs, 2100);
  const waitingTip = api.codexPlusUsageText().ttftTooltip(waiting.firstTokenDetail, waiting.activeRequest);
  assert.match(waitingTip, /最近平均 1\.2s/);
  assert.match(waitingTip, /当前请求：等待首响应 2\.1s/);
  assert.match(waitingTip, /最近一次：首响应 1\.0s · 总耗时 5\.0s/);
  assert.match(waitingTip, /最近范围：1\.0s – 2\.0s · 2 次有效请求/);
  assert.doesNotMatch(waitingTip, /首响应后生成|加权/);

  const generating = api.codexPlusUsageSnapshot({
    threadId: "thread-test",
    events: [],
    requests,
    liveRequests: [{ threadId: "thread-test", phase: "generating", startedAtMs: now - 3500, firstTokenMs: 3200 }],
  });
  const generatingTip = api.codexPlusUsageText().ttftTooltip(generating.firstTokenDetail, generating.activeRequest);
  assert.match(generatingTip, /当前请求：本次首响应 3\.2s/);
});

test("上下文弹框只显示占用率、已用窗口和剩余 Token 三行", () => {
  const { api } = createHarness();
  const snapshot = api.codexPlusUsageSnapshot({
    threadId: "thread-context",
    events: [{
      t: "2026-12-31T04:00:00.000Z",
      turn_id: "turn-1",
      total_tokens: 147_456,
      context_window: 204_800,
    }],
    requests: [],
    liveRequests: [],
  });
  assert.equal(snapshot.context, 72);
  assert.equal(snapshot.contextDetail.percent, 72);
  assert.equal(snapshot.contextDetail.used, 147_456);
  assert.equal(snapshot.contextDetail.window, 204_800);
  assert.equal(snapshot.contextDetail.remaining, 57_344);
  const lines = api.codexPlusUsageText().contextTooltip(snapshot.contextDetail).split("\n");
  assert.deepEqual(lines, [
    "上下文占用 72.0%",
    "已用 14.75万 / 20.48万 tokens",
    "剩余 5.73万 tokens",
  ]);
});

test("上下文颜色低于 70% 为绿、70% 变黄、90% 变红", () => {
  const { api } = createHarness();
  assert.equal(api.codexPlusUsageContextLevel(null), "unknown");
  assert.equal(api.codexPlusUsageContextLevel(69.9), "safe");
  assert.equal(api.codexPlusUsageContextLevel(70), "warning");
  assert.equal(api.codexPlusUsageContextLevel(79.9), "warning");
  assert.equal(api.codexPlusUsageContextLevel(89.9), "warning");
  assert.equal(api.codexPlusUsageContextLevel(90), "danger");
  assert.equal(api.codexPlusUsageContextLevel(100), "danger");
});

test("缺少 totalTokens 时回退为输入加输出", () => {
  const { api } = createHarness();
  const snapshot = api.codexPlusUsageDailySnapshot({
    status: "ok",
    source: "gateway-usage",
    day: "2026-12-31",
    totals: { inputTokens: 1200, outputTokens: 34, cachedTokens: 800, cachedKnown: true },
  }, "2026-12-31");
  assert.equal(snapshot.total, 1234);
  assert.equal(api.codexPlusUsageCompactNumber(snapshot.total), "1,234");
});

test("大数字在中文界面折合为亿、千万和万，英文界面保留 K/M/B", () => {
  const zh = createHarness("zh-CN").api;
  assert.equal(zh.codexPlusUsageTokenNumber(411_471_778), "4.11亿");
  assert.equal(zh.codexPlusUsageTokenNumber(18_166_813), "1.82千万");
  assert.equal(zh.codexPlusUsageTokenNumber(894_121), "89.41万");
  assert.equal(zh.codexPlusUsageTokenNumber(1_234), "1,234");
  const en = createHarness("en-US").api;
  assert.equal(en.codexPlusUsageTokenNumber(13_072_000), "13.1M");
  assert.equal(en.codexPlusUsageTokenNumber(411_471_778), "411M");
});

test("后台不可用时保留可读原因", () => {
  const { api } = createHarness();
  const unavailable = api.codexPlusUsageDailySnapshot({
    status: "unavailable",
    source: "gateway-usage",
    message: "无法读取 Codex++ 今日用量统计",
  }, "2026-12-31");
  assert.equal(unavailable.available, false);
  assert.match(unavailable.message, /无法读取/);
});

test("读取用量面板同源后台并按 15 秒限频", async () => {
  const { api, advance } = createHarness();
  const state = api.codexPlusUsageState;
  state.running = true;
  state.generation = 1;
  state.dailyFetchedAt = 0;
  state.dailyUsage = null;
  api.setSyncPlacement(() => null);
  const calls = [];
  api.codexPlusUsageHost.daily = async (day) => {
    calls.push(day);
    return {
      status: "ok",
      source: "gateway-usage",
      day,
      totals: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100, cachedTokens: 800, cachedKnown: true },
    };
  };
  await api.codexPlusUsageRefreshDaily();
  await api.codexPlusUsageRefreshDaily();
  assert.equal(calls.length, 1);
  assert.equal(calls[0], "2026-12-31");
  assert.equal(state.dailyUsage.total, 1100);
  advance(15_001);
  await api.codexPlusUsageRefreshDaily();
  assert.equal(calls.length, 2);
});

test("日期键按本机日期生成", () => {
  const { api } = createHarness();
  assert.equal(api.codexPlusUsageLocalDateKey(new Date(2026, 11, 31, 23, 59).getTime()), "2026-12-31");
});

test("生成中优先显示当前请求的实时粗估，结束后使用真实请求速度", () => {
  const { api } = createHarness();
  const now = new Date(2026, 11, 31, 12, 0, 0).getTime();
  const liveRequests = [{
    id: "live-1",
    threadId: "thread-test",
    phase: "generating",
    startedAtMs: now - 5000,
    firstTokenMs: 2000,
    estimatedOutputTokens: 900,
  }];
  const completed = [{
    threadId: "thread-test",
    success: true,
    durationMs: 5000,
    firstTokenMs: 1000,
    usage: { outputTokens: 800 },
  }];
  const snapshot = api.codexPlusUsageSnapshot({ threadId: "thread-test", events: [], requests: completed, liveRequests });
  assert.equal(snapshot.liveSpeed, 300);
  assert.equal(snapshot.decodeSpeed, 200);
  const display = api.codexPlusUsageSpeedDisplay(snapshot);
  assert.equal(display.source, "live");
  assert.equal(display.value, "300");
});

test("正在等待首 Token 或尚无流式估算时保留最近完成请求的真实速度", () => {
  const { api } = createHarness();
  const completed = [{
    threadId: "thread-test",
    success: true,
    durationMs: 5000,
    firstTokenMs: 1000,
    usage: { outputTokens: 800 },
  }];
  const snapshot = api.codexPlusUsageSnapshot({
    threadId: "thread-test",
    events: [],
    requests: completed,
    liveRequests: [{ threadId: "thread-test", phase: "waiting", startedAtMs: Date.now() - 5000 }],
  });
  assert.equal(snapshot.liveSpeed, null);
  assert.equal(api.codexPlusUsageSpeedDisplay(snapshot).source, "decode");
  assert.equal(api.codexPlusUsageSpeedDisplay(snapshot).value, "200");
});

test("实时状态在没有 rollout 事件时也能进入渲染缓存", () => {
  const { api } = createHarness();
  const now = new Date(2026, 11, 31, 12, 0, 0).getTime();
  api.codexPlusUsageState.cache.clear();
  api.codexPlusUsageRemember("thread-live", {
    threadId: "thread-live",
    events: [],
    requests: [],
    liveRequests: [{
      threadId: "thread-live",
      phase: "generating",
      startedAtMs: now - 4000,
      firstTokenMs: 1000,
      estimatedOutputTokens: 600,
    }],
  });
  const snapshot = api.codexPlusUsageSnapshot(api.codexPlusUsageState.cache.get("thread-live"));
  assert.equal(snapshot.liveSpeed, 200);
});

test("后台只读汇总 gateway-usage.json，覆盖当天全部请求", async () => {
  const { default: createDailyUsage } = await import(pathToFileURL(path.join(__dirname, "..", "daily-usage.mjs")).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-statusline-daily-"));
  try {
    fs.writeFileSync(path.join(dir, "gateway-usage.json"), JSON.stringify({
      version: 1,
      days: {
        "2026-12-31": [{
          calls: 1,
          errors: 1,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          tokenMeteredCalls: 0,
        }, {
          calls: 142,
          errors: 1,
          inputTokens: 28_603_184,
          outputTokens: 107_632,
          cachedTokens: 28_199_680,
          tokenMeteredCalls: 141,
          cachedTokensKnownCalls: 141,
        }],
        "2026-12-30": [{
          calls: 10,
          errors: 0,
          inputTokens: 1_000_000,
          outputTokens: 20_000,
          cachedTokens: 900_000,
          tokenMeteredCalls: 10,
          cachedTokensKnownCalls: 10,
        }],
        "2026-11-30": [{
          calls: 99,
          errors: 0,
          inputTokens: 9_000_000,
          outputTokens: 900_000,
          cachedTokens: 8_000_000,
          tokenMeteredCalls: 99,
          cachedTokensKnownCalls: 99,
        }],
      },
    }));
    const result = await createDailyUsage({ stateDir: dir }).today({ day: "2026-12-31" });
    assert.equal(result.status, "ok");
    assert.equal(result.source, "gateway-usage");
    assert.equal(result.totals.calls, 143);
    assert.equal(result.totals.errors, 2);
    assert.equal(result.totals.inputTokens, 28_603_184);
    assert.equal(result.totals.outputTokens, 107_632);
    assert.equal(result.totals.totalTokens, 28_710_816);
    assert.equal(result.totals.cachedKnown, true);
    assert.equal(result.monthTotals.calls, 153);
    assert.equal(result.monthTotals.inputTokens, 29_603_184);
    assert.equal(result.monthTotals.outputTokens, 127_632);
    assert.equal(result.monthTotals.totalTokens, 29_730_816);
    assert.equal(result.monthTotals.cachedKnown, true);
    assert.equal(result.allTotals.calls, 252);
    assert.equal(result.allTotals.inputTokens, 38_603_184);
    assert.equal(result.allTotals.outputTokens, 1_027_632);
    assert.equal(result.allTotals.totalTokens, 39_630_816);
    assert.equal(result.allTotals.cachedKnown, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("后台在当天尚无记录或文件尚未生成时返回真实零值", async () => {
  const { default: createDailyUsage } = await import(pathToFileURL(path.join(__dirname, "..", "daily-usage.mjs")).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-statusline-empty-"));
  try {
    const missing = await createDailyUsage({ stateDir: dir }).today({ day: "2026-12-31" });
    assert.equal(missing.status, "ok");
    assert.equal(missing.totals.totalTokens, 0);
    assert.equal(missing.totals.calls, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
