/**
 * 12306 train availability client.
 *
 * Rewritten in TypeScript from the MIT-licensed core of Joooook/12306-mcp
 * (the user's extracted Python script): read `CLeftTicketUrl` from the init
 * page, keep its cookies, fetch the station list, and decode the 59-field
 * pipe-delimited rows. The tool layer is built into Yours; no MCP or Node deps.
 *
 * This is a read-only query against 12306's public web endpoints. It never
 * logs in, holds seats or buys tickets. The endpoints are undocumented and
 * can change; failures are reported as tool errors instead of guessed data.
 */

import fs from "node:fs/promises";
import path from "node:path";

import { DATA_DIR } from "./env.js";
import { atomicWriteFile } from "./file-writes.js";
import { wrapUntrusted } from "./tool-harness.js";

export const RAIL_BASE = "https://kyfw.12306.cn";
export const RAIL_INIT_URL = `${RAIL_BASE}/otn/leftTicket/init`;
export const RAIL_STATION_URL = `${RAIL_BASE}/otn/resources/js/framework/station_name.js`;

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36";
const REQUEST_TIMEOUT_MS = 15_000;
const REQUEST_ATTEMPTS = 2;
const RETRY_DELAY_MS = 600;
const STATION_TTL_MS = 24 * 60 * 60_000;
const STATION_STALE_RETRY_MS = 5 * 60_000;
const SESSION_TTL_MS = 5 * 60_000;
/** Availability snapshot lifetime. Filters and sorting reuse the full list. */
const QUERY_CACHE_TTL_MS = 2 * 60_000;
const QUERY_CACHE_MAX_ENTRIES = 32;

export const RAIL_DEFAULT_LIMIT = 5;
export const RAIL_MAX_LIMIT = 20;

/** Seat type code → display name and the column holding its remaining count. */
const SEAT_TYPES: Record<string, { name: string; countIndex: number }> = {
  "9": { name: "商务座", countIndex: 32 },
  P: { name: "特等座", countIndex: 25 },
  M: { name: "一等座", countIndex: 31 },
  D: { name: "优选一等座", countIndex: 31 },
  O: { name: "二等座", countIndex: 30 },
  S: { name: "二等包座", countIndex: 33 },
  "6": { name: "高级软卧", countIndex: 21 },
  A: { name: "高级动卧", countIndex: 21 },
  "4": { name: "软卧", countIndex: 23 },
  I: { name: "一等卧", countIndex: 23 },
  F: { name: "动卧", countIndex: 23 },
  "3": { name: "硬卧", countIndex: 28 },
  J: { name: "二等卧", countIndex: 28 },
  "2": { name: "软座", countIndex: 24 },
  "1": { name: "硬座", countIndex: 29 },
  W: { name: "无座", countIndex: 26 },
  H: { name: "其他", countIndex: 22 },
};

/** Common Chinese labels mapped to 12306 train-number prefixes. */
const TRAIN_TYPE_ALIASES: Record<string, string> = {
  高铁: "G",
  动车: "D",
  城际: "C",
  直达: "Z",
  特快: "T",
  快速: "K",
  普快: "K",
};

export type RailSort = "departure" | "arrival" | "duration";

export interface RailStation {
  name: string;
  code: string;
  city?: string;
}

export interface RailSeat {
  name: string;
  /** Raw remaining count from 12306: a number, 有, 无, * or empty. */
  left: string;
  /** Ticket price in yuan, or null when the API omits it. */
  price: number | null;
}

export interface RailTrain {
  train: string;
  from: string;
  to: string;
  depart: string;
  arrive: string;
  /** Raw duration field, usually HH:MM. */
  duration: string;
  seats: RailSeat[];
}

export interface RailSearchInput {
  from: string;
  to: string;
  date: string;
  train_types?: string[];
  depart_after?: string;
  depart_before?: string;
  sort?: RailSort;
  limit?: number;
  /** Bypass the short-lived availability cache and query 12306 again. */
  refresh?: boolean;
}

export interface RailSearchResult {
  date: string;
  from: RailStation;
  to: RailStation;
  /** Trains the route/date returned before filters. */
  total: number;
  /** Trains left after filters and sorting. */
  matched: number;
  trains: RailTrain[];
  /** Epoch ms when this availability snapshot was fetched from 12306. */
  fetchedAt: number;
  /** True when served without a new 12306 request. */
  cached: boolean;
}

