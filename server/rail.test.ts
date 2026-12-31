import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  RAIL_BASE,
  RAIL_INIT_URL,
  RAIL_STATION_URL,
  RailClient,
  buildStationIndex,
  decodeTrainRow,
  dedupeRows,
  formatRailResult,
  formatDuration,
  normalizeTrainTypes,
  parseStationList,
  resolveStation,
  selectTrains,
  shanghaiToday,
  validateRailDate,
  type RailSearchResult,
  type RailTrain,
} from "./rail.js";

interface StationFixture {
  name: string;
  code: string;
  city: string;
}

function stationJs(stations: readonly StationFixture[]): string {
  const fields: string[] = [];
  for (const [index, station] of stations.entries()) {
    fields.push(
      `@${station.code.toLowerCase()}`,
      station.name,
      station.code,
      `pinyin${index}`,
      `short${index}`,
      String(index),
      "0000",
      station.city,
      "",
      "",
    );
  }
  return `var station_names ='${fields.join("|")}';`;
}

const STATIONS: StationFixture[] = [
  { name: "北京北", code: "VAP", city: "北京" },
  { name: "北京", code: "BJP", city: "北京" },
  { name: "北京南", code: "VNP", city: "北京" },
  { name: "上海", code: "SHH", city: "上海" },
  { name: "上海虹桥", code: "AOH", city: "上海" },
  { name: "测试东", code: "TSE", city: "测试市" },
  { name: "测试西", code: "TSW", city: "测试市" },
  { name: "测试北", code: "TSN", city: "唯一市" },
];

function trainRow(overrides: Record<number, string> = {}): string {
  const fields = Array.from({ length: 59 }, () => "");
  for (const [index, value] of Object.entries(overrides)) fields[Number(index)] = value;
  return fields.join("|");
}

const G531_ROW = trainRow({
  3: "G531",
  6: "VNP",
  7: "AOH",
  8: "06:08",
  9: "12:04",
  10: "05:56",
  13: "20261211",
  26: "有",
  30: "有",
  31: "有",
  32: "7",
  39: "9174400007M083600021O049800021O049803040",
});

test("parseStationList reads ten-field records", () => {
  const stations = parseStationList(stationJs(STATIONS));
  assert.equal(stations.length, STATIONS.length);
  assert.deepEqual(stations[2], { name: "北京南", code: "VNP", city: "北京" });
  assert.throws(() => parseStationList("not a station list"), /无法识别/);
});

test("resolveStation accepts names, 站 suffixes, telecodes and unique cities", () => {
  const index = buildStationIndex(parseStationList(stationJs(STATIONS)));
  assert.equal(resolveStation(index, " 北京 ").code, "BJP");
  assert.equal(resolveStation(index, "北京南站").code, "VNP");
  assert.equal(resolveStation(index, "vnp").code, "VNP");
  assert.equal(resolveStation(index, "上海虹桥").code, "AOH");
  assert.equal(resolveStation(index, "唯一市").code, "TSN");
  assert.throws(() => resolveStation(index, "不存在的站"), /未找到车站/);
  assert.throws(() => resolveStation(index, ""), /缺少车站名/);
});

test("resolveStation lists candidates when a city is ambiguous", () => {
  const index = buildStationIndex(
    parseStationList(
      stationJs([
        { name: "测试东", code: "TSE", city: "测试市" },
        { name: "测试西", code: "TSW", city: "测试市" },
      ]),
    ),
  );
  assert.throws(() => resolveStation(index, "测试市"), /不唯一.*测试东\(TSE\).*测试西\(TSW\)/);
});

test("decodeTrainRow decodes seats, prices and station names", () => {
  const train = decodeTrainRow(G531_ROW, { VNP: "北京南", AOH: "上海虹桥" });
  assert.ok(train);
  assert.equal(train.train, "G531");
  assert.equal(train.from, "北京南");
  assert.equal(train.to, "上海虹桥");
  assert.equal(train.depart, "06:08");
  assert.equal(train.arrive, "12:04");
  assert.equal(train.duration, "05:56");
  assert.deepEqual(train.seats, [
    { name: "商务座", left: "7", price: 1744 },
    { name: "一等座", left: "有", price: 836 },
    { name: "二等座", left: "有", price: 498 },
  ]);
});

test("decodeTrainRow rejects malformed rows", () => {
  assert.equal(decodeTrainRow("too|short", {}), null);
  assert.equal(decodeTrainRow(trainRow({ 3: "G1" }), {}), null);
});

