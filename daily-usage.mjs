import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_STATE_DIR = process.env.CODEX_PLUS_STATE_DIR || join(homedir(), ".codex-session-delete");
const MAX_USAGE_FILE_BYTES = 64 * 1024 * 1024;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.min(Math.trunc(number), Number.MAX_SAFE_INTEGER) : 0;
}

function add(left, right) {
  return Math.min(left + right, Number.MAX_SAFE_INTEGER);
}

function summarizeRows(rows) {
  const totals = {
    calls: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    cachedKnown: true,
  };
  let meteredCalls = 0;
  let cachedKnownCalls = 0;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    totals.calls = add(totals.calls, count(row.calls));
    totals.errors = add(totals.errors, count(row.errors));
    totals.inputTokens = add(totals.inputTokens, count(row.inputTokens));
    totals.outputTokens = add(totals.outputTokens, count(row.outputTokens));
    totals.cachedTokens = add(totals.cachedTokens, count(row.cachedTokens));
    const metered = row.tokenMeteredCalls == null ? count(row.calls) : count(row.tokenMeteredCalls);
    meteredCalls = add(meteredCalls, metered);
    cachedKnownCalls = add(
      cachedKnownCalls,
      row.cachedTokensKnownCalls == null
        ? (row.tokenMeteredCalls == null ? metered : 0)
        : count(row.cachedTokensKnownCalls),
    );
  }
  totals.totalTokens = add(totals.inputTokens, totals.outputTokens);
  totals.cachedKnown = cachedKnownCalls >= meteredCalls;
  return totals;
}

export function summarizeGatewayUsage(document, day) {
  const rows = document?.days && typeof document.days === "object" ? document.days[day] : null;
  if (rows == null) return summarizeRows([]);
  return Array.isArray(rows) ? summarizeRows(rows) : null;
}

export function summarizeGatewayMonth(document, month) {
  const days = document?.days && typeof document.days === "object" ? document.days : null;
  if (!days) return summarizeRows([]);
  const rows = [];
  for (const [day, entries] of Object.entries(days)) {
    if (!day.startsWith(`${month}-`)) continue;
    if (!Array.isArray(entries)) return null;
    for (const entry of entries) {
      if (entry && typeof entry === "object") rows.push(entry);
    }
  }
  return summarizeRows(rows);
}

export function summarizeGatewayTotal(document) {
  const days = document?.days && typeof document.days === "object" ? document.days : null;
  if (!days) return summarizeRows([]);
  const rows = [];
  for (const entries of Object.values(days)) {
    if (!Array.isArray(entries)) return null;
    for (const entry of entries) {
      if (entry && typeof entry === "object") rows.push(entry);
    }
  }
  return summarizeRows(rows);
}

/**
 * Codex++「用量 → 今天」读的是状态目录里的 gateway-usage.json。
 * 这里用只读方式汇总同一文件，覆盖全部本地服务/协议转换请求，而不是只取最近 100 条请求日志。
 */
export default function dailyUsage({ stateDir = DEFAULT_STATE_DIR } = {}) {
  return {
    async today({ day } = {}) {
      if (typeof day !== "string" || !DATE_KEY.test(day)) {
        return { status: "unavailable", source: "gateway-usage", day: "", message: "日期参数无效" };
      }
      const file = join(stateDir, "gateway-usage.json");
      try {
        const info = await stat(file);
        if (!info.isFile() || info.size > MAX_USAGE_FILE_BYTES) {
          return { status: "unavailable", source: "gateway-usage", day, message: "Codex++ 今日用量文件无效" };
        }
        const document = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
        const totals = summarizeGatewayUsage(document, day);
        const monthTotals = summarizeGatewayMonth(document, day.slice(0, 7));
        const allTotals = summarizeGatewayTotal(document);
        if (!totals || !monthTotals || !allTotals) {
          return { status: "unavailable", source: "gateway-usage", day, message: "Codex++ 今日用量格式无效" };
        }
        return {
          status: "ok",
          source: "gateway-usage",
          day,
          totals,
          monthTotals,
          allTotals,
          updatedAt: Math.trunc(info.mtimeMs),
        };
      } catch (error) {
        if (error?.code === "ENOENT") {
          return {
            status: "ok",
            source: "gateway-usage",
            day,
            totals: summarizeGatewayUsage({}, day),
            monthTotals: summarizeGatewayMonth({}, day.slice(0, 7)),
            allTotals: summarizeGatewayTotal({}),
            updatedAt: 0,
          };
        }
        return { status: "unavailable", source: "gateway-usage", day, message: "无法读取 Codex++ 今日用量统计" };
      }
    },
  };
}
