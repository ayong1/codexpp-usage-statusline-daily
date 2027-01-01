  /**
   * 输入框下方用量状态栏：解码速度 / 首 token 延迟 / 缓存命中率 / 上下文占用，
   * 以及已完成消息的末次模型调用 token 用量。
   *
   * 缓存和上下文来自 Codex 自己写的 rollout 记录（`event_msg.token_count`），解码速度
   * 来自 Codex++ 的请求日志。首 token 延迟也来自同一份请求日志，按输出 token 加权。
   * 缓存命中 = cached_input_tokens / input_tokens，上下文占用 =
   * last_token_usage.total_tokens / model_context_window。这里的 model_context_window
   * 正是 Codex++ 注入 model_catalog_json 后 Codex 认到的每模型窗口，所以按模型配置
   * 窗口的功能会直接反映在这一项上。
   *
   * 状态栏的实时数字走 `/thread-usage-live`，宿主只读文件尾部。消息 token 用量需要
   * 完整 turn 记录，只在进入会话和收到 `turn/completed` 时读取一次 `/thread-usage-history`，
   * 不参与秒级轮询。
   *
   * 节点放进公开插槽 composer.below 给的容器（输入框下方、卡片外）；插槽就绪前挂在同一输入框根节点。
   * 旧版 Codex 没有 [data-composer-surface-variant]，退回旧类名或输入框所在的 form，
   * 会话 id 退回 Codex++ 认的当前会话，挂不上时写诊断日志（issue #2753）。
   * 节点带 data-codex-plus-ext，扫描调度器会把它排除在
   * 自喂循环之外（issue #1960）。
   *
   * 这是官方拓展包「用量状态栏」的引擎：只用公开接口，后端调用、诊断、当前会话都由 main.js 经
   * codexPlusUsageHost 传进来（ctx.call / codexPlus.currentSession）。
   */
  const codexPlusUsageOwner = "usage-statusline-daily";
  /** main.js 在拓展装上时填好：调清单里声明的路由、写诊断日志、取 Codex++ 认的当前会话 id。 */
  const codexPlusUsageHost = {
    call: () => Promise.reject(new Error("用量状态栏还没装上")),
    daily: () => Promise.reject(new Error("今日用量后台还没装上")),
    diagnose: () => {},
    legacySessionId: () => "",
  };

  const codexPlusUsageStatusLineId = "codex-plus-usage-statusline-daily";
  const codexPlusUsageStyleId = "codex-plus-usage-statusline-daily-style";
  /** 空闲轮询间隔；最近有 token 事件时切到活跃间隔。 */
  const codexPlusUsageIdleIntervalMs = 5000;
  /** 本轮在跑（最近有事件）时的间隔。 */
  const codexPlusUsageActiveIntervalMs = 1200;
  /** 已经拿到会话、但还没写出第一条 token 事件时的间隔。 */
  const codexPlusUsageWarmupIntervalMs = 2500;
  /** 今日累计读取 Codex++ 用量索引，避免跟随 1.2 秒的速度轮询重复扫描。 */
  const codexPlusUsageDailyRefreshMs = 15000;
  /** 最近一条 token 事件超过这个时间就认为本轮已经结束，速度值转为淡化显示。 */
  const codexPlusUsageStaleMs = 120000;
  /** 解码速度取最近多少次已完成请求的加权平均，避免单次短回答放大速度。 */
  const codexPlusUsageDecodeSampleLimit = 10;
  /** 首 token 延迟与解码速度共用最近成功请求窗口。 */
  const codexPlusUsageFirstTokenSampleLimit = codexPlusUsageDecodeSampleLimit;
  /** 低于这个窗口的样本无法区分真实解码与上游整块/压缩下发，不能拿来算速度。 */
  const codexPlusUsageMinTimingWindowMs = 50;
  /** 单路模型流不可能达到这个量级；超过时按整块回放等异常遥测丢弃。 */
  const codexPlusUsageMaxPlausibleTps = 5000;
  /** 上下文占用的纯视觉提醒阈值；不代表模型自身限制。 */
  const codexPlusUsageContextWarningPercent = 70;
  const codexPlusUsageContextDangerPercent = 90;
  /** 完整 turn 用量只在进入会话和完成后刷新；短时间内虚拟滚动重挂载不必整读 rollout。 */
  const codexPlusUsageTurnUsageCacheMs = 300000;
  /** 连续失败到这个次数后停掉轮询，避免桥接不可用时每秒写诊断日志。 */
  const codexPlusUsageFailureLimit = 5;

  const codexPlusUsageState = {
    /** 拓展装着时为 true：观察与轮询只在这期间跑。 */
    running: false,
    generation: 0,
    timer: 0,
    pollJob: null,
    emptyRounds: 0,
    node: null,
    parts: null,
    threadId: "",
    failures: 0,
    inFlight: false,
    lastFingerprint: "",
    cache: new Map(),
    /** 当日跨会话累计，来自 Codex++「用量」面板同源的 /usage/history。 */
    dailyUsage: null,
    /** 点击底栏累计项时切换：today / month；悬停始终展示本月明细。 */
    dailyView: "today",
    dailyFetchedAt: 0,
    dailyInFlight: false,
    turnUsage: new Map(),
    turnUsageInFlight: new Map(),
    turnUsageLiveInFlight: new Map(),
    observer: null,
    placementFrame: null,
    /** 页面里出现过新版 composer 标记后就不再走旧版兜底。 */
    modernDom: false,
    /** 已经写过的诊断原因，每个页面生命周期一条只记一次。 */
    diagnosed: new Set(),
    /** composer.below 插槽给的容器（每个输入框一个），由 main.js 增删。 */
    slotHosts: new Set(),
  };

  function codexPlusUsageVisible(node) {
    if (!node || typeof node.getBoundingClientRect !== "function") return false;
    const rect = node.getBoundingClientRect?.();
    return !!rect && rect.width > 0 && rect.height > 0;
  }

  const codexPlusUsageSvgNs = "http://www.w3.org/2000/svg";

  /**
   * 速度项只显示数字，名称和口径放在悬停提示里。主值是首 token 之后的纯解码速度；
   * rollout 还能算出含首 token 等待和工具执行的输出吞吐，只放在提示里作对比。
   */
  function codexPlusUsageText() {
    const language = (document.documentElement?.lang || navigator.language || "").toLowerCase();
    return language.startsWith("zh")
      ? {
        speed: (value) => `${value} tok/s`,
        speedTooltip: ({ source, value, live, decode }) => {
          const rate = (number) => number == null ? "--" : `${Math.round(number)} tok/s`;
          if (source === "live") {
            const lines = [`当前实时估算 ≈ ${value} tok/s`];
            if (live?.estimatedOutputTokens != null && live?.decodeElapsedMs != null) {
              lines.push(`已估算输出 ${codexPlusUsageTokenNumber(live.estimatedOutputTokens)} tokens · 首响应后 ${(live.decodeElapsedMs / 1000).toFixed(1)}s`);
            }
            if (decode?.averageTps != null) {
              lines.push(`近期平均生成 ${rate(decode.averageTps)}`);
              if (decode.latestTps != null) lines.push(`上次回复 ${rate(decode.latestTps)}`);
            } else {
              lines.push("暂无已完成真实样本");
            }
            return lines.join("\n");
          }
          if (source === "decode") {
            const lines = [`近期平均生成 ${value} tok/s`];
            if (decode?.latestTps != null) lines.push(`上次回复 ${rate(decode.latestTps)}`);
            if (decode?.samples > 0) lines.push(`近 ${decode.samples} 次：最慢 ${rate(decode.minTps)} · 最快 ${rate(decode.maxTps)}`);
            return lines.join("\n");
          }
          if (source === "throughput") return [`本轮预估生成 ${value} tok/s`, "暂无本地请求样本，使用会话事件估算"].join("\n");
          return "暂时没有速度数据";
        },
        ttft: (value) => `首响应 ${value}`,
        ttftTooltip: (detail, active) => {
          const seconds = (value) => value == null ? "--" : `${(Math.max(0, Number(value)) / 1000).toFixed(1)}s`;
          const lines = [`首响应 · 最近平均 ${seconds(detail?.averageMs)}`];
          if (!active) lines.push("当前请求：空闲");
          else if (active.firstTokenMs != null) lines.push(`当前请求：本次首响应 ${seconds(active.firstTokenMs)}`);
          else lines.push(`当前请求：等待首响应 ${seconds(active.elapsedMs)}`);
          if (detail?.latest) {
            lines.push(`最近一次：首响应 ${seconds(detail.latest.firstTokenMs)}${detail.latest.totalMs == null ? "" : ` · 总耗时 ${seconds(detail.latest.totalMs)}`}`);
          }
          if (detail?.samples > 0) {
            lines.push(`最近范围：${seconds(detail.minMs)} – ${seconds(detail.maxMs)} · ${detail.samples} 次有效请求`);
          } else {
            lines.push("最近范围：暂无已完成样本");
          }
          return lines.join("\n");
        },
        cache: (value) => `缓存命中 ${value}`,
        cacheTooltip: (detail) => {
          if (detail?.incomplete) return "本轮缓存数据不完整，部分调用未上报缓存字段";
          if (!detail?.calls || detail.percent == null) return "本轮暂时没有缓存数据";
          return [
            `本轮缓存命中 ${detail.percent.toFixed(1)}%`,
            `输入 Token ${codexPlusUsageTokenNumber(detail.input)}`,
            `缓存读取 ${codexPlusUsageTokenNumber(detail.cached)}`,
            `未缓存输入 ${codexPlusUsageTokenNumber(detail.uncached)}`,
            `模型调用 ${codexPlusUsageFormatNumber(detail.calls)} 次`,
            `最近一次命中 ${detail.latestPercent == null ? "--" : `${detail.latestPercent.toFixed(1)}%`}`,
          ].join("\n");
        },
        daily: (value) => `今日 Token ${value}`,
        month: (value) => `本月 Token ${value}`,
        total: (value) => `总 Token ${value}`,
        dailyTooltip: (daily) => {
          if (!daily?.available) return daily?.pending ? "正在读取累计 Token…" : (daily?.message || "Codex++ 用量统计不可用");
          return [
            `总 Token ${codexPlusUsageTokenNumber(daily.allTotal)}`,
            `输入 ${codexPlusUsageTokenNumber(daily.allInput)} · 输出 ${codexPlusUsageTokenNumber(daily.allOutput)}`,
            daily.allCachedKnown ? `缓存输入 ${codexPlusUsageTokenNumber(daily.allCached)}` : "",
            daily.allCalls > 0 ? `请求 ${codexPlusUsageFormatNumber(daily.allCalls)}${daily.allErrors > 0 ? `（失败 ${codexPlusUsageFormatNumber(daily.allErrors)}）` : ""}` : "",
            `本月 ${codexPlusUsageTokenNumber(daily.monthTotal)} · 今日 ${codexPlusUsageTokenNumber(daily.total)}`,
            "点击切换：今日 → 本月 → 总计",
          ].filter(Boolean).join("\n");
        },
        context: (value) => value,
        contextTooltip: (detail) => {
          if (!detail || !(detail.window > 0)) {
            return ["上下文占用 --", "已用 -- / -- tokens", "剩余 -- tokens"].join("\n");
          }
          return [
            `上下文占用 ${detail.percent == null ? "--" : `${detail.percent.toFixed(1)}%`}`,
            `已用 ${codexPlusUsageTokenNumber(detail.used)} / ${codexPlusUsageTokenNumber(detail.window)} tokens`,
            `剩余 ${detail.remaining == null ? "--" : codexPlusUsageTokenNumber(detail.remaining)} tokens`,
          ].join("\n");
        },
        turnUsage: (value) => `${value} tokens`,
        aria: "用量状态栏",
        separator: "：",
        comma: "，",
        turnUsageTitle: (usage) => [
          `本条消息 ${codexPlusUsageTokenNumber(usage.total)} tokens`,
          `输入 ${codexPlusUsageTokenNumber(usage.input)}`,
          `缓存输入 ${codexPlusUsageTokenNumber(usage.cached)}`,
          `输出 ${codexPlusUsageTokenNumber(usage.output)}`,
          usage.reasoning > 0 ? `推理 ${codexPlusUsageTokenNumber(usage.reasoning)}` : "",
          usage.contextLimit > 0 ? `上下文 ${codexPlusUsageTokenNumber(usage.total)} / ${codexPlusUsageTokenNumber(usage.contextLimit)}` : "",
        ].filter(Boolean).join(" · "),
      }
      : {
        speed: (value) => `${value} tok/s`,
        speedTooltip: ({ source, value, live, decode }) => {
          const rate = (number) => number == null ? "--" : `${Math.round(number)} tok/s`;
          if (source === "live") {
            const lines = [`Current live estimate ≈ ${value} tok/s`];
            if (live?.estimatedOutputTokens != null && live?.decodeElapsedMs != null) {
              lines.push(`Estimated output ${codexPlusUsageTokenNumber(live.estimatedOutputTokens)} tokens · ${(live.decodeElapsedMs / 1000).toFixed(1)}s after first response`);
            }
            if (decode?.averageTps != null) {
              lines.push(`Recent average generation ${rate(decode.averageTps)}`);
              if (decode.latestTps != null) lines.push(`Last reply ${rate(decode.latestTps)}`);
            } else {
              lines.push("No completed real sample yet");
            }
            return lines.join("\n");
          }
          if (source === "decode") {
            const lines = [`Recent average generation ${value} tok/s`];
            if (decode?.latestTps != null) lines.push(`Last reply ${rate(decode.latestTps)}`);
            if (decode?.samples > 0) lines.push(`Last ${decode.samples}: slowest ${rate(decode.minTps)} · fastest ${rate(decode.maxTps)}`);
            return lines.join("\n");
          }
          if (source === "throughput") return [`Estimated generation this turn ${value} tok/s`, "No local request samples; estimated from session events"].join("\n");
          return "No speed data yet";
        },
        ttft: (value) => `first response ${value}`,
        ttftTooltip: (detail, active) => {
          const seconds = (value) => value == null ? "--" : `${(Math.max(0, Number(value)) / 1000).toFixed(1)}s`;
          const lines = [`First response · recent average ${seconds(detail?.averageMs)}`];
          if (!active) lines.push("Current request: idle");
          else if (active.firstTokenMs != null) lines.push(`Current request: first response ${seconds(active.firstTokenMs)}`);
          else lines.push(`Current request: waiting for first response ${seconds(active.elapsedMs)}`);
          if (detail?.latest) {
            lines.push(`Latest: first response ${seconds(detail.latest.firstTokenMs)}${detail.latest.totalMs == null ? "" : ` · total ${seconds(detail.latest.totalMs)}`}`);
          }
          if (detail?.samples > 0) {
            lines.push(`Recent range: ${seconds(detail.minMs)} – ${seconds(detail.maxMs)} · ${detail.samples} valid requests`);
          } else {
            lines.push("Recent range: no completed samples yet");
          }
          return lines.join("\n");
        },
        cache: (value) => `cache hit ${value}`,
        cacheTooltip: (detail) => {
          if (detail?.incomplete) return "Cache data for this turn is incomplete: some calls did not report cache fields";
          if (!detail?.calls || detail.percent == null) return "No cache data for this turn yet";
          return [
            `This turn cache hit ${detail.percent.toFixed(1)}%`,
            `input tokens ${codexPlusUsageTokenNumber(detail.input)}`,
            `cache read ${codexPlusUsageTokenNumber(detail.cached)}`,
            `uncached input ${codexPlusUsageTokenNumber(detail.uncached)}`,
            `model calls ${codexPlusUsageFormatNumber(detail.calls)}`,
            `latest call hit ${detail.latestPercent == null ? "--" : `${detail.latestPercent.toFixed(1)}%`}`,
          ].join("\n");
        },
        daily: (value) => `today ${value} tokens`,
        month: (value) => `month ${value} tokens`,
        total: (value) => `total ${value} tokens`,
        dailyTooltip: (daily) => {
          if (!daily?.available) return daily?.pending ? "Loading cumulative tokens…" : (daily?.message || "Codex++ usage statistics unavailable");
          return [
            `All-time total ${codexPlusUsageTokenNumber(daily.allTotal)} tokens`,
            `input ${codexPlusUsageTokenNumber(daily.allInput)} · output ${codexPlusUsageTokenNumber(daily.allOutput)}`,
            daily.allCachedKnown ? `cached input ${codexPlusUsageTokenNumber(daily.allCached)}` : "",
            daily.allCalls > 0 ? `requests ${codexPlusUsageFormatNumber(daily.allCalls)}${daily.allErrors > 0 ? ` (${codexPlusUsageFormatNumber(daily.allErrors)} failed)` : ""}` : "",
            `month ${codexPlusUsageTokenNumber(daily.monthTotal)} · today ${codexPlusUsageTokenNumber(daily.total)}`,
            "Click to switch: today → month → all-time",
          ].filter(Boolean).join("\n");
        },
        context: (value) => value,
        contextTooltip: (detail) => {
          if (!detail || !(detail.window > 0)) {
            return ["Context used --", "Used -- / -- tokens", "Remaining -- tokens"].join("\n");
          }
          return [
            `Context used ${detail.percent == null ? "--" : `${detail.percent.toFixed(1)}%`}`,
            `Used ${codexPlusUsageTokenNumber(detail.used)} / ${codexPlusUsageTokenNumber(detail.window)} tokens`,
            `Remaining ${detail.remaining == null ? "--" : codexPlusUsageTokenNumber(detail.remaining)} tokens`,
          ].join("\n");
        },
        turnUsage: (value) => `${value} tokens`,
        aria: "Usage status line",
        separator: ": ",
        comma: ", ",
        turnUsageTitle: (usage) => [
          `This message used ${codexPlusUsageTokenNumber(usage.total)} tokens`,
          `input ${codexPlusUsageTokenNumber(usage.input)}`,
          `cached input ${codexPlusUsageTokenNumber(usage.cached)}`,
          `output ${codexPlusUsageTokenNumber(usage.output)}`,
          usage.reasoning > 0 ? `reasoning ${codexPlusUsageTokenNumber(usage.reasoning)}` : "",
          usage.contextLimit > 0 ? `context ${codexPlusUsageTokenNumber(usage.total)} / ${codexPlusUsageTokenNumber(usage.contextLimit)}` : "",
        ].filter(Boolean).join(" · "),
      };
  }

  function codexPlusUsageFormatNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0
      ? Math.round(number).toLocaleString(document.documentElement?.lang || navigator.language || undefined)
      : "--";
  }

  function codexPlusUsageUsesChineseUnits() {
    return String(document.documentElement?.lang || navigator.language || "").toLowerCase().startsWith("zh");
  }

  function codexPlusUsageChineseTokenNumber(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) return "--";
    if (number < 10_000) return Math.round(number).toLocaleString(document.documentElement?.lang || navigator.language || undefined);
    const units = [[100_000_000, "亿"], [10_000_000, "千万"], [10_000, "万"]];
    for (const [divisor, suffix] of units) {
      const rounded = Math.round((number / divisor + Number.EPSILON) * 100) / 100;
      if (rounded < 1) continue;
      const text = rounded.toFixed(2).replace(/\.0+$|(\.\d*?)0+$/, "$1");
      return `${text}${suffix}`;
    }
    return Math.round(number).toLocaleString(document.documentElement?.lang || navigator.language || undefined);
  }

  function codexPlusUsageCompactNumber(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) return "--";
    if (codexPlusUsageUsesChineseUnits()) return codexPlusUsageChineseTokenNumber(number);
    if (number < 1000) return Math.round(number).toLocaleString(document.documentElement?.lang || navigator.language || undefined);
    const units = [[1_000_000_000, "B"], [1_000_000, "M"], [1_000, "K"]];
    const [divisor, suffix] = units.find(([unit]) => number >= unit);
    const scaled = number / divisor;
    const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
    return `${scaled.toFixed(digits).replace(/\.0+$|(\.\d*?)0+$/, "$1")}${suffix}`;
  }

  function codexPlusUsageTokenNumber(value) {
    return codexPlusUsageCompactNumber(value);
  }

  function codexPlusUsageLocalDateKey(timestamp = Date.now()) {
    const date = new Date(timestamp);
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  /**
   * 后台直接汇总 Codex++ 用量面板同源的 gateway-usage.json。
   * 总量为输入 + 输出；缓存输入与推理输出分别是二者的子集，不能重复相加。
   */
  function codexPlusUsageDailySnapshot(result, dayKey) {
    if (result?.status !== "ok" || result?.source !== "gateway-usage" || result?.day !== dayKey) {
      return {
        dayKey,
        available: false,
        pending: false,
        message: String(result?.message || "Codex++ 今日用量统计不可用").slice(0, 160),
      };
    }
    const totals = result.totals && typeof result.totals === "object" ? result.totals : {};
    const input = Math.max(0, Number(totals.inputTokens) || 0);
    const output = Math.max(0, Number(totals.outputTokens) || 0);
    const reportedTotal = Math.max(0, Number(totals.totalTokens) || 0);
    const monthTotals = result.monthTotals && typeof result.monthTotals === "object" ? result.monthTotals : {};
    const monthInput = Math.max(0, Number(monthTotals.inputTokens) || 0);
    const monthOutput = Math.max(0, Number(monthTotals.outputTokens) || 0);
    const reportedMonthTotal = Math.max(0, Number(monthTotals.totalTokens) || 0);
    const allTotals = result.allTotals && typeof result.allTotals === "object" ? result.allTotals : {};
    const allInput = Math.max(0, Number(allTotals.inputTokens) || 0);
    const allOutput = Math.max(0, Number(allTotals.outputTokens) || 0);
    const reportedAllTotal = Math.max(0, Number(allTotals.totalTokens) || 0);
    return {
      dayKey,
      monthKey: dayKey.slice(0, 7),
      available: true,
      pending: false,
      total: reportedTotal || input + output,
      input,
      output,
      cached: Math.max(0, Number(totals.cachedTokens) || 0),
      cachedKnown: totals.cachedKnown !== false,
      calls: Math.max(0, Number(totals.calls) || 0),
      errors: Math.max(0, Number(totals.errors) || 0),
      monthTotal: reportedMonthTotal || monthInput + monthOutput,
      monthInput,
      monthOutput,
      monthCached: Math.max(0, Number(monthTotals.cachedTokens) || 0),
      monthCachedKnown: monthTotals.cachedKnown !== false,
      monthCalls: Math.max(0, Number(monthTotals.calls) || 0),
      monthErrors: Math.max(0, Number(monthTotals.errors) || 0),
      allTotal: reportedAllTotal || allInput + allOutput,
      allInput,
      allOutput,
      allCached: Math.max(0, Number(allTotals.cachedTokens) || 0),
      allCachedKnown: allTotals.cachedKnown !== false,
      allCalls: Math.max(0, Number(allTotals.calls) || 0),
      allErrors: Math.max(0, Number(allTotals.errors) || 0),
      complete: true,
      message: "",
      updatedAt: Number(result.updatedAt) || 0,
    };
  }

  function codexPlusUsageInstallStyle() {
    if (document.getElementById(codexPlusUsageStyleId)) return;
    const style = document.createElement("style");
    style.id = codexPlusUsageStyleId;
    style.dataset.codexPlusExt = codexPlusUsageOwner;
    style.textContent = `
      /* 颜色只用一层透明度：主题的 --color-token-text-secondary 本身就是 65% 透明，
         再叠容器 opacity 会掉到 0.3 出头，实测在 #141414 上几乎看不清。
         这里以主文字色取 82%，既够亮又略低于输入框文字。 */
      /* 三项作为一组居中，和 DSH 那条一致；两端对齐会把「上下文占用」甩到最右边，
         和速度、缓存拉得太开，读起来是两段信息。 */
      #${codexPlusUsageStatusLineId}{display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:5px 18px;box-sizing:border-box;width:100%;margin:6px 0 0;padding:0 10px;font:inherit;font-size:12px;line-height:17px;color:var(--color-token-text-secondary,rgba(205,205,215,.95));color:color-mix(in srgb,var(--color-token-text-primary,#dfdfdf) 82%,transparent);user-select:none;cursor:default}
      /* 插槽已经提供上间距，迁入时不能再叠一份，否则输入框会向上跳 6px。 */
      [data-codex-plus-ui-slot="composer.below"] #${codexPlusUsageStatusLineId}{margin-top:0}
      #${codexPlusUsageStatusLineId}[data-hidden="true"]{display:none}
      #${codexPlusUsageStatusLineId} .codex-plus-usage-item{display:inline-flex;align-items:center;gap:5px;white-space:nowrap;font-variant-numeric:tabular-nums;transition:opacity .2s}
      #${codexPlusUsageStatusLineId} .codex-plus-usage-value{font-weight:500}
      #${codexPlusUsageStatusLineId} .codex-plus-usage-item svg{flex:0 0 auto;opacity:.8}
      #${codexPlusUsageStatusLineId} .codex-plus-usage-item[data-usage="daily"]{cursor:pointer}
      #${codexPlusUsageStatusLineId} .codex-plus-usage-item[data-tooltip="true"]{position:relative;border-radius:4px;outline:none}
      #${codexPlusUsageStatusLineId} .codex-plus-usage-item[data-tooltip="true"]:hover,
      #${codexPlusUsageStatusLineId} .codex-plus-usage-item[data-tooltip="true"]:focus-visible,
      #${codexPlusUsageStatusLineId} .codex-plus-usage-item[data-usage="daily"][aria-pressed="true"]{color:var(--color-token-text-primary,#f4f4f5)}
      #${codexPlusUsageStatusLineId} .codex-plus-usage-item[data-usage="context"][data-level="safe"]{color:#58c995}
      #${codexPlusUsageStatusLineId} .codex-plus-usage-item[data-usage="context"][data-level="warning"]{color:#e2ad45}
      #${codexPlusUsageStatusLineId} .codex-plus-usage-item[data-usage="context"][data-level="danger"]{color:#ed6b6b}
      #${codexPlusUsageStatusLineId} .codex-plus-usage-item[data-usage="context"][data-level="safe"] svg,
      #${codexPlusUsageStatusLineId} .codex-plus-usage-item[data-usage="context"][data-level="warning"] svg,
      #${codexPlusUsageStatusLineId} .codex-plus-usage-item[data-usage="context"][data-level="danger"] svg{opacity:1}
      #${codexPlusUsageStatusLineId} .codex-plus-usage-item[data-tooltip="true"]:focus-visible{box-shadow:0 0 0 2px color-mix(in srgb,currentColor 35%,transparent)}
      #${codexPlusUsageStatusLineId} .codex-plus-usage-tooltip{position:absolute;left:50%;bottom:calc(100% + 9px);z-index:2147483000;width:max-content;max-width:min(420px,calc(100vw - 32px));padding:8px 10px;border:1px solid rgba(255,255,255,.16);border-radius:8px;background:#202124;color:#f3f4f6;box-shadow:0 8px 24px rgba(0,0,0,.38);font-size:12px;font-weight:400;line-height:18px;white-space:pre-line;text-align:left;pointer-events:none;opacity:0;visibility:hidden;transform:translate(-50%,4px);transition:opacity .12s ease,transform .12s ease,visibility .12s}
      #${codexPlusUsageStatusLineId} .codex-plus-usage-item[data-tooltip="true"]:hover .codex-plus-usage-tooltip,
      #${codexPlusUsageStatusLineId} .codex-plus-usage-item[data-tooltip="true"]:focus-visible .codex-plus-usage-tooltip{opacity:1;visibility:visible;transform:translate(-50%,0)}
      .turn-action-controls>[data-codex-plus-turn-usage]{display:inline-flex;align-items:center;min-height:20px;margin-left:6px;color:var(--color-token-text-tertiary,rgba(180,180,190,.86));font-size:12px;line-height:17px;font-variant-numeric:tabular-nums;white-space:nowrap;user-select:none}
      /* 本轮结束超过阈值只淡化速度：缓存命中与上下文占用仍然是当前值，不该跟着变灰。 */
      #${codexPlusUsageStatusLineId}[data-stale="true"] .codex-plus-usage-item[data-usage="speed"]{opacity:.55}
    `;
    document.head?.appendChild(style);
  }

  /** 描边图标，尺寸与颜色都跟随文字，避免在浅色主题下露白。 */
  function codexPlusUsageIcon(shapes) {
    const svg = document.createElementNS(codexPlusUsageSvgNs, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("width", "13");
    svg.setAttribute("height", "13");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.4");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const created = shapes.map((shape) => {
      const node = document.createElementNS(codexPlusUsageSvgNs, shape.tag);
      Object.entries(shape.attrs).forEach(([key, value]) => node.setAttribute(key, value));
      svg.appendChild(node);
      return node;
    });
    return { svg, created };
  }

  /** 上下文用进度环，环长 2πr；r=6 时周长约 37.7。 */
  const codexPlusUsageRingCircumference = 37.7;

  function codexPlusUsageRingIcon() {
    const icon = codexPlusUsageIcon([
      { tag: "circle", attrs: { cx: "8", cy: "8", r: "6", "stroke-opacity": ".3" } },
      { tag: "circle", attrs: { cx: "8", cy: "8", r: "6", "stroke-dasharray": `0 ${codexPlusUsageRingCircumference}`, transform: "rotate(-90 8 8)" } },
    ]);
    return { svg: icon.svg, ring: icon.created[1] };
  }

  function codexPlusUsageItem(node, key, label, icon) {
    const item = document.createElement("span");
    item.className = "codex-plus-usage-item";
    item.dataset.usage = key;
    item.appendChild(icon);
    const value = document.createElement("span");
    value.className = "codex-plus-usage-value";
    value.textContent = "--";
    item.appendChild(value);
    node.appendChild(item);
    return { item, value, label };
  }

  function codexPlusUsageToggleDailyView() {
    if (!codexPlusUsageState.dailyUsage?.available) return;
    codexPlusUsageState.dailyView = codexPlusUsageState.dailyView === "today"
      ? "month"
      : codexPlusUsageState.dailyView === "month" ? "total" : "today";
    const current = codexPlusUsageSyncPlacement();
    const threadId = current?.threadId || codexPlusUsageState.threadId;
    codexPlusUsageRender(codexPlusUsageSnapshot(codexPlusUsageState.cache.get(threadId)));
  }

  /** DOM 只建一次；之后每轮只改文本与环长，避免每秒重建节点触发扫描。 */
  function codexPlusUsageBuild(node) {
    node.textContent = "";
    const ring = codexPlusUsageRingIcon();
    const parts = {
      speed: codexPlusUsageItem(node, "speed", "speed", codexPlusUsageIcon([
        { tag: "path", attrs: { d: "M2 12.5a6 6 0 0 1 12 0" } },
        { tag: "path", attrs: { d: "M8 12.5 10.8 8.6" } },
      ]).svg),
      ttft: codexPlusUsageItem(node, "ttft", "ttft", codexPlusUsageIcon([
        { tag: "circle", attrs: { cx: "8", cy: "8", r: "5.8" } },
        { tag: "path", attrs: { d: "M8 4.5V8l2.4 1.6" } },
      ]).svg),
      cache: codexPlusUsageItem(node, "cache", "cache", codexPlusUsageIcon([
        { tag: "path", attrs: { d: "M8 2.2c2.5 0 4.5.8 4.5 1.8S10.5 5.8 8 5.8 3.5 5 3.5 4 5.5 2.2 8 2.2Z" } },
        { tag: "path", attrs: { d: "M3.5 4v8c0 1 2 1.8 4.5 1.8s4.5-.8 4.5-1.8V4" } },
        { tag: "path", attrs: { d: "M3.5 8c0 1 2 1.8 4.5 1.8S12.5 9 12.5 8" } },
      ]).svg),
      daily: codexPlusUsageItem(node, "daily", "daily", codexPlusUsageIcon([
        { tag: "path", attrs: { d: "M3 13V9" } },
        { tag: "path", attrs: { d: "M8 13V4" } },
        { tag: "path", attrs: { d: "M13 13V7" } },
      ]).svg),
      context: codexPlusUsageItem(node, "context", "context", ring.svg),
      ring: ring.ring,
    };
    const tooltip = document.createElement("span");
    tooltip.className = "codex-plus-usage-tooltip";
    tooltip.id = `${codexPlusUsageStatusLineId}-daily-tooltip`;
    tooltip.setAttribute("role", "tooltip");
    parts.daily.item.tabIndex = 0;
    parts.daily.item.dataset.tooltip = "true";
    parts.daily.item.setAttribute("role", "button");
    parts.daily.item.setAttribute("aria-controls", tooltip.id);
    parts.daily.item.setAttribute("aria-describedby", tooltip.id);
    parts.daily.item.addEventListener("click", codexPlusUsageToggleDailyView);
    parts.daily.item.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      codexPlusUsageToggleDailyView();
    });
    parts.daily.item.appendChild(tooltip);
    parts.daily.tooltip = tooltip;
    const speedTooltip = document.createElement("span");
    speedTooltip.className = "codex-plus-usage-tooltip";
    speedTooltip.id = `${codexPlusUsageStatusLineId}-speed-tooltip`;
    speedTooltip.setAttribute("role", "tooltip");
    parts.speed.item.tabIndex = 0;
    parts.speed.item.dataset.tooltip = "true";
    parts.speed.item.setAttribute("aria-describedby", speedTooltip.id);
    parts.speed.item.appendChild(speedTooltip);
    parts.speed.tooltip = speedTooltip;
    const ttftTooltip = document.createElement("span");
    ttftTooltip.className = "codex-plus-usage-tooltip";
    ttftTooltip.id = `${codexPlusUsageStatusLineId}-ttft-tooltip`;
    ttftTooltip.setAttribute("role", "tooltip");
    parts.ttft.item.tabIndex = 0;
    parts.ttft.item.dataset.tooltip = "true";
    parts.ttft.item.setAttribute("aria-describedby", ttftTooltip.id);
    parts.ttft.item.appendChild(ttftTooltip);
    parts.ttft.tooltip = ttftTooltip;
    const cacheTooltip = document.createElement("span");
    cacheTooltip.className = "codex-plus-usage-tooltip";
    cacheTooltip.id = `${codexPlusUsageStatusLineId}-cache-tooltip`;
    cacheTooltip.setAttribute("role", "tooltip");
    parts.cache.item.tabIndex = 0;
    parts.cache.item.dataset.tooltip = "true";
    parts.cache.item.setAttribute("aria-describedby", cacheTooltip.id);
    parts.cache.item.appendChild(cacheTooltip);
    parts.cache.tooltip = cacheTooltip;
    const contextTooltip = document.createElement("span");
    contextTooltip.className = "codex-plus-usage-tooltip";
    contextTooltip.id = `${codexPlusUsageStatusLineId}-context-tooltip`;
    contextTooltip.setAttribute("role", "tooltip");
    parts.context.item.tabIndex = 0;
    parts.context.item.dataset.tooltip = "true";
    parts.context.item.setAttribute("aria-describedby", contextTooltip.id);
    parts.context.item.appendChild(contextTooltip);
    parts.context.tooltip = contextTooltip;
    codexPlusUsageState.parts = parts;
    return parts;
  }

  /** 当前版本 Codex（26.825 起）的输入卡片。 */
  const codexPlusUsageCardSelector = "[data-composer-surface-variant]";
  /**
   * 旧版 Codex 的输入卡片（issue #2753）：26.825 之前没有 data-composer-surface-variant，
   * 卡片是 `.composer-surface-chrome`，或带 CSS Modules 类名 `_ComposerLayoutRoot_` 的容器，
   * 和 Dream Skin 选择器契约里 composer-chrome 的几代写法一致。Intel Mac 拿不到新版
   * Codex（新版只发 arm64），只能停在旧版，所以这条兜底在 macOS 上最常用到。
   */
  const codexPlusUsageLegacyCardSelector = '.composer-surface-chrome, [class*="_ComposerLayoutRoot_"]';
  const codexPlusUsageEditorSelector = '.ProseMirror[contenteditable="true"], textarea:not(:disabled):not([readonly]), [role="textbox"][contenteditable="true"]';
  /** 同一页面生命周期内诊断事件的上限，避免 DOM 反复变化时刷屏。 */
  const codexPlusUsageDiagnosticLimit = 8;

  /**
   * 找输入卡片，返回 `{ card, source }`；source 记录走的是哪条路径，写进诊断日志。
   *
   * 旧版兜底只在页面从没出现过新版输入卡片标记时启用：新版 Codex 停在设置页等没有 composer 的
   * 页面时，不能把别处的 form 当成输入框。
   *
   * 「新版」只认 data-composer-surface-variant：部分旧版 Codex 已经有 data-codex-composer-root，
   * 却还没有新版卡片标记（#2753 的 Intel Mac 日志：composerRoot=1、surfaceVariant=0），
   * 把根标记也算作新版会让旧版永远走不到兜底。
   */
  function codexPlusUsageComposerCard() {
    let fallback = null;
    for (const card of document.querySelectorAll(codexPlusUsageCardSelector)) {
      if (!codexPlusUsageVisible(card) || card.closest('[data-codex-plus-ext]')) continue;
      fallback = card;
      // 首页可能同时挂着多个 composer 外壳；带真实输入框的那个才是当前会话。
      if (card.querySelector(codexPlusUsageEditorSelector)) return { card, source: "surface-variant" };
    }
    if (fallback) return { card: fallback, source: "surface-variant" };
    if (!codexPlusUsageState.modernDom && document.querySelector(codexPlusUsageCardSelector)) {
      codexPlusUsageState.modernDom = true;
    }
    if (codexPlusUsageState.modernDom) return null;
    for (const card of document.querySelectorAll(codexPlusUsageLegacyCardSelector)) {
      if (!codexPlusUsageVisible(card) || card.closest('[data-codex-plus-ext]')) continue;
      // 旧版类名也可能挂在装饰容器上，必须真的包着输入框才算。
      if (card.querySelector(codexPlusUsageEditorSelector)) return { card, source: "legacy-chrome" };
    }
    // 有 composer 根标记、没有旧类名的过渡版本：根节点包着输入框时就挂在根上。
    for (const card of document.querySelectorAll("[data-codex-composer-root]")) {
      if (!codexPlusUsageVisible(card) || card.closest('[data-codex-plus-ext]')) continue;
      if (card.querySelector(codexPlusUsageEditorSelector)) return { card, source: "composer-root" };
    }
    // 类名也对不上时按输入框本身找：取 ProseMirror 所在的 form。
    for (const editor of document.querySelectorAll('.ProseMirror[contenteditable="true"]')) {
      if (!codexPlusUsageVisible(editor) || editor.closest('[data-codex-plus-ext], [role="dialog"]')) continue;
      const form = editor.closest("form");
      if (form && codexPlusUsageVisible(form)) return { card: form, source: "editor-form" };
    }
    return null;
  }

  function codexPlusUsageValidThreadId(value) {
    const id = String(value || "").replace(/^local:/, "").trim();
    if (!id || id === "__proto__" || id === "prototype" || id === "constructor") return "";
    return /^[A-Za-z0-9_.-]{8,128}$/.test(id) ? id : "";
  }

  /**
   * 新版 Codex 的侧边栏当前行可能晚一拍更新，Codex++ 的当前会话也可能短暂保留旧值。
   * 可见 assistant 自己的 conversation id 是当前对话最直接的标识。
   */
  function codexPlusUsageVisibleConversationId() {
    const nodes = document.querySelectorAll?.("[data-response-annotation-conversation]") || [];
    // 只量从末尾到第一条有效消息之间的节点，长会话不必逐条读取布局。
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i];
      if (!codexPlusUsageVisible(node)) continue;
      const id = codexPlusUsageValidThreadId(node.getAttribute("data-response-annotation-conversation"));
      if (id) return id;
    }
    return "";
  }

  /**
   * 旧版 Codex 的当前会话：Codex++ 认的当前会话（侧边栏当前行 + 地址栏，删除 / 导出也靠它），
   * 由 main.js 经 codexPlus.currentSession() 提供。
   */
  function codexPlusUsageLegacyThreadId() {
    try {
      return String(codexPlusUsageHost.legacySessionId() || "");
    } catch (_) {
      return "";
    }
  }

  /**
   * 当前会话，返回 `{ id, source, reason, placement }`；拿不到 id 时 reason 说明原因。
   *
   * `[data-above-composer-conversation-id]` 是 Codex 自己挂在 composer 上的会话标识，
   * 比侧边栏选中行更贴近「这个输入框属于哪个会话」。侧边栏只作兜底，而且**只在
   * placement=thread 时用**：首页/新会话草稿的 composer 是 placement=home，此时侧边栏
   * 仍选中着上一个 thread，兜底会把上一个会话的读数挂到新会话上。
   * 新会话草稿的 id 形如 `local:client-new-thread:<uuid>`，还没有 rollout，直接当作无会话。
   *
   * 旧版 Codex 的 composer 上既没有 data-codex-composer-root / data-composer-placement，
   * 也没有会话标识（issue #2753），这时 placement 为空，退回侧边栏当前行 + 地址栏。
   */
  function codexPlusUsageResolveThread(card) {
    const none = (reason, placement = "") => ({ id: "", source: "", reason, placement });
    if (!card) return none("no-card");
    const composerRoot = card.closest?.("[data-codex-composer-root]") || null;
    const placement = String(composerRoot?.getAttribute("data-composer-placement") || "");
    const fromComposer = composerRoot
      ?.querySelector("[data-above-composer-conversation-id]")
      ?.getAttribute("data-above-composer-conversation-id");
    if (fromComposer) {
      const id = codexPlusUsageValidThreadId(fromComposer);
      if (id) return { id, source: "composer", reason: "", placement };
      return none(/client-new-thread:/i.test(fromComposer) ? "draft" : "invalid-id", placement);
    }
    if (!placement || placement === "thread") {
      const fromVisibleAssistant = codexPlusUsageVisibleConversationId();
      if (fromVisibleAssistant) {
        return { id: fromVisibleAssistant, source: "visible-assistant", reason: "", placement };
      }
    }
    if (placement === "home") return none("home", placement);
    if (placement === "thread") {
      const fromSidebar = codexPlusUsageValidThreadId(document
        .querySelector('[data-app-action-sidebar-thread-selected="true"][data-app-action-sidebar-thread-id]')
        ?.getAttribute("data-app-action-sidebar-thread-id"));
      if (fromSidebar) return { id: fromSidebar, source: "sidebar", reason: "", placement };
    } else if (placement) {
      // 其它显式 placement（侧边对话等）不认侧边栏，和原来的行为一致。
      return none("other-placement", placement.slice(0, 32));
    }
    const legacy = codexPlusUsageValidThreadId(codexPlusUsageLegacyThreadId());
    if (legacy) return { id: legacy, source: "legacy", reason: "", placement };
    return none("no-thread-id", placement);
  }

  function codexPlusUsageThreadId(card) {
    return codexPlusUsageResolveThread(card).id;
  }

  /** 同一原因每个页面生命周期只记一次。 */
  function codexPlusUsageDiagnoseOnce(event, key, detail) {
    const seen = codexPlusUsageState.diagnosed;
    const fullKey = `${event}:${key}`;
    if (seen.has(fullKey) || seen.size >= codexPlusUsageDiagnosticLimit) return;
    seen.add(fullKey);
    try {
      Promise.resolve(codexPlusUsageHost.diagnose(event, detail)).catch(() => {});
    } catch (_) {
      // 诊断失败不能影响状态栏本身。
    }
  }

  /** 挂载失败时的 DOM 快照：只记数量和布尔值，不记会话 id 与内容。 */
  function codexPlusUsageDomProbe() {
    const count = (selector) => {
      try {
        return document.querySelectorAll(selector).length;
      } catch (_) {
        return -1;
      }
    };
    return {
      surfaceVariant: count(codexPlusUsageCardSelector),
      composerRoot: count("[data-codex-composer-root]"),
      conversationMarker: count("[data-above-composer-conversation-id]"),
      legacyChrome: count(".composer-surface-chrome"),
      layoutRoot: count('[class*="_ComposerLayoutRoot_"]'),
      editors: count('.ProseMirror[contenteditable="true"]'),
      sidebarRows: count("[data-app-action-sidebar-thread-id]"),
      sidebarSelected: count('[data-app-action-sidebar-thread-selected="true"]'),
      currentSessionKnown: !!codexPlusUsageLegacyThreadId(),
    };
  }

  function codexPlusUsageVisibleEditor() {
    return [...document.querySelectorAll('.ProseMirror[contenteditable="true"]')]
      .some((editor) => codexPlusUsageVisible(editor) && !editor.closest("[data-codex-plus-ext]"));
  }

  /**
   * 把挂载结果写进诊断日志（issue #2753：同样设置 Windows 有、Mac 没有，用户侧无从排查）。
   *   - 页面上有输入框却找不到卡片、或找到卡片却认不出会话 → usage_statusline_mount_missing；
   *   - 走了旧版兜底才挂上 → usage_statusline_fallback_mount，方便确认用户是旧版 Codex。
   * 首页、新会话草稿、没有输入框的页面本来就不显示，不记。
   */
  function codexPlusUsageReportPlacement(found, thread) {
    let event = "";
    let detail = null;
    if (!found) {
      if (!codexPlusUsageVisibleEditor()) return;
      event = "usage_statusline_mount_missing";
      detail = { reason: "no-composer-card" };
    } else if (!thread?.id) {
      const reason = thread?.reason || "no-thread-id";
      if (reason === "home" || reason === "draft") return;
      event = "usage_statusline_mount_missing";
      detail = { reason, card: found.source, placement: thread?.placement || "" };
    } else if (found.source !== "surface-variant" || thread.source === "legacy") {
      event = "usage_statusline_fallback_mount";
      detail = { card: found.source, thread: thread.source };
    } else {
      return;
    }
    codexPlusUsageDiagnoseOnce(event, Object.values(detail).join("|"), { ...detail, dom: codexPlusUsageDomProbe() });
  }

  /** 旧版 Codex 的 rollout 可能缺窗口或轮 id：照样显示（对应项为 --），只记一次缺了什么。 */
  function codexPlusUsageNoteDataGaps(events) {
    if (!Array.isArray(events) || !events.length) return;
    const latest = events[events.length - 1] || {};
    const missing = [];
    if (!(Number(latest.context_window) > 0)) missing.push("context_window");
    if (!events.some((item) => typeof item?.turn_id === "string" && item.turn_id)) missing.push("turn_id");
    if (!events.some((item) => Number.isFinite(Date.parse(item?.t)))) missing.push("t");
    if (!missing.length) return;
    codexPlusUsageDiagnoseOnce("usage_statusline_data_partial", missing.join(","), { missing, events: events.length });
  }

  /**
   * 状态栏放在哪：main.js 经公开的 composer.below 插槽登记了容器时放进卡片所在输入框的那个容器，
   * 插槽尚未挂载时也留在其父层，避免临时撑高原生输入卡片、触发消息区重新测量。
   */
  function codexPlusUsageSlotHost(card) {
    const root = card?.closest?.("[data-codex-composer-root]");
    if (!root) return null;
    for (const container of codexPlusUsageState.slotHosts || []) {
      if (container.isConnected && root.contains(container)) return container;
    }
    return root;
  }

  function codexPlusUsageNodePlaced(node, card) {
    if (!node?.isConnected) return false;
    const host = codexPlusUsageSlotHost(card);
    return host ? node.parentElement === host : node.previousElementSibling === card;
  }

  function codexPlusUsageEnsureNode(card) {
    const host = card?.parentElement;
    if (!host) return null;
    let node = codexPlusUsageState.node;
    if (codexPlusUsageNodePlaced(node, card)) return node;
    if (!node) {
      node = document.createElement("div");
      node.id = codexPlusUsageStatusLineId;
      node.setAttribute("data-codex-plus-ext", codexPlusUsageOwner);
      node.setAttribute("role", "status");
      codexPlusUsageState.node = node;
    }
    const slotHost = codexPlusUsageSlotHost(card);
    if (slotHost) slotHost.appendChild(node);
    else card.insertAdjacentElement("afterend", node);
    return node;
  }

  function codexPlusUsageHide() {
    const node = codexPlusUsageState.node;
    if (node) {
      // 只切属性、不摘节点：新会话在第一条 token 事件写出前会反复走空数据路径，
      // 每秒增删一次节点既浪费又会让 Codex 的 MutationObserver 空转。
      node.dataset.hidden = "true";
    }
    codexPlusUsageState.lastFingerprint = "";
  }

  function codexPlusUsageShow(node) {
    if (node.dataset.hidden !== "true") return;
    node.dataset.hidden = "false";
    codexPlusUsageState.lastFingerprint = "";
  }

  function codexPlusUsagePercent(numerator, denominator) {
    if (!(denominator > 0) || !(numerator >= 0)) return null;
    return Math.min(100, Math.max(0, (numerator / denominator) * 100));
  }

  function codexPlusUsageContextLevel(percent) {
    if (!Number.isFinite(Number(percent)) || percent == null) return "unknown";
    if (Number(percent) >= codexPlusUsageContextDangerPercent) return "danger";
    if (Number(percent) >= codexPlusUsageContextWarningPercent) return "warning";
    return "safe";
  }

  function codexPlusUsageTimingSampleIsPlausible(outputTokens, elapsedMs) {
    if (!(outputTokens > 0) || !Number.isFinite(elapsedMs)
      || elapsedMs < codexPlusUsageMinTimingWindowMs) return false;
    return outputTokens / (elapsedMs / 1000) <= codexPlusUsageMaxPlausibleTps;
  }

  /**
   * 只取真实 turn_id 对应的最近一轮。total_token_usage 是会话累计，不会在换轮时
   * 清零；旧记录或尾部截断缺少轮边界时只用最后一次调用，避免把前几轮混进来。
   */
  function codexPlusUsageLatestTurn(events) {
    if (!Array.isArray(events) || !events.length) return [];
    let start = events.length - 1;
    const turnId = events[start].turn_id;
    if (typeof turnId === "string" && turnId) {
      while (start > 0 && events[start - 1].turn_id === turnId) start -= 1;
    }
    return events.slice(start);
  }

  /**
   * 解码速度明细：请求日志里 `duration_ms - first_token_ms` 是首 token 后的生成时间。
   * 对最近最多 10 次成功请求做 token 加权，同时保留最近一次和单次速度范围。
   */
  function codexPlusUsageDecodeRateDetail(requests, threadId) {
    if (!Array.isArray(requests)) return { averageTps: null, samples: 0, minTps: null, maxTps: null, latestTps: null };
    let tokens = 0;
    let seconds = 0;
    let samples = 0;
    let minTps = null;
    let maxTps = null;
    let latestTps = null;
    for (const request of requests) {
      if (samples >= codexPlusUsageDecodeSampleLimit) break;
      const requestThreadId = String(request?.threadId || "");
      if (threadId && requestThreadId !== threadId) continue;
      if (request?.success !== true) continue;
      const outputTokens = Number(request?.usage?.outputTokens) || 0;
      const durationMs = Number(request?.durationMs) || 0;
      const firstTokenMs = request?.firstTokenMs == null
        ? Number.NaN
        : Number(request.firstTokenMs);
      const decodeWindowMs = durationMs - firstTokenMs;
      if (!Number.isFinite(firstTokenMs) || firstTokenMs < 0
        || !codexPlusUsageTimingSampleIsPlausible(outputTokens, decodeWindowMs)) continue;
      const sampleTps = outputTokens / (decodeWindowMs / 1000);
      tokens += outputTokens;
      seconds += decodeWindowMs / 1000;
      samples += 1;
      minTps = minTps == null ? sampleTps : Math.min(minTps, sampleTps);
      maxTps = maxTps == null ? sampleTps : Math.max(maxTps, sampleTps);
      if (latestTps == null) latestTps = sampleTps;
    }
    return {
      averageTps: seconds > 0 ? tokens / seconds : null,
      samples,
      minTps,
      maxTps,
      latestTps,
    };
  }

  function codexPlusUsageDecodeRate(requests, threadId) {
    return codexPlusUsageDecodeRateDetail(requests, threadId).averageTps;
  }

  /**
   * 模型调用吞吐（call_tps）：输出 token 除以完整请求耗时，包含首 token 等待，
   * 不包含工具执行。与 decode_tps 分开聚合，不能拿解码速度冒充接口调用速度。
   */
  function codexPlusUsageCallRate(requests, threadId) {
    if (!Array.isArray(requests)) return null;
    let tokens = 0;
    let seconds = 0;
    let samples = 0;
    for (const request of requests) {
      if (samples >= codexPlusUsageDecodeSampleLimit) break;
      const requestThreadId = String(request?.threadId || "");
      if (threadId && requestThreadId !== threadId) continue;
      if (request?.success !== true) continue;
      const outputTokens = Number(request?.usage?.outputTokens) || 0;
      const durationMs = Number(request?.durationMs) || 0;
      if (!codexPlusUsageTimingSampleIsPlausible(outputTokens, durationMs)) continue;
      tokens += outputTokens;
      seconds += durationMs / 1000;
      samples += 1;
    }
    return seconds > 0 ? tokens / seconds : null;
  }

  /**
   * 首响应延迟明细：与解码速度共用最近 10 次成功请求，按输出 Token 加权。
   * 同时保留最小值、最大值与最近一次请求的总耗时拆分，供悬停说明使用。
   */
  function codexPlusUsageFirstTokenDetail(requests, threadId) {
    if (!Array.isArray(requests)) return { averageMs: null, samples: 0, minMs: null, maxMs: null, latest: null };
    let weightedMs = 0;
    let tokens = 0;
    let samples = 0;
    let minMs = null;
    let maxMs = null;
    let latest = null;
    for (const request of requests) {
      if (samples >= codexPlusUsageFirstTokenSampleLimit) break;
      const requestThreadId = String(request?.threadId || "");
      if (threadId && requestThreadId !== threadId) continue;
      if (request?.success !== true) continue;
      const outputTokens = Number(request?.usage?.outputTokens) || 0;
      const firstTokenMs = request?.firstTokenMs == null
        ? Number.NaN
        : Number(request.firstTokenMs);
      if (outputTokens <= 0 || !Number.isFinite(firstTokenMs) || firstTokenMs < 0) continue;
      weightedMs += firstTokenMs * outputTokens;
      tokens += outputTokens;
      samples += 1;
      minMs = minMs == null ? firstTokenMs : Math.min(minMs, firstTokenMs);
      maxMs = maxMs == null ? firstTokenMs : Math.max(maxMs, firstTokenMs);
      if (!latest) {
        const totalMs = Number(request?.durationMs);
        latest = {
          firstTokenMs,
          totalMs: Number.isFinite(totalMs) && totalMs >= 0 ? totalMs : null,
          generationMs: Number.isFinite(totalMs) && totalMs >= firstTokenMs ? totalMs - firstTokenMs : null,
          outputTokens,
        };
      }
    }
    return {
      averageMs: tokens > 0 ? weightedMs / tokens : null,
      samples,
      minMs,
      maxMs,
      latest,
    };
  }

  function codexPlusUsageFirstTokenMs(requests, threadId) {
    return codexPlusUsageFirstTokenDetail(requests, threadId).averageMs;
  }

  /** 同一轮取最新的观测值，时间相同或都缺失时，优先保留尾读结果。 */
  function codexPlusUsagePutTurnUsage(byTurn, turnId, value) {
    const previous = byTurn.get(turnId);
    const before = Number.isFinite(previous?.observedAt) ? previous.observedAt : -Infinity;
    const after = Number.isFinite(value.observedAt) ? value.observedAt : -Infinity;
    if (before > after || (before === after && previous?.live && !value.live)) return false;
    byTurn.set(turnId, value);
    return true;
  }

  /**
   * `/thread-usage-history` 会保留同一轮里的每次模型调用。消息角标只使用该 turn 的
   * 最后一条 usage，不能把工具步骤累加成整轮总量。turn_id 缺失的旧记录直接忽略。
   */
  function codexPlusUsageFinalTurnUsage(history, current) {
    const result = new Map(current);
    if (!Array.isArray(history)) return result;
    history.forEach((entry) => {
      const turnId = String(entry?.turn_id || "").trim();
      if (!turnId) return;
      const usage = codexPlusUsageMessageUsage(entry?.usage);
      if (!usage || usage.total <= 0) return;
      const observedAt = Date.parse(entry?.observed_at);
      codexPlusUsagePutTurnUsage(result, turnId, { usage, observedAt });
    });
    return result;
  }

  /** 从既有的轻量尾部事件提取每轮最后一次模型调用，供新消息角标增量更新。 */
  function codexPlusUsageLiveTurnUsage(events) {
    const result = new Map();
    if (!Array.isArray(events)) return result;
    events.forEach((event) => {
      const turnId = String(event?.turn_id || "").trim();
      if (!turnId) return;
      const usage = codexPlusUsageMessageUsage({
        inputTokens: event?.input_tokens,
        cachedTokens: event?.cached_input_tokens,
        outputTokens: event?.output_tokens,
        reasoningTokens: event?.reasoning_output_tokens,
        totalTokens: event?.total_tokens,
        contextLimit: event?.context_window,
      });
      if (!usage || usage.total <= 0) return;
      codexPlusUsagePutTurnUsage(result, turnId, { usage, observedAt: Date.parse(event?.t), live: true });
    });
    return result;
  }

  function codexPlusUsageMessageUsage(value) {
    if (!value || typeof value !== "object") return null;
    const input = Math.max(0, Number(value.inputTokens) || 0);
    const cached = Math.max(0, Number(value.cachedTokens) || 0);
    const output = Math.max(0, Number(value.outputTokens) || 0);
    const reasoning = Math.max(0, Number(value.reasoningTokens) || 0);
    const reportedTotal = Math.max(0, Number(value.totalTokens) || 0);
    const total = reportedTotal || input + cached + output;
    if (total <= 0 && input <= 0 && cached <= 0 && output <= 0) return null;
    return {
      total,
      input,
      cached,
      output,
      reasoning,
      contextLimit: Math.max(0, Number(value.contextLimit) || 0),
    };
  }

  /** 同一轮的多次模型调用按输入 token 加权，并保留弹框需要的 Token 明细。 */
  function codexPlusUsageTurnCacheDetail(events) {
    const segment = codexPlusUsageLatestTurn(events);
    let input = 0;
    let cached = 0;
    let calls = 0;
    let latestInput = 0;
    let latestCached = 0;
    let latestKnown = false;
    let incomplete = false;
    for (const event of segment) {
      const currentInput = Number(event.input_tokens) || 0;
      if (currentInput > 0) {
        input += currentInput;
        calls += 1;
        latestInput = currentInput;
        const rawCached = event.cached_input_tokens;
        const currentCached = rawCached == null ? Number.NaN : Number(rawCached);
        latestKnown = Number.isFinite(currentCached) && currentCached >= 0;
        if (latestKnown) {
          const normalizedCached = Math.max(0, Math.min(currentCached, currentInput));
          cached += normalizedCached;
          latestCached = normalizedCached;
        } else {
          incomplete = true;
          latestCached = 0;
        }
      }
    }
    return {
      percent: input > 0 && !incomplete ? codexPlusUsagePercent(cached, input) : null,
      input,
      cached,
      uncached: Math.max(0, input - cached),
      calls,
      incomplete,
      latestPercent: latestInput > 0 && latestKnown ? codexPlusUsagePercent(latestCached, latestInput) : null,
      latestInput,
      latestCached,
    };
  }

  function codexPlusUsageTurnCache(events) {
    return codexPlusUsageTurnCacheDetail(events).percent;
  }

  /** 单个区间超过这个时长就当作长停顿（等审批、挂起、断线重连），不计入吞吐。 */
  const codexPlusUsageMaxIntervalSeconds = 120;

  /**
   * 输出吞吐（token/s），issue #2636。
   *
   * Codex 只在每次模型调用结束时写一条 token_count，拿不到首个 token 的时间，事件
   * 间隔里同时包含首 token 等待、解码和工具执行，所以这里只能给「吞吐」，不能叫
   * 生成速度 / 解码速度，界面上也按这个口径命名。
   *
   * 口径：本轮各区间的输出 token 求和 ÷ 对应时长求和。不能对各区间速率等权平均：
   * 工具步骤输出少、耗时长，最终回答输出多、耗时短，等权平均会让几十 token 的工具
   * 步骤和上千 token 的回答同样有分量（issue 的算例：10.46 / 14.11 / 109.83 等权得
   * 44.8，按总量是 1781 / 54.293 ≈ 32.8）。
   *
   * 不合格的区间整段剔除（分子分母一起剔）：累计输出没增长（重复记录 / 非单调）、
   * 间隔过短（同一批写入）、间隔过长（中间停了很久）。没有合格区间时返回 null，
   * 界面显示 `--`。turn_output_tokens 是历史字段名，实际为会话累计输出，需用真实
   * 轮 id 切段。
   */
  function codexPlusUsageRate(events) {
    const segment = codexPlusUsageLatestTurn(events);
    let tokens = 0;
    let seconds = 0;
    for (let index = 1; index < segment.length; index += 1) {
      const previous = segment[index - 1];
      const current = segment[index];
      const previousOutput = Number(previous.turn_output_tokens) || 0;
      const currentOutput = Number(current.turn_output_tokens) || 0;
      if (currentOutput <= previousOutput) continue;
      const startedAt = Date.parse(previous.t);
      const endedAt = Date.parse(current.t);
      const interval = (endedAt - startedAt) / 1000;
      if (!(interval >= 0.5) || interval > codexPlusUsageMaxIntervalSeconds) continue;
      tokens += currentOutput - previousOutput;
      seconds += interval;
    }
    return seconds > 0 ? tokens / seconds : null;
  }

  /**
   * 生成中的实时粗估：Codex++ 对进行中的请求按已接收流式字符数 ÷ 4 估算输出 Token。
   * 用「估算 Token ÷ 首 Token 后的已用时间」得到本请求的平均生成速度，约 1.2 秒刷新。
   * 它不是供应商精确 usage，只用于当前回复生成期间的即时反馈；请求完成后立即切回真实统计。
   */
  function codexPlusUsageLiveSpeed(requests, threadId, now = Date.now()) {
    if (!Array.isArray(requests)) return null;
    const candidates = requests
      .filter((request) => request?.phase === "generating"
        && (!threadId || String(request?.threadId || "") === threadId))
      .map((request) => ({
        request,
        startedAtMs: Number(request?.startedAtMs),
        firstTokenMs: Number(request?.firstTokenMs),
        estimatedOutputTokens: Number(request?.estimatedOutputTokens),
      }))
      .filter((item) => Number.isFinite(item.startedAtMs)
        && Number.isFinite(item.firstTokenMs) && item.firstTokenMs >= 0
        && Number.isFinite(item.estimatedOutputTokens) && item.estimatedOutputTokens > 0)
      .sort((left, right) => right.startedAtMs - left.startedAtMs);
    for (const item of candidates) {
      const decodeElapsedMs = now - item.startedAtMs - item.firstTokenMs;
      if (!(decodeElapsedMs >= 250)) continue;
      const rate = item.estimatedOutputTokens / (decodeElapsedMs / 1000);
      if (!Number.isFinite(rate) || rate > codexPlusUsageMaxPlausibleTps) continue;
      return {
        value: rate,
        estimatedOutputTokens: item.estimatedOutputTokens,
        decodeElapsedMs,
        startedAtMs: item.startedAtMs,
        firstTokenMs: item.firstTokenMs,
      };
    }
    return null;
  }

  /** 当前会话最新一条进行中请求；用于首响应弹框区分“仍在等待”和“已经收到首段”。 */
  function codexPlusUsageActiveRequest(requests, threadId, now = Date.now()) {
    if (!Array.isArray(requests)) return null;
    const active = requests
      .filter((request) => (!threadId || String(request?.threadId || "") === threadId)
        && Number.isFinite(Number(request?.startedAtMs)))
      .sort((left, right) => Number(right.startedAtMs) - Number(left.startedAtMs))[0];
    if (!active) return null;
    const startedAtMs = Number(active.startedAtMs);
    const firstToken = active.firstTokenMs == null ? Number.NaN : Number(active.firstTokenMs);
    return {
      phase: String(active.phase || ""),
      startedAtMs,
      elapsedMs: Math.max(0, now - startedAtMs),
      firstTokenMs: Number.isFinite(firstToken) && firstToken >= 0 ? firstToken : null,
    };
  }

  function codexPlusUsageSnapshot(source) {
    const bundle = Array.isArray(source) ? { events: source } : source && typeof source === "object" ? source : {};
    const events = Array.isArray(bundle.events) ? bundle.events : [];
    const threadId = String(bundle.threadId || events.at(-1)?.thread_id || "");
    const live = codexPlusUsageLiveSpeed(bundle.liveRequests, threadId);
    const decodeDetail = codexPlusUsageDecodeRateDetail(bundle.requests, threadId);
    const decodeSpeed = decodeDetail.averageTps;
    const firstTokenDetail = codexPlusUsageFirstTokenDetail(bundle.requests, threadId);
    const firstTokenMs = firstTokenDetail.averageMs;
    const callTps = codexPlusUsageCallRate(bundle.requests, threadId);
    const activeRequest = codexPlusUsageActiveRequest(bundle.liveRequests, threadId);
    if (!events.length && !live && decodeSpeed == null && !activeRequest) return null;
    const latest = events.at(-1) || {};
    const observedAt = Date.parse(latest.t);
    const outputThroughput = codexPlusUsageRate(events);
    const cacheDetail = codexPlusUsageTurnCacheDetail(events);
    const contextWindow = Math.max(0, Number(latest.context_window) || 0);
    const contextUsed = Math.max(0, Number(latest.total_tokens) || 0);
    const contextDetail = {
      percent: codexPlusUsagePercent(contextUsed, contextWindow),
      used: contextUsed,
      window: contextWindow,
      remaining: contextWindow > 0 ? Math.max(0, contextWindow - contextUsed) : null,
    };
    return {
      liveSpeed: live?.value ?? null,
      liveSpeedDetail: live,
      speed: outputThroughput,
      decodeSpeed,
      decodeDetail,
      firstTokenMs,
      firstTokenDetail,
      activeRequest,
      callTps,
      outputThroughput,
      cache: cacheDetail.percent,
      cacheDetail,
      context: contextDetail.percent,
      contextDetail,
      stale: Number.isFinite(observedAt) ? Date.now() - observedAt > codexPlusUsageStaleMs : false,
      modelContextWindow: contextWindow,
    };
  }

  /**
   * 主速度位：当前请求正在生成时优先显示实时粗估；空闲时用最近完成请求的真实
   * decode_tps；没有本地请求日志样本时退回 rollout 推算的整轮近似吞吐。
   * `source` 决定悬停文案和是否显示约等号，三种口径不能混用标签。
   */
  function codexPlusUsageSpeedDisplay(snapshot) {
    const usable = (value) => value !== null && value !== undefined && Number.isFinite(Number(value));
    const round = (value) => String(Math.max(0, Math.round(Number(value))));
    if (usable(snapshot?.liveSpeed)) return { value: round(snapshot.liveSpeed), source: "live" };
    if (usable(snapshot?.decodeSpeed)) return { value: round(snapshot.decodeSpeed), source: "decode" };
    if (usable(snapshot?.outputThroughput)) return { value: round(snapshot.outputThroughput), source: "throughput" };
    return { value: "--", source: "none" };
  }

  /** `snapshot` 为 null 时渲染占位符：会话已确定但还没有第一条 token 事件。 */
  function codexPlusUsageRender(snapshot) {
    const node = codexPlusUsageState.node;
    if (!node?.isConnected) return;
    const parts = codexPlusUsageState.parts || codexPlusUsageBuild(node);
    const text = codexPlusUsageText();
    const speedDisplay = codexPlusUsageSpeedDisplay(snapshot);
    const speed = speedDisplay.value;
    const speedApproximate = speedDisplay.source === "live" || speedDisplay.source === "throughput";
    const speedText = speedApproximate ? `≈ ${speed} tok/s` : text.speed(speed);
    const speedTooltip = text.speedTooltip({
      source: speedDisplay.source,
      value: speed,
      live: snapshot?.liveSpeedDetail || null,
      decode: snapshot?.decodeDetail || null,
    });
    const speedFingerprint = [
      speedDisplay.source,
      speed,
      snapshot?.liveSpeedDetail?.estimatedOutputTokens,
      snapshot?.liveSpeedDetail?.decodeElapsedMs,
      snapshot?.decodeDetail?.averageTps,
      snapshot?.decodeDetail?.latestTps,
      snapshot?.decodeDetail?.minTps,
      snapshot?.decodeDetail?.maxTps,
      snapshot?.decodeDetail?.samples,
    ].join(":");
    const firstToken = snapshot?.firstTokenMs == null
      ? "--"
      : `${(Math.max(0, snapshot.firstTokenMs) / 1000).toFixed(1)}s`;
    const firstTokenDetail = snapshot?.firstTokenDetail || null;
    const activeRequest = snapshot?.activeRequest || null;
    const firstTokenTooltip = text.ttftTooltip(firstTokenDetail, activeRequest);
    const firstTokenFingerprint = [
      firstTokenDetail?.averageMs,
      firstTokenDetail?.samples,
      firstTokenDetail?.minMs,
      firstTokenDetail?.maxMs,
      firstTokenDetail?.latest?.firstTokenMs,
      firstTokenDetail?.latest?.totalMs,
      firstTokenDetail?.latest?.generationMs,
      activeRequest?.phase,
      activeRequest?.elapsedMs,
      activeRequest?.firstTokenMs,
    ].join(":");
    const cache = snapshot?.cache == null ? "--" : `${snapshot.cache.toFixed(1)}%`;
    const cacheDetail = snapshot?.cacheDetail || null;
    const cacheTooltip = text.cacheTooltip(cacheDetail);
    const cacheFingerprint = cacheDetail
      ? [cacheDetail.percent, cacheDetail.input, cacheDetail.cached, cacheDetail.uncached, cacheDetail.calls, cacheDetail.latestPercent, cacheDetail.latestInput, cacheDetail.latestCached].join(":")
      : "none";
    const todayKey = codexPlusUsageLocalDateKey();
    const daily = codexPlusUsageState.dailyUsage?.dayKey === todayKey ? codexPlusUsageState.dailyUsage : null;
    const dailyMode = ["today", "month", "total"].includes(codexPlusUsageState.dailyView)
      ? codexPlusUsageState.dailyView
      : "today";
    const dailyCount = dailyMode === "total"
      ? daily?.allTotal
      : dailyMode === "month" ? daily?.monthTotal : daily?.total;
    const dailyValue = daily?.available
      ? codexPlusUsageCompactNumber(dailyCount)
      : daily?.pending ? "…" : "--";
    const dailyText = dailyMode === "total"
      ? text.total(dailyValue)
      : dailyMode === "month" ? text.month(dailyValue) : text.daily(dailyValue);
    const dailyTooltip = text.dailyTooltip(daily);
    const dailyFingerprint = daily
      ? [daily.dayKey, daily.available, daily.pending, daily.total, daily.input, daily.output, daily.cached, daily.cachedKnown, daily.calls, daily.errors, daily.monthTotal, daily.monthInput, daily.monthOutput, daily.monthCached, daily.monthCachedKnown, daily.monthCalls, daily.monthErrors, daily.allTotal, daily.allInput, daily.allOutput, daily.allCached, daily.allCachedKnown, daily.allCalls, daily.allErrors, daily.complete, daily.message].join(":")
      : "none";
    const context = snapshot?.context == null ? "--" : `${Math.round(snapshot.context)}%`;
    const contextDetail = snapshot?.contextDetail || null;
    const contextTooltip = text.contextTooltip(contextDetail);
    const contextLevel = codexPlusUsageContextLevel(contextDetail?.percent);
    const contextFingerprint = contextDetail
      ? [contextDetail.percent, contextDetail.used, contextDetail.window, contextDetail.remaining].join(":")
      : "none";
    const stale = snapshot?.stale === true;
    const contextWindow = contextDetail?.window || 0;
    // 指纹一样就不写 DOM：每秒一次无意义赋值会让 Codex 的 MutationObserver 空转。
    const fingerprint = [speedFingerprint, firstToken, firstTokenFingerprint, cache, cacheFingerprint, dailyMode, dailyFingerprint, context, contextFingerprint, stale, contextWindow].join("|");
    if (fingerprint === codexPlusUsageState.lastFingerprint) return;
    codexPlusUsageState.lastFingerprint = fingerprint;

    parts.speed.value.textContent = speedText;
    parts.speed.tooltip.textContent = speedTooltip;
    parts.speed.item.setAttribute("aria-label", `${speedText}。${speedTooltip.replace(/\n/g, "，")}`);
    parts.ttft.value.textContent = text.ttft(firstToken);
    parts.ttft.tooltip.textContent = firstTokenTooltip;
    parts.ttft.item.setAttribute("aria-label", `${text.ttft(firstToken)}。${firstTokenTooltip.replace(/\n/g, "，")}`);
    parts.cache.value.textContent = text.cache(cache);
    parts.cache.tooltip.textContent = cacheTooltip;
    parts.cache.item.setAttribute("aria-label", `${text.cache(cache)}。${cacheTooltip.replace(/\n/g, "，")}`);
    parts.daily.value.textContent = dailyText;
    parts.daily.item.dataset.state = daily?.available ? "ready" : daily?.pending ? "pending" : "unavailable";
    parts.daily.item.dataset.mode = dailyMode;
    parts.daily.item.setAttribute("aria-pressed", String(dailyMode !== "today"));
    parts.daily.item.setAttribute("aria-label", `${dailyText}。${dailyTooltip.replace(/\n/g, "，")}`);
    parts.daily.tooltip.textContent = dailyTooltip;
    parts.context.value.textContent = text.context(context);
    parts.context.tooltip.textContent = contextTooltip;
    parts.context.item.dataset.level = contextLevel;
    const contextState = contextLevel === "danger" ? "接近上限，" : contextLevel === "warning" ? "偏高，" : contextLevel === "safe" ? "正常，" : "";
    parts.context.item.setAttribute("aria-label", `${contextState}${context}。${contextTooltip.replace(/\n/g, "，")}`);
    if (parts.ring) {
      const filled = snapshot?.context == null ? 0 : (snapshot.context / 100) * codexPlusUsageRingCircumference;
      parts.ring.setAttribute("stroke-dasharray", `${filled.toFixed(2)} ${codexPlusUsageRingCircumference}`);
    }
    node.dataset.stale = String(stale && speedDisplay.source !== "live");
    node.removeAttribute("title");
    node.setAttribute("aria-label", `${text.aria}${text.separator}${[
      speedText,
      text.ttft(firstToken),
      text.cache(cache),
      dailyText,
      context,
    ].join(text.comma)}`);
  }

  /** 把 token 角标放到本轮最后一个已完成 assistant 动作栏，和原生时间提示同一行。 */
  function codexPlusUsageRenderTurnUsage(threadId) {
    if (!threadId) return;
    const bundle = codexPlusUsageState.turnUsage.get(threadId);
    const byTurn = bundle?.byTurn instanceof Map ? bundle.byTurn : new Map();
    const rows = [...document.querySelectorAll(".turn-action-controls")]
      .filter((row) => row.querySelector("[data-assistant-message-sent-time]")
        || row.closest("[data-local-conversation-final-assistant]"));
    const rowTurns = new Map();
    const latestByTurn = new Map();
    for (const row of rows) {
      const turnId = row.closest("[data-content-search-turn-key]")
        ?.getAttribute("data-content-search-turn-key")
        || row.closest("[data-response-update-turn]")
          ?.getAttribute("data-response-update-turn")
        || "";
      rowTurns.set(row, turnId);
      if (turnId) latestByTurn.set(turnId, row);
    }
    const text = codexPlusUsageText();
    for (const row of rows) {
      const turnId = rowTurns.get(row) || "";
      const isLatestRow = turnId ? latestByTurn.get(turnId) === row : false;
      const usage = isLatestRow ? byTurn.get(turnId)?.usage : null;
      const badges = [...row.querySelectorAll("[data-codex-plus-turn-usage]")];
      if (!usage) {
        badges.forEach((badge) => badge.remove());
        continue;
      }
      let badge = badges.shift() || null;
      badges.forEach((extra) => extra.remove());
      if (!badge) {
        badge = document.createElement("span");
        badge.dataset.codexPlusExt = codexPlusUsageOwner;
        badge.dataset.codexPlusTurnUsage = turnId;
        badge.setAttribute("role", "note");
      }
      const time = row.querySelector("[data-assistant-message-sent-time]");
      if (badge.parentElement !== row || badge.nextElementSibling !== time) {
        row.insertBefore(badge, time || null);
      }
      const total = text.turnUsage(codexPlusUsageTokenNumber(usage.total));
      badge.textContent = total;
      badge.setAttribute("aria-label", total);
      badge.setAttribute("title", text.turnUsageTitle(usage));
    }
  }

  function codexPlusUsageTurnUsageCurrent(threadId) {
    const bundle = codexPlusUsageState.turnUsage.get(threadId);
    return bundle && Date.now() - Number(bundle.loadedAt || 0) < codexPlusUsageTurnUsageCacheMs
      ? bundle
      : null;
  }

  function codexPlusUsageRememberTurnUsage(threadId, bundle) {
    codexPlusUsageState.turnUsage.delete(threadId);
    codexPlusUsageState.turnUsage.set(threadId, bundle);
    if (codexPlusUsageState.turnUsage.size > 32) {
      codexPlusUsageState.turnUsage.delete(codexPlusUsageState.turnUsage.keys().next().value);
    }
  }

  /** 用尾部事件补齐或覆盖当前轮，不整读 rollout，也不延长完整历史的缓存期限。 */
  function codexPlusUsageMergeLiveTurnUsage(threadId, events) {
    const id = codexPlusUsageValidThreadId(threadId);
    if (!id) return null;
    const current = codexPlusUsageState.turnUsage.get(id);
    const byTurn = new Map(current?.byTurn instanceof Map ? current.byTurn : []);
    let changed = false;
    for (const [turnId, value] of codexPlusUsageLiveTurnUsage(events)) {
      if (codexPlusUsagePutTurnUsage(byTurn, turnId, value)) changed = true;
    }
    if (!changed) return current || null;
    const bundle = {
      byTurn,
      loadedAt: Number(current?.loadedAt || 0),
      liveUpdatedAt: Date.now(),
      failed: false,
    };
    codexPlusUsageRememberTurnUsage(id, bundle);
    if (codexPlusUsageState.threadId === id) codexPlusUsageRenderTurnUsage(id);
    return bundle;
  }

  /** 轮次完成时只补一次轻量尾部；秒级轮询本身也会增量更新同一份角标缓存。 */
  function codexPlusUsageRefreshLiveTurnUsage(threadId) {
    const id = codexPlusUsageValidThreadId(threadId);
    if (!id || !codexPlusUsageState.running) return Promise.resolve(null);
    const pending = codexPlusUsageState.turnUsageLiveInFlight.get(id);
    if (pending) return pending;
    const generation = codexPlusUsageState.generation;
    const task = (async () => {
      try {
        const result = await codexPlusUsageHost.call("/thread-usage-live", { session_id: id });
        if (!codexPlusUsageState.running || generation !== codexPlusUsageState.generation
          || result?.status !== "ok" || !Array.isArray(result.events)) {
          return null;
        }
        return codexPlusUsageMergeLiveTurnUsage(id, result.events);
      } catch {
        // 常规轮询会继续补数；完成事件上的尾读失败不单独刷诊断日志。
        return null;
      }
    })().finally(() => {
      if (codexPlusUsageState.turnUsageLiveInFlight.get(id) === task) codexPlusUsageState.turnUsageLiveInFlight.delete(id);
    });
    codexPlusUsageState.turnUsageLiveInFlight.set(id, task);
    return task;
  }

  /**
   * 完整历史只在进入会话或缓存缺失时取。并发请求按 thread id 去重；
   * 新完成的轮次由 `codexPlusUsageMergeLiveTurnUsage` 从轻量尾部增量补齐。
   */
  function codexPlusUsageRefreshTurnUsage(threadId) {
    const id = codexPlusUsageValidThreadId(threadId);
    if (!id || !codexPlusUsageState.running) return Promise.resolve(null);
    const cached = codexPlusUsageState.turnUsage.get(id);
    if (cached && Date.now() - Number(cached.loadedAt || 0) < codexPlusUsageTurnUsageCacheMs) {
      if (codexPlusUsageState.threadId === id) codexPlusUsageRenderTurnUsage(id);
      return Promise.resolve(cached);
    }
    const pending = codexPlusUsageState.turnUsageInFlight.get(id);
    if (pending) return pending;
    const generation = codexPlusUsageState.generation;
    const current = () => codexPlusUsageState.running && generation === codexPlusUsageState.generation;
    const rememberFailure = () => {
      // 发请求后可能刚收到实时用量，失败时仍保留这份数据。
      if (codexPlusUsageState.turnUsage.has(id)) return;
      codexPlusUsageRememberTurnUsage(id, {
        byTurn: new Map(),
        loadedAt: Date.now(),
        failed: true,
      });
    };
    const task = (async () => {
      try {
        const result = await codexPlusUsageHost.call("/thread-usage-history", { session_id: id });
        if (!current()) return null;
        if (result?.status !== "ok" || !Array.isArray(result.history)) {
          const status = String(result?.status || "invalid").slice(0, 32);
          codexPlusUsageDiagnoseOnce("usage_statusline_turn_usage_unavailable", status, {
            status,
            message: String(result?.message || "").slice(0, 200),
          });
          rememberFailure();
          return null;
        }
        const latest = codexPlusUsageState.turnUsage.get(id);
        const bundle = {
          ...latest,
          byTurn: codexPlusUsageFinalTurnUsage(result.history, latest?.byTurn),
          loadedAt: Date.now(),
          failed: false,
        };
        codexPlusUsageRememberTurnUsage(id, bundle);
        if (codexPlusUsageState.threadId === id) codexPlusUsageRenderTurnUsage(id);
        return bundle;
      } catch (error) {
        if (current()) {
          codexPlusUsageHost.diagnose("usage_statusline_turn_usage_failed", {
            errorName: error?.name || "",
            errorMessage: error?.message || String(error),
          });
          rememberFailure();
        }
        return null;
      }
    })().finally(() => {
      if (codexPlusUsageState.turnUsageInFlight.get(id) === task) codexPlusUsageState.turnUsageInFlight.delete(id);
    });
    codexPlusUsageState.turnUsageInFlight.set(id, task);
    return task;
  }

  function codexPlusUsageSchedule(delay) {
    if (!codexPlusUsageState.running) return;
    if (codexPlusUsageState.pollJob) {
      codexPlusUsageState.pollJob.schedule(delay);
      return;
    }
    clearTimeout(codexPlusUsageState.timer);
    codexPlusUsageState.timer = window.setTimeout(codexPlusUsageTick, delay);
  }

  /** 开关就是拓展本身：拓展启用（装上）时显示，停用 / 卸下时撤掉。 */
  function codexPlusUsageEnabled() {
    return codexPlusUsageState.running;
  }

  /** 挂载与取数分开：切换时先恢复栏位，网络请求只更新数值。 */
  function codexPlusUsageSyncPlacement() {
    const enabled = codexPlusUsageEnabled();
    const found = enabled ? codexPlusUsageComposerCard() : null;
    const card = found?.card || null;
    const thread = codexPlusUsageResolveThread(card);
    if (enabled) codexPlusUsageReportPlacement(found, thread);
    const threadId = thread.id;
    if (!card || !threadId) {
      codexPlusUsageHide();
      codexPlusUsageState.threadId = "";
      return null;
    }
    const changed = codexPlusUsageState.threadId !== threadId
      || !codexPlusUsageState.node?.isConnected
      || !codexPlusUsageNodePlaced(codexPlusUsageState.node, card);
    const node = codexPlusUsageEnsureNode(card);
    if (!node) return null;
    if (changed) {
      codexPlusUsageState.threadId = threadId;
      codexPlusUsageState.failures = 0;
      codexPlusUsageState.emptyRounds = 0;
      codexPlusUsageState.lastFingerprint = "";
    }
    codexPlusUsageShow(node);
    codexPlusUsageRender(codexPlusUsageSnapshot(codexPlusUsageState.cache.get(threadId)));
    codexPlusUsageRenderTurnUsage(threadId);
    if (changed) void codexPlusUsageRefreshTurnUsage(threadId);
    return { card, threadId, changed };
  }

  /**
   * Codex 会随滚动重建消息节点。这里只同步轻量 DOM 并复用历史缓存；公开的
   * ctx.onScan 调它，不能把整份 `/thread-usage-history` 带进高频扫描。
   */
  function codexPlusUsageSyncDom() {
    if (!codexPlusUsageState.running) return null;
    const placement = codexPlusUsageSyncPlacement();
    const threadId = placement?.threadId || codexPlusUsageState.threadId;
    if (!threadId) return placement;
    codexPlusUsageRenderTurnUsage(threadId);
    if (!codexPlusUsageTurnUsageCurrent(threadId)) {
      void codexPlusUsageRefreshTurnUsage(threadId);
    }
    return placement;
  }

  /** 轮次结束后只补轻量尾部；当前会话仍以 composer / 可见 assistant 为准。 */
  function codexPlusUsageNoteTurnCompleted(threadId) {
    if (!codexPlusUsageState.running) return;
    const placement = codexPlusUsageSyncPlacement();
    const current = placement?.threadId || codexPlusUsageState.threadId;
    if (!current) return;
    const completed = codexPlusUsageValidThreadId(threadId);
    if (completed && completed !== current) return;
    void codexPlusUsageRefreshLiveTurnUsage(current);
    codexPlusUsageState.dailyFetchedAt = 0;
    codexPlusUsageSchedule(0);
  }

  function codexPlusUsageRemember(threadId, update) {
    const bundle = Array.isArray(update) ? { events: update } : update;
    if (!bundle || (!bundle.events?.length && !Array.isArray(bundle.liveRequests))) return;
    const previous = codexPlusUsageState.cache.get(threadId);
    const incomingRequests = Array.isArray(bundle.requests)
      ? bundle.requests.filter((request) => String(request?.threadId || "") === threadId)
      : [];
    // 请求完成事件和 request-log 落盘不是同一时刻。临时空结果或读取失败时保留
    // 本会话最近一组可计算的速度样本，避免轮次刚结束时 TPS 跳成 `--`。
    const requests = codexPlusUsageDecodeRate(incomingRequests, threadId) == null
      && Array.isArray(previous?.requests)
      ? previous.requests
      : incomingRequests;
    const events = bundle.events?.length ? bundle.events.slice(-24) : (previous?.events || []);
    const liveRequests = Array.isArray(bundle.liveRequests) ? bundle.liveRequests : previous?.liveRequests;
    codexPlusUsageState.cache.delete(threadId);
    codexPlusUsageState.cache.set(threadId, { ...previous, ...bundle, requests, events, liveRequests });
    if (codexPlusUsageState.cache.size > 32) {
      codexPlusUsageState.cache.delete(codexPlusUsageState.cache.keys().next().value);
    }
  }

  /** 只观察输入框结构和会话标识，忽略状态栏自身的写入，避免自喂循环。 */
  function codexPlusUsageObserve() {
    if (!document.body || typeof MutationObserver !== "function") return;
    // 旧版 Codex 没有前三个标记，输入框结构变化只能靠旧类名感知（issue #2753）。
    const selector = `[data-codex-composer-root], ${codexPlusUsageCardSelector}, [data-above-composer-conversation-id], ${codexPlusUsageLegacyCardSelector}`;
    const optimize = window.__CODEX_PLUS_SIDEBAR_SCROLL_OPTIMIZATION__ !== false;
    const selected = '[data-app-action-sidebar-thread-selected="true"], [data-app-action-sidebar-thread-active="true"], [aria-current="page"], [aria-current="true"]';
    const sync = () => {
      codexPlusUsageState.placementFrame = null;
      if (!codexPlusUsageState.running) return;
      const placement = codexPlusUsageSyncPlacement();
      if (placement?.changed) codexPlusUsageSchedule(0);
    };
    codexPlusUsageState.observer = new MutationObserver((records) => {
      if (codexPlusUsageState.placementFrame !== null) return;
      const relevant = records.some((record) => {
        if (record.target?.closest?.("[data-codex-plus-ext]")) return false;
        if (record.type === "attributes") {
          // 虚拟列表回收非当前行时只换 id。选中/取消、旧版激活态和输入框变化都要处理。
          return !optimize || record.attributeName !== "data-app-action-sidebar-thread-id"
            || record.target.matches(selected);
        }
        return [...record.addedNodes, ...record.removedNodes].some((node) =>
          node.nodeType === 1 && !node.matches?.("[data-codex-plus-ext]")
          && (node.matches?.(selector) || node.querySelector?.(selector)));
      });
      if (!relevant) return;
      if (optimize && typeof window.requestAnimationFrame === "function") {
        codexPlusUsageState.placementFrame = window.requestAnimationFrame(sync);
      } else {
        sync();
      }
    });
    codexPlusUsageState.observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [
        "data-above-composer-conversation-id", "data-composer-placement",
        "data-app-action-sidebar-thread-selected", "data-app-action-sidebar-thread-id",
        // 旧版侧边栏用 active / aria-current 标当前行。
        "data-app-action-sidebar-thread-active", "aria-current",
      ],
    });
  }

  /** 读取与 Codex++「用量 → 今天」同源的网关日汇总；单独限频刷新。 */
  async function codexPlusUsageRefreshDaily() {
    if (!codexPlusUsageState.running || codexPlusUsageState.dailyInFlight) return;
    const now = Date.now();
    const dayKey = codexPlusUsageLocalDateKey(now);
    const currentDay = codexPlusUsageState.dailyUsage?.dayKey === dayKey;
    if (currentDay && now - codexPlusUsageState.dailyFetchedAt < codexPlusUsageDailyRefreshMs) return;
    const generation = codexPlusUsageState.generation;
    codexPlusUsageState.dailyInFlight = true;
    codexPlusUsageState.dailyFetchedAt = now;
    try {
      const result = await codexPlusUsageHost.daily(dayKey);
      if (!codexPlusUsageState.running || generation !== codexPlusUsageState.generation) return;
      const next = codexPlusUsageDailySnapshot(result, dayKey);
      codexPlusUsageState.dailyUsage = next;
      if (next.pending) codexPlusUsageState.dailyFetchedAt = Date.now() - codexPlusUsageDailyRefreshMs + 3000;
      const current = codexPlusUsageSyncPlacement();
      if (current) codexPlusUsageRender(codexPlusUsageSnapshot(codexPlusUsageState.cache.get(current.threadId)));
    } catch (error) {
      if (!codexPlusUsageState.running || generation !== codexPlusUsageState.generation) return;
      if (codexPlusUsageState.dailyUsage?.dayKey !== dayKey || !codexPlusUsageState.dailyUsage.available) {
        codexPlusUsageState.dailyUsage = {
          dayKey,
          available: false,
          pending: false,
          message: "无法读取 Codex++ 用量统计",
        };
      }
      codexPlusUsageDiagnoseOnce("usage_statusline_daily_failed", {
        errorName: error?.name || "",
        errorMessage: String(error?.message || error).slice(0, 160),
      });
      const current = codexPlusUsageSyncPlacement();
      if (current) codexPlusUsageRender(codexPlusUsageSnapshot(codexPlusUsageState.cache.get(current.threadId)));
    } finally {
      if (generation === codexPlusUsageState.generation) codexPlusUsageState.dailyInFlight = false;
    }
  }

  async function codexPlusUsageRefresh(threadId) {
    if (!codexPlusUsageState.running || codexPlusUsageState.inFlight) return null;
    const generation = codexPlusUsageState.generation;
    codexPlusUsageState.inFlight = true;
    try {
      // ctx.call 遇到 status: "failed" 会 reject，和桥接出错一样按失败计数。
      const [result, requestLog, proxyStatus] = await Promise.all([
        codexPlusUsageHost.call("/thread-usage-live", { session_id: threadId }),
        codexPlusUsageHost.call("/request-log/recent", { limit: 100 }).catch(() => null),
        codexPlusUsageHost.call("/proxy-status", {}, { timeout: 2200 }).catch(() => null),
      ]);
      if (!codexPlusUsageState.running || generation !== codexPlusUsageState.generation) return null;
      codexPlusUsageState.failures = 0;
      if (result?.status !== "ok" || !Array.isArray(result.events)) {
        // 栏位照样显示占位符；这里只把宿主给的原因记一次，便于区分「没挂上」和「没数据」。
        const status = String(result?.status || "invalid").slice(0, 32);
        codexPlusUsageDiagnoseOnce("usage_statusline_data_unavailable", status, {
          status,
          message: String(result?.message || "").slice(0, 200),
        });
        return null;
      }
      const requests = requestLog?.status === "ok" && Array.isArray(requestLog.entries)
        ? requestLog.entries
        : [];
      const liveRequests = proxyStatus?.status === "ok" && Array.isArray(proxyStatus.requests)
        ? proxyStatus.requests
        : undefined;
      codexPlusUsageNoteDataGaps(result.events);
      codexPlusUsageMergeLiveTurnUsage(threadId, result.events);
      return { threadId, events: result.events, requests, liveRequests };
    } finally {
      if (generation === codexPlusUsageState.generation) codexPlusUsageState.inFlight = false;
    }
  }

  async function codexPlusUsageTick(active = false) {
    if (!codexPlusUsageState.running) return;
    const generation = codexPlusUsageState.generation;
    if (!codexPlusUsageEnabled()) {
      codexPlusUsageHide();
      codexPlusUsageSchedule(codexPlusUsageIdleIntervalMs);
      return;
    }
    // 今日累计与当前对话、窗口是否可见无关；先刷新它，切回会话时无需再等一轮。
    void codexPlusUsageRefreshDaily();
    // 页面不可见时不拉数据，但保留轮询，切回来下一拍就会刷新。
    if (document.hidden) {
      codexPlusUsageSchedule(codexPlusUsageIdleIntervalMs);
      return;
    }
    const placement = codexPlusUsageSyncPlacement();
    if (!placement) {
      codexPlusUsageSchedule(codexPlusUsageIdleIntervalMs);
      return;
    }
    const { threadId } = placement;
    if (codexPlusUsageState.inFlight) {
      codexPlusUsageSchedule(codexPlusUsageActiveIntervalMs);
      return;
    }
    let update = null;
    try {
      update = await codexPlusUsageRefresh(threadId);
    } catch (error) {
      if (!codexPlusUsageState.running || generation !== codexPlusUsageState.generation) return;
      if (codexPlusUsageState.threadId === threadId) codexPlusUsageState.failures += 1;
      if (codexPlusUsageState.failures === codexPlusUsageFailureLimit) {
        codexPlusUsageHost.diagnose("usage_statusline_bridge_failed", {
          errorName: error?.name || "",
          errorMessage: error?.message || String(error),
        });
      }
    }
    if (!codexPlusUsageState.running || generation !== codexPlusUsageState.generation) return;
    codexPlusUsageRemember(threadId, update);
    const current = codexPlusUsageSyncPlacement();
    if (!current || current.threadId !== threadId) {
      codexPlusUsageSchedule(current ? 0 : codexPlusUsageIdleIntervalMs);
      return;
    }
    const snapshot = codexPlusUsageSnapshot(codexPlusUsageState.cache.get(threadId));
    if (snapshot) {
      codexPlusUsageRender(snapshot);
      codexPlusUsageRenderTurnUsage(threadId);
      // 速度文字的淡化阈值是两分钟，不能据此让已结束的轮次继续每秒取数。
      const scheduled = Boolean(codexPlusUsageState.pollJob);
      const latest = codexPlusUsageState.cache.get(threadId)?.events?.at(-1);
      const quiet = scheduled && !active && !(Date.now() - Date.parse(latest?.t) < 15000);
      codexPlusUsageState.emptyRounds = 0;
      if (codexPlusUsageState.failures >= codexPlusUsageFailureLimit) codexPlusUsageSchedule(30000);
      else if (quiet) codexPlusUsageSchedule(15000);
      else codexPlusUsageSchedule(snapshot.stale && !scheduled ? codexPlusUsageIdleIntervalMs : codexPlusUsageActiveIntervalMs);
      return;
    }
    if (codexPlusUsageState.failures >= codexPlusUsageFailureLimit) {
      // 桥接连续失败仍保留栏位与最近读数，只降低取数频率。
      codexPlusUsageSchedule(30000);
      return;
    }
    // 会话已经确定、只是还没写出 token 事件（新会话第一轮）：先显示占位符，
    // 用较慢的间隔等第一条数据，避免空转。
    codexPlusUsageRender(null);
    codexPlusUsageRenderTurnUsage(threadId);
    codexPlusUsageState.emptyRounds += 1;
    const idle = codexPlusUsageState.pollJob && !active && codexPlusUsageState.emptyRounds > 3;
    codexPlusUsageSchedule(idle ? 15000 : codexPlusUsageWarmupIntervalMs);
  }

  /**
   * 观察与轮询随拓展装卸（main.js 的 ctx.effect）：装上时开始，停用 / 热重载时停下并摘掉状态栏与样式，
   * 没装着时什么也不跑。热重载会重新执行本文件，旧实例的状态随旧作用域丢掉。
   */
  function startCodexPlusUsageStatusLine() {
    if (codexPlusUsageState.running) return;
    codexPlusUsageState.running = true;
    codexPlusUsageInstallStyle();
    if (!codexPlusUsageState.observer) codexPlusUsageObserve();
    codexPlusUsageSyncDom();
    const scheduler = window.__codexPlusReadScheduler;
    if (scheduler) codexPlusUsageState.pollJob = scheduler.watch(codexPlusUsageTick, { initialMs: 600 });
    else codexPlusUsageSchedule(600);
  }

  /** 立即重新挂载、取一次数（插槽容器变了时由 main.js 调）。 */
  function syncCodexPlusUsageStatusLine() {
    codexPlusUsageSyncDom();
    codexPlusUsageSchedule(0);
  }

  function stopCodexPlusUsageStatusLine() {
    codexPlusUsageState.running = false;
    codexPlusUsageState.generation += 1;
    codexPlusUsageState.inFlight = false;
    codexPlusUsageState.dailyInFlight = false;
    codexPlusUsageState.dailyUsage = null;
    codexPlusUsageState.dailyView = "today";
    codexPlusUsageState.dailyFetchedAt = 0;
    codexPlusUsageState.pollJob?.stop();
    codexPlusUsageState.pollJob = null;
    clearTimeout(codexPlusUsageState.timer);
    codexPlusUsageState.timer = 0;
    codexPlusUsageState.observer?.disconnect();
    codexPlusUsageState.observer = null;
    if (codexPlusUsageState.placementFrame !== null) {
      window.cancelAnimationFrame(codexPlusUsageState.placementFrame);
      codexPlusUsageState.placementFrame = null;
    }
    // 把节点整个摘掉：留一个隐藏节点等于每次重载多挂一个。
    codexPlusUsageState.node?.remove();
    codexPlusUsageState.node = null;
    codexPlusUsageState.parts = null;
    codexPlusUsageState.lastFingerprint = "";
    codexPlusUsageState.cache.clear();
    codexPlusUsageState.turnUsage.clear();
    codexPlusUsageState.turnUsageInFlight.clear();
    codexPlusUsageState.turnUsageLiveInFlight.clear();
    document.querySelectorAll("[data-codex-plus-turn-usage]").forEach((node) => node.remove());
    document.getElementById(codexPlusUsageStyleId)?.remove();
  }