export interface StationIndex {
  byName: Map<string, RailStation[]>;
  byCode: Map<string, RailStation>;
  byCity: Map<string, RailStation[]>;
}

export interface TrainFilters {
  types?: string[];
  after?: string;
  before?: string;
  sort?: RailSort;
}

export type RailFetch = typeof fetch;

export interface RailClientOptions {
  cacheDir?: string;
  fetchImpl?: RailFetch;
  now?: () => number;
}

/* ------------------------------- stations -------------------------------- */

/** Parse `var station_names ='@bjb|北京北|VAP|...'` into stations. */
export function parseStationList(source: string): RailStation[] {
  const match = /station_names\s*=\s*'([^']+)'/.exec(source);
  if (!match) throw new Error("12306 车站表格式无法识别，接口可能已改版。");
  const parts = match[1].split("|");
  const stations: RailStation[] = [];
  // Each record is 10 fields; the leading field is an internal abbreviation.
  for (let index = 0; index + 9 < parts.length; index += 10) {
    const name = parts[index + 1]?.trim();
    const code = parts[index + 2]?.trim();
    if (!name || !code) continue;
    const city = parts[index + 7]?.trim();
    stations.push({ name, code, ...(city ? { city } : {}) });
  }
  return stations;
}

export function buildStationIndex(stations: readonly RailStation[]): StationIndex {
  const byName = new Map<string, RailStation[]>();
  const byCode = new Map<string, RailStation>();
  const byCity = new Map<string, RailStation[]>();
  for (const station of stations) {
    const named = byName.get(station.name) ?? [];
    named.push(station);
    byName.set(station.name, named);
    if (!byCode.has(station.code)) byCode.set(station.code, station);
    if (station.city) {
      const inCity = byCity.get(station.city) ?? [];
      inCity.push(station);
      byCity.set(station.city, inCity);
    }
  }
  return { byName, byCode, byCity };
}

function ambiguity(label: string, stations: readonly RailStation[]): Error {
  const listed = stations
    .slice(0, 8)
    .map((station) => `${station.name}(${station.code})`)
    .join("、");
  const more = stations.length > 8 ? ` 等 ${stations.length} 个` : "";
  return new Error(`车站 "${label}" 不唯一：${listed}${more}。请指定具体车站或电报码。`);
}

/** Resolve a Chinese station name, telecode, or city name to one station. */
export function resolveStation(index: StationIndex, input: string): RailStation {
  const raw = input.trim();
  if (!raw) throw new Error("缺少车站名。");
  const variants = raw.endsWith("站") ? [raw, raw.slice(0, -1)] : [raw];

  for (const variant of variants) {
    const named = index.byName.get(variant);
    if (named?.length === 1) return named[0];
    if (named && named.length > 1) throw ambiguity(variant, named);
  }

  const coded = index.byCode.get(raw.toUpperCase());
  if (coded) return coded;

  for (const variant of variants) {
    const inCity = index.byCity.get(variant);
    if (!inCity?.length) continue;
    const exact = inCity.find((station) => station.name === variant);
    if (exact) return exact;
    if (inCity.length === 1) return inCity[0];
    throw ambiguity(variant, inCity);
  }

  throw new Error(`未找到车站 "${raw}"。请使用 12306 站名（如 北京南）或电报码（如 VNP）。`);
}

/* -------------------------------- dates ---------------------------------- */

const shanghaiDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Today's calendar date in China Standard Time, as YYYY-MM-DD. */
export function shanghaiToday(now = Date.now()): string {
  const parts = shanghaiDate.formatToParts(new Date(now));
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${value("year")}-${value("month")}-${value("day")}`;
}

/** Validate YYYY-MM-DD and reject dates before today in China. */
export function validateRailDate(input: string, now = Date.now()): string {
  const date = input.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error("日期格式应为 YYYY-MM-DD，例如 2026-12-11。");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new Error(`日期不存在：${date}。`);
  }
  if (date < shanghaiToday(now)) {
    throw new Error(`${date} 已经过去；12306 只能查询今天及以后的车次。`);
  }
  return date;
}

function clockMinutes(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

/** Validate and normalise an HH:MM bound. */
export function normalizeClock(input: string | undefined, field: string): string | undefined {
  if (!input?.trim()) return undefined;
  const value = input.trim();
  if (clockMinutes(value) === null) throw new Error(`${field} 应为 HH:MM，例如 08:30。`);
  const [hours, minutes] = value.split(":");
  return `${hours.padStart(2, "0")}:${minutes}`;
}

export function normalizeTrainTypes(input: readonly string[] | undefined): string[] {
  if (!input?.length) return [];
  const out = new Set<string>();
  for (const raw of input) {
    const value = raw.trim();
    if (!value) continue;
    out.add((TRAIN_TYPE_ALIASES[value] ?? value).toUpperCase());
  }
  return [...out];
}

export function clampLimit(input: number | undefined): number {
  if (input === undefined || !Number.isFinite(input)) return RAIL_DEFAULT_LIMIT;
  return Math.min(RAIL_MAX_LIMIT, Math.max(1, Math.round(input)));
}

/* -------------------------------- parsing -------------------------------- */

/** Decode one 59-field result row. Returns null for malformed rows. */
export function decodeTrainRow(
  row: string,
  stationNames: Readonly<Record<string, string>>,
): RailTrain | null {  const fields = row.split("|");
  if (fields.length < 40) return null;
  const train = fields[3]?.trim();
  const depart = fields[8]?.trim();
  const arrive = fields[9]?.trim();
  if (!train || !depart || !arrive) return null;

  const fromCode = fields[6]?.trim() ?? "";
  const toCode = fields[7]?.trim() ?? "";
  return {
    train,
    from: stationNames[fromCode] ?? fromCode,
    to: stationNames[toCode] ?? toCode,
    depart,
    arrive,
    duration: fields[10]?.trim() ?? "",
    seats: decodeSeats(fields[39] ?? "", fields),
  };
}

/**
 * 12306 can return one row per boarding/alighting variant of a through train:
 * the same `train_no` appears once from the train's origin and once from the
 * requested station. Keep the row that matches the requested segment.
 */
export function dedupeRows(
  rows: readonly string[],
  fromCode: string,
  toCode: string,
): string[] {
  const chosen = new Map<string, { row: string; score: number }>();
  for (const row of rows) {
    const fields = row.split("|");
    const key = fields[2]?.trim() || fields[3]?.trim();
    if (!key) continue;
    const score =
      (fields[6] === fromCode ? 2 : 0) + (fields[7] === toCode ? 2 : 0);
    const existing = chosen.get(key);
    if (!existing || score > existing.score) chosen.set(key, { row, score });
  }
  return [...chosen.values()].map((entry) => entry.row);
}

function decodeSeats(ypInfo: string, fields: readonly string[]): RailSeat[] {
  const seats: RailSeat[] = [];
  const seen = new Set<string>();
  for (let index = 0; index + 10 <= ypInfo.length; index += 10) {
    const code = ypInfo[index];
    const meta = SEAT_TYPES[code];
    // The same seat code can appear twice (full price plus a price variant);
    // keep the first group only. Unknown codes are ignored rather than guessed.
    if (!meta || seen.has(code)) continue;
    seen.add(code);
    const rawPrice = ypInfo.slice(index + 1, index + 6);
    const cents = Number.parseInt(rawPrice, 10);
    const rawLeft = fields[meta.countIndex]?.trim() ?? "";
    seats.push({
      name: meta.name,
      left: !rawLeft || rawLeft === "*" ? "—" : rawLeft,
      price: Number.isFinite(cents) ? cents / 10 : null,
    });
  }
  return seats;
}

/** Parse the duration field, which may exceed 24 hours on overnight trains. */
export function durationMinutes(duration: string): number | null {
  const match = /^(\d{1,3}):(\d{2})$/.exec(duration.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (minutes > 59) return null;
  return hours * 60 + minutes;
}

function arrivalMinutes(train: RailTrain): number {
  const depart = clockMinutes(train.depart);
  const duration = durationMinutes(train.duration);
  if (depart !== null && duration !== null) return depart + duration;
  const arrive = clockMinutes(train.arrive);
  if (arrive === null) return Number.POSITIVE_INFINITY;
  if (depart !== null && arrive < depart) return arrive + 24 * 60;
  return arrive;
}

/** Apply train-type and departure-window filters, then sort. */
export function selectTrains(
  trains: readonly RailTrain[],
  filters: TrainFilters = {},
): RailTrain[] {
  const types = filters.types ?? [];
  const rows = trains.filter((train) => {
    if (types.length > 0 && !types.some((prefix) => train.train.startsWith(prefix))) return false;
    if (filters.after && train.depart < filters.after) return false;
    if (filters.before && train.depart > filters.before) return false;
    return true;
  });
  const sort = filters.sort ?? "departure";
  rows.sort((left, right) => {
    if (sort === "arrival") {
      const delta = arrivalMinutes(left) - arrivalMinutes(right);
      return delta !== 0 ? delta : left.depart.localeCompare(right.depart);
    }
    if (sort === "duration") {
      const delta =
        (durationMinutes(left.duration) ?? Number.POSITIVE_INFINITY) -
        (durationMinutes(right.duration) ?? Number.POSITIVE_INFINITY);
      return delta !== 0 ? delta : left.depart.localeCompare(right.depart);
    }
    return left.depart.localeCompare(right.depart);
  });
  return rows;
}

/* ------------------------------- formatting ------------------------------ */

export function formatDuration(duration: string): string {
  const minutes = durationMinutes(duration);
  if (minutes === null) return duration || "—";
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest}分`;
  return `${hours}小时${rest}分`;
}