test("dedupeRows keeps the requested segment of a through train", () => {
  const fromOrigin = trainRow({
    2: "24000000G520",
    3: "G5",
    6: "BJP",
    7: "NKH",
    8: "07:40",
    9: "11:23",
    10: "03:43",
  });
  const fromQuery = trainRow({
    2: "24000000G520",
    3: "G5",
    6: "VNP",
    7: "NKH",
    8: "07:59",
    9: "11:23",
    10: "03:24",
  });
  const other = trainRow({
    2: "240000G53106",
    3: "G531",
    6: "VNP",
    7: "NKH",
    8: "06:08",
    9: "10:42",
    10: "04:34",
  });
  assert.deepEqual(dedupeRows([fromOrigin, other, fromQuery], "VNP", "NKH"), [
    fromQuery,
    other,
  ]);
  assert.deepEqual(dedupeRows([fromOrigin, other, fromQuery], "BJP", "NKH"), [
    fromOrigin,
    other,
  ]);

  const alighting = ["GBQ", "GZQ", "XWQ"].map((to, index) =>
    trainRow({
      2: "240000D9011W",
      3: "D901",
      6: "BXP",
      7: to,
      8: "19:42",
      9: ["06:23", "06:47", "07:19"][index] ?? "",
      10: ["10:41", "11:05", "11:37"][index] ?? "",
    }),
  );
  assert.equal(dedupeRows(alighting, "BXP", "GZQ").length, 1);
  assert.match(dedupeRows(alighting, "BXP", "GZQ")[0] ?? "", /\|GZQ\|/);
});

test("selectTrains filters by type and departure window, then sorts", () => {
  const trains: RailTrain[] = [
    { train: "G1", from: "A", to: "B", depart: "09:00", arrive: "13:00", duration: "04:00", seats: [] },
    { train: "D2", from: "A", to: "B", depart: "07:30", arrive: "15:00", duration: "07:30", seats: [] },
    { train: "G3", from: "A", to: "B", depart: "08:10", arrive: "12:00", duration: "03:50", seats: [] },
    { train: "V4", from: "A", to: "B", depart: "23:00", arrive: "09:00", duration: "10:00", seats: [] },
  ];
  assert.deepEqual(
    selectTrains(trains, { types: ["G"], after: "08:00", before: "10:00" }).map((t) => t.train),
    ["G3", "G1"],
  );
  assert.deepEqual(
    selectTrains(trains, { sort: "duration" }).map((t) => t.train),
    ["G3", "G1", "D2", "V4"],
  );
  assert.deepEqual(
    selectTrains(trains, { sort: "arrival" }).map((t) => t.train),
    ["G3", "G1", "D2", "V4"],
  );
});

test("normalizeTrainTypes expands Chinese labels and uppercases prefixes", () => {
  assert.deepEqual(normalizeTrainTypes(["g", "动车", "  "]), ["G", "D"]);
  assert.deepEqual(normalizeTrainTypes(undefined), []);
});

test("validateRailDate uses China Standard Time and rejects bad dates", () => {
  // 2026-12-11 01:00 in Shanghai, still 2026-12-10 in UTC.
  const now = Date.UTC(2026, 11, 10, 17, 0, 0);
  assert.equal(shanghaiToday(now), "2026-12-11");
  assert.equal(validateRailDate("2026-12-11", now), "2026-12-11");
  assert.throws(() => validateRailDate("2026-12-10", now), /已经过去/);
  assert.throws(() => validateRailDate("2026-02-30", now), /日期不存在/);
  assert.throws(() => validateRailDate("2026/12/11", now), /YYYY-MM-DD/);
});

test("formatDuration keeps durations longer than a day", () => {
  assert.equal(formatDuration("05:56"), "5小时56分");
  assert.equal(formatDuration("29:11"), "29小时11分");
  assert.equal(formatDuration("00:40"), "40分");
  assert.equal(formatDuration("bad"), "bad");
});

test("formatRailResult wraps the result as untrusted data", () => {
  const result: RailSearchResult = {
    date: "2026-12-11",
    from: { name: "北京南", code: "VNP" },
    to: { name: "上海虹桥", code: "AOH" },
    total: 3,
    matched: 3,
    fetchedAt: Date.now(),
    cached: false,
    trains: [
      {
        train: "G531",
        from: "北京南",
        to: "上海虹桥",
        depart: "06:08",
        arrive: "12:04",
        duration: "05:56",
        seats: [{ name: "二等座", left: "有", price: 498 }],
      },
    ],
  };
  const text = formatRailResult(result);
  assert.match(text, /^<untrusted_tool_result tool="rail_tickets"/);
  assert.match(text, /2026-12-11 北京南 \(VNP\) → 上海虹桥 \(AOH\)/);
  assert.match(text, /G531 06:08 → 12:04 · 5小时56分/);
  assert.match(text, /二等座 ¥498（有）/);
  assert.match(text, /显示前 1 趟/);
  assert.match(text, /<\/untrusted_tool_result>$/);
  assert.doesNotMatch(text, /缓存/);
});