function formatPrice(price: number | null): string {
  if (price === null) return "¥—";
  return Number.isInteger(price) ? `¥${price}` : `¥${price.toFixed(1)}`;
}

/** Format one search result as compact text wrapped as untrusted data. */
export function formatRailResult(result: RailSearchResult): string {
  const route = `${result.from.name} (${result.from.code}) → ${result.to.name} (${result.to.code})`;
  const lines = [`${result.date} ${route}`];
  if (result.cached) {
    const age = Math.max(1, Math.round((Date.now() - result.fetchedAt) / 1000));
    lines.push(`（余票来自 ${age} 秒前的缓存；要最新数据请设置 refresh=true）`);
  }
  if (result.total === 0) {
    lines.push("未找到车次：当天可能无车、已售完，或日期超出 12306 预售期。");
  } else if (result.matched === 0) {
    lines.push(`共 ${result.total} 趟，但没有符合筛选条件的车次。`);
  } else {
    const shown = result.trains.length;
    const count =
      result.matched === shown
        ? `共 ${result.matched} 趟`
        : `共 ${result.matched} 趟符合条件，显示前 ${shown} 趟`;
    lines.push(count);
    const mixedStations = result.trains.some(
      (train) => train.from !== result.from.name || train.to !== result.to.name,
    );
    if (mixedStations) {
      lines.push("（部分车次使用同城其他车站，已在车次后标出）");
    }
    result.trains.forEach((train, index) => {
      const fromStation = train.from && train.from !== result.from.name ? `（${train.from}）` : "";
      const toStation = train.to && train.to !== result.to.name ? `（${train.to}）` : "";
      lines.push(
        `${index + 1}. ${train.train} ${train.depart}${fromStation} → ${train.arrive}${toStation} · ${formatDuration(train.duration)}`,
      );
      if (train.seats.length === 0) {
        lines.push("   席位：暂无余票信息");
      } else {
        lines.push(
          "   席位：" +
            train.seats
              .map((seat) => `${seat.name} ${formatPrice(seat.price)}（${seat.left}）`)
              .join(" · "),
        );
      }
    });
    if (result.matched > shown) {
      lines.push("（可调整 limit、sort 或筛选条件查看其余车次）");
    }
  }
  return wrapUntrusted("rail_tickets", lines.join("\n"), {
    date: result.date,
    from: result.from.name,
    to: result.to.name,
  });
}

/* -------------------------------- client --------------------------------- */

interface SessionCache {
  path: string | null;
  cookie: string;
  at: number;
}

interface StationCacheFile {
  fetchedAt: number;
  stations: RailStation[];
}

interface QueryCacheEntry {
  at: number;
  trains: RailTrain[];
}

interface LoadedTrains {
  trains: RailTrain[];
  fetchedAt: number;
  cached: boolean;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cookieHeader(cookies: readonly string[]): string {
  return cookies
    .map((cookie) => cookie.split(";")[0]?.trim() ?? "")
    .filter((pair) => pair.includes("="))
    .join("; ");
}

function readStationCache(value: unknown): StationCacheFile | null {
  if (!value || typeof value !== "object") return null;
  const record = value as { fetchedAt?: unknown; stations?: unknown };
  if (typeof record.fetchedAt !== "number" || !Array.isArray(record.stations)) return null;
  const stations = record.stations.filter(
    (station): station is RailStation =>
      Boolean(station) &&
      typeof station === "object" &&
      typeof (station as RailStation).name === "string" &&
      typeof (station as RailStation).code === "string",
  );
  return stations.length > 0 ? { fetchedAt: record.fetchedAt, stations } : null;
}

/**
 * One client per process: station list, query path and cookies are reused
 * across calls so a normal query costs one HTTP request.
 */
export class RailClient {
  private readonly cacheDir: string;
  private readonly fetchImpl: RailFetch;
  private readonly now: () => number;