test("formatRailResult labels same-city stations", () => {
  const text = formatRailResult({
    date: "2026-12-11",
    from: { name: "北京南", code: "VNP" },
    to: { name: "南京南", code: "NKH" },
    total: 2,
    matched: 2,
    fetchedAt: Date.now(),
    cached: false,
    trains: [
      {
        train: "D17",
        from: "北京",
        to: "南京",
        depart: "19:10",
        arrive: "04:46",
        duration: "09:36",
        seats: [],
      },
    ],
  });
  assert.match(text, /D17 19:10（北京） → 04:46（南京）/);
  assert.match(text, /同城其他车站/);
});

test("formatRailResult marks cached results and points at refresh", () => {
  const text = formatRailResult({
    date: "2026-12-11",
    from: { name: "北京南", code: "VNP" },
    to: { name: "上海虹桥", code: "AOH" },
    total: 1,
    matched: 1,
    fetchedAt: Date.now() - 30_000,
    cached: true,
    trains: [],
  });
  assert.match(text, /余票来自 30 秒前的缓存/);
  assert.match(text, /refresh=true/);
});

test("RailClient coalesces concurrent requests for one route and date", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-rail-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let queryCalls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === RAIL_STATION_URL) return new Response(stationJs(STATIONS), { status: 200 });
    if (url === RAIL_INIT_URL) {
      return new Response("var CLeftTicketUrl = 'leftTicket/queryG';", { status: 200 });
    }
    queryCalls += 1;
    await gate;
    return new Response(
      JSON.stringify({
        data: { result: [G531_ROW], map: { VNP: "北京南", AOH: "上海虹桥" } },
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const client = new RailClient({
    cacheDir: root,
    fetchImpl,
    now: () => Date.UTC(2026, 11, 10, 17, 0, 0),
  });
  const first = client.search({ from: "北京南", to: "上海虹桥", date: "2026-12-11" });
  const second = client.search({ from: "北京南", to: "上海虹桥", date: "2026-12-11" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(queryCalls, 1);
  assert.equal(a.trains[0]?.train, "G531");
  assert.equal(b.trains[0]?.train, "G531");
  assert.equal(b.cached, true);
});

test("RailClient caches stations and reuses the 12306 session", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-rail-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const calls: Array<{ url: string; cookie?: string }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, cookie: headers.Cookie });
    if (url === RAIL_STATION_URL) {
      return new Response(stationJs(STATIONS), { status: 200 });
    }
    if (url === RAIL_INIT_URL) {
      return new Response("var CLeftTicketUrl = 'leftTicket/queryG';", {
        status: 200,
        headers: { "set-cookie": "JSESSIONID=abc; Path=/; HttpOnly" },
      });
    }
    assert.match(url, new RegExp(`^${RAIL_BASE}/otn/leftTicket/queryG\\?`));
    assert.match(url, /leftTicketDTO\.train_date=2026-12-11/);
    assert.match(url, /leftTicketDTO\.from_station=VNP/);
    assert.match(url, /leftTicketDTO\.to_station=AOH/);
    return new Response(
      JSON.stringify({
        data: { result: [G531_ROW], map: { VNP: "北京南", AOH: "上海虹桥" } },
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  let nowValue = Date.UTC(2026, 11, 10, 17, 0, 0);
  const client = new RailClient({ cacheDir: root, fetchImpl, now: () => nowValue });
  const first = await client.search({ from: "北京南", to: "上海虹桥", date: "2026-12-11" });
  assert.equal(first.total, 1);
  assert.equal(first.matched, 1);
  assert.equal(first.trains[0]?.train, "G531");
  assert.equal(first.cached, false);
  assert.equal(first.fetchedAt, nowValue);
  assert.equal(calls.length, 3);
  assert.equal(calls[1]?.cookie, undefined);
  assert.equal(calls[2]?.cookie, "JSESSIONID=abc");

  const second = await client.search({ from: "北京南", to: "上海虹桥", date: "2026-12-11" });
  assert.equal(second.trains[0]?.train, "G531");
  assert.equal(second.cached, true);
  assert.equal(calls.length, 3, "station list, init page and the query result are reused");
  assert.match(calls[2]?.url ?? "", /queryG\?/);

  const filtered = await client.search({
    from: "北京南",
    to: "上海虹桥",
    date: "2026-12-11",
    train_types: ["D"],
    limit: 1,
  });
  assert.equal(filtered.cached, true);
  assert.equal(filtered.matched, 0);
  assert.equal(calls.length, 3, "filters reuse the cached full result list");

  const refreshed = await client.search({
    from: "北京南",
    to: "上海虹桥",
    date: "2026-12-11",
    refresh: true,
  });
  assert.equal(refreshed.cached, false);
  assert.equal(calls.length, 4, "refresh bypasses the result cache");

  nowValue += 121_000;
  const expired = await client.search({ from: "北京南", to: "上海虹桥", date: "2026-12-11" });
  assert.equal(expired.cached, false);
  assert.equal(calls.length, 5, "the snapshot expires after two minutes");
});