  private stations: RailStation[] | null = null;
  private stationsAt = 0;
  private stationsPending: Promise<RailStation[]> | null = null;

  private session: SessionCache = { path: null, cookie: "", at: 0 };
  private sessionPending: Promise<void> | null = null;

  private readonly queryCache = new Map<string, QueryCacheEntry>();
  private readonly queryPending = new Map<string, Promise<QueryCacheEntry>>();

  constructor(options: RailClientOptions = {}) {
    this.cacheDir = options.cacheDir ?? path.join(DATA_DIR, "rail");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  private get stationsFile(): string {
    return path.join(this.cacheDir, "stations.json");
  }

  private async requestText(
    url: string,
    cookie: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ text: string; cookies: string[] }> {
    let lastError: unknown;
    for (let attempt = 0; attempt < REQUEST_ATTEMPTS; attempt += 1) {
      if (signal?.aborted) throw new Error("查询已取消。");
      try {
        const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const response = await this.fetchImpl(url, {
          headers: {
            "User-Agent": USER_AGENT,
            "Accept-Language": "zh-CN,zh;q=0.9",
            Referer: RAIL_INIT_URL,
            ...(cookie ? { Cookie: cookie } : {}),
          },
          signal: combined,
        });
        if (!response.ok) throw new Error(`12306 返回 HTTP ${response.status}。`);
        const text = await response.text();
        return { text, cookies: response.headers.getSetCookie?.() ?? [] };
      } catch (error) {
        lastError = error;
        if (signal?.aborted) throw error;
        if (attempt + 1 < REQUEST_ATTEMPTS) await delay(RETRY_DELAY_MS);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async readStationsFromDisk(): Promise<StationCacheFile | null> {
    try {
      const raw = await fs.readFile(this.stationsFile, "utf8");
      return readStationCache(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  private async loadStations(signal?: AbortSignal): Promise<RailStation[]> {
    const now = this.now();
    if (this.stations && now - this.stationsAt < STATION_TTL_MS) return this.stations;
    if (this.stationsPending) return this.stationsPending;
    this.stationsPending = this.fetchStations(now, signal).finally(() => {
      this.stationsPending = null;
    });
    return this.stationsPending;
  }

  private async fetchStations(now: number, signal?: AbortSignal): Promise<RailStation[]> {
    const cached = await this.readStationsFromDisk();
    if (cached && now - cached.fetchedAt < STATION_TTL_MS) {
      this.stations = cached.stations;
      this.stationsAt = cached.fetchedAt;
      return cached.stations;
    }
    try {
      const { text } = await this.requestText(RAIL_STATION_URL, undefined, signal);
      const stations = parseStationList(text);
      if (stations.length === 0) throw new Error("12306 车站表为空。");
      this.stations = stations;
      this.stationsAt = now;
      try {
        await atomicWriteFile(
          this.stationsFile,
          JSON.stringify({ fetchedAt: now, stations }),
        );
      } catch {
        // A cache write failure must not fail the query.
      }
      return stations;
    } catch (error) {
      // The station list changes rarely; a stale copy beats no result, but
      // keep retrying in memory instead of hitting the network on every call.
      if (cached?.stations.length) {
        this.stations = cached.stations;
        this.stationsAt = now - STATION_TTL_MS + STATION_STALE_RETRY_MS;
        return cached.stations;
      }
      throw error;
    }
  }

  private async ensureSession(signal?: AbortSignal): Promise<void> {
    const now = this.now();
    if (this.session.path && now - this.session.at < SESSION_TTL_MS) return;
    if (this.sessionPending) return this.sessionPending;
    this.sessionPending = this.refreshSession(signal).finally(() => {
      this.sessionPending = null;
    });
    return this.sessionPending;
  }

  private async refreshSession(signal?: AbortSignal): Promise<void> {
    const { text, cookies } = await this.requestText(RAIL_INIT_URL, undefined, signal);
    const match = /CLeftTicketUrl\s*=\s*'([^']+)'/.exec(text);
    if (!match) {
      throw new Error("无法从 12306 初始化页面解析查询接口，站点可能已改版。");
    }
    this.session = {
      path: match[1].replace(/^\/+/, ""),
      cookie: cookieHeader(cookies),
      at: this.now(),
    };
  }

  private async fetchRows(
    date: string,
    fromCode: string,
    toCode: string,
    signal?: AbortSignal,
  ): Promise<{ rows: string[]; map: Record<string, string> }> {
    await this.ensureSession(signal);
    const path = this.session.path;
    if (!path) throw new Error("12306 查询接口不可用。");
    const query = new URLSearchParams({
      "leftTicketDTO.train_date": date,
      "leftTicketDTO.from_station": fromCode,
      "leftTicketDTO.to_station": toCode,
      purpose_codes: "ADULT",
    });
    const { text } = await this.requestText(
      `${RAIL_BASE}/otn/${path}?${query.toString()}`,
      this.session.cookie,
      signal,
    );
    let payload: {
      status?: boolean;
      messages?: unknown;
      data?: { result?: unknown; map?: unknown } | null;
    };
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error("12306 返回了无法解析的数据。");
    }
    if (payload.status === false) {
      const messages = Array.isArray(payload.messages) ? payload.messages.join("；") : "";
      throw new Error(`12306 查询失败：${messages || "未知错误"}`);
    }
    const rows = payload.data?.result;
    if (!Array.isArray(rows)) {
      throw new Error("12306 未返回余票数据（可能超出预售期或接口已变更）。");
    }
    const map = payload.data?.map;
    return {
      rows: rows.filter((row): row is string => typeof row === "string"),
      map: map && typeof map === "object" ? (map as Record<string, string>) : {},
    };
  }

  private async loadTrains(
    key: string,
    date: string,
    fromCode: string,
    toCode: string,
    refresh: boolean,
    signal?: AbortSignal,
  ): Promise<LoadedTrains> {
    const cached = this.queryCache.get(key);
    if (!refresh && cached && this.now() - cached.at < QUERY_CACHE_TTL_MS) {
      return { trains: cached.trains, fetchedAt: cached.at, cached: true };
    }
    // A request already in flight for the same route/date satisfies both calls.
    const pending = this.queryPending.get(key);
    if (pending) {
      const entry = await pending;
      return { trains: entry.trains, fetchedAt: entry.at, cached: true };
    }
    const task = (async () => {
      const { rows, map } = await this.fetchRows(date, fromCode, toCode, signal);
      const trains: RailTrain[] = [];
      for (const row of dedupeRows(rows, fromCode, toCode)) {
        const train = decodeTrainRow(row, map);
        if (train) trains.push(train);
      }
      const entry = { at: this.now(), trains };
      // Refresh insertion order so eviction drops the least recently used key.
      this.queryCache.delete(key);
      this.queryCache.set(key, entry);
      while (this.queryCache.size > QUERY_CACHE_MAX_ENTRIES) {
        const oldest = this.queryCache.keys().next().value;
        if (oldest === undefined) break;
        this.queryCache.delete(oldest);
      }
      return entry;
    })().finally(() => {
      this.queryPending.delete(key);
    });
    this.queryPending.set(key, task);
    const entry = await task;
    return { trains: entry.trains, fetchedAt: entry.at, cached: false };
  }

  async search(input: RailSearchInput, signal?: AbortSignal): Promise<RailSearchResult> {
    const date = validateRailDate(input.date, this.now());
    const stations = await this.loadStations(signal);
    const index = buildStationIndex(stations);
    const from = resolveStation(index, input.from);
    const to = resolveStation(index, input.to);
    if (from.code === to.code) throw new Error("出发站和到达站不能相同。");

    const types = normalizeTrainTypes(input.train_types);
    const after = normalizeClock(input.depart_after, "depart_after");
    const before = normalizeClock(input.depart_before, "depart_before");
    const key = `${date}|${from.code}|${to.code}`;
    const loaded = await this.loadTrains(
      key,
      date,
      from.code,
      to.code,
      Boolean(input.refresh),
      signal,
    );
    const matched = selectTrains(loaded.trains, {
      types,
      after,
      before,
      sort: input.sort ?? "departure",
    });
    return {
      date,
      from,
      to,
      total: loaded.trains.length,
      matched: matched.length,
      trains: matched.slice(0, clampLimit(input.limit)),
      fetchedAt: loaded.fetchedAt,
      cached: loaded.cached,
    };
  }
}

export const railClient = new RailClient();
