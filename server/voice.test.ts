import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { gzipSync } from "node:zlib";
import WebSocket, { WebSocketServer } from "ws";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-voice-"));
process.env.CHAT_AUTH_FILE = path.join(root, "auth.json");
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { parseSystemVoices } = await import("./voice-catalog.js");
const { listVoiceCatalog, saveVoiceKey, silentWav, synthesize, transcribe, validateStt, validateTts, VOICE_PRESETS } = await import("./voice.js");
const { parseVolcServerFrame, wavToPcm16kMono } = await import("./volc-asr.js");
const { iflytekAuthUrl } = await import("./iflytek-voice.js");

function volcServerFrame(payload: Record<string, unknown>): Buffer {
  const body = gzipSync(Buffer.from(JSON.stringify(payload)));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  return Buffer.concat([Buffer.from([0x11, 0x90, 0x11, 0x00]), size, body]);
}

async function startVolcServer(result: Record<string, unknown>) {
  const server = new WebSocketServer({ port: 0 });
  const headers: Record<string, string | string[] | undefined> = {};
  const frames: Buffer[] = [];
  let client: WebSocket | null = null;
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  server.on("connection", (socket, request) => {
    client = socket;
    Object.assign(headers, request.headers);
    socket.on("message", (data) => {
      const frame = Buffer.from(data);
      frames.push(frame);
      if ((frame[1] & 0x0f) === 0x02) socket.send(volcServerFrame(result));
    });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    port: address.port,
    headers,
    frames,
    close: () => new Promise<void>((resolve) => {
      client?.close();
      server.close(() => resolve());
    }),
  };
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function mockFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return calls;
}

test("every preset offers models for the directions it claims", () => {
  for (const preset of VOICE_PRESETS) {
    if (preset.kinds.includes("stt")) assert.ok(preset.stt, preset.id);
    if (preset.kinds.includes("tts")) assert.ok(preset.tts, preset.id);
    if (!preset.custom && !preset.keyless) assert.ok(preset.baseUrl, preset.id);
  }
});

test("STT settings are validated and normalized", () => {
  assert.deepEqual(
    validateStt({ preset: "openai", model: " whisper-1 ", language: "zh", baseUrl: "https://api.openai.com/v1/" }),
    { preset: "openai", model: "whisper-1", language: "zh" },
  );
  assert.throws(() => validateStt({ preset: "nope", model: "m" }), /厂商/);
  assert.throws(() => validateStt({ preset: "openai" }), /模型/);
  assert.throws(() => validateStt({ preset: "openai", model: "m", language: "Chinese" }), /ISO/);
  assert.throws(() => validateStt({ preset: "custom", model: "m" }), /Base URL/);
  assert.deepEqual(
    validateStt({ preset: "custom", model: "m", baseUrl: "http://localhost:9000/v1", allowNoKey: true }),
    { preset: "custom", model: "m", baseUrl: "http://localhost:9000/v1", allowNoKey: true },
  );
});

test("Volc settings default the resource id and only accept ws endpoints", () => {
  assert.deepEqual(validateStt({ preset: "volc", model: "bigmodel" }), {
    preset: "volc",
    model: "bigmodel",
    resourceId: "volc.seedasr.sauc.duration",
  });
  assert.deepEqual(
    validateStt({ preset: "volc", model: "bigmodel", baseUrl: "ws://127.0.0.1:9/asr", resourceId: "custom.resource", language: "yue" }),
    { preset: "volc", model: "bigmodel", baseUrl: "ws://127.0.0.1:9/asr", language: "yue", resourceId: "custom.resource" },
  );
  assert.throws(() => validateStt({ preset: "volc", model: "bigmodel", baseUrl: "https://example.com/asr" }), /ws/);
  assert.throws(() => validateTts({ preset: "groq", model: "x", voice: "y" }), /不提供语音合成/);
});

test("Volc transcription speaks the SAUC websocket protocol", async () => {
  const server = await startVolcServer({ result: { text: "火山你好" }, is_last_package: true });
  try {
    const text = await transcribe(silentWav(0.2), "audio/wav", {
      config: {
        preset: "volc",
        model: "bigmodel",
        language: "zh",
        baseUrl: `ws://127.0.0.1:${server.port}/asr`,
      },
      apiKey: "volc-key",
    });
    assert.equal(text, "火山你好");
    assert.equal(server.headers["x-api-key"], "volc-key");
    assert.equal(server.headers["x-api-resource-id"], "volc.seedasr.sauc.duration");
    assert.equal(server.headers["x-api-sequence"], "-1");
    assert.ok(server.headers["x-api-request-id"]);
    assert.ok(server.headers["x-api-connect-id"]);
    assert.ok(server.frames.length >= 2);
    const full = parseVolcServerFrame(server.frames[0]);
    const request = full.payload.request as { model_name?: string };
    const audio = full.payload.audio as { rate?: number; language?: string };
    assert.equal(request.model_name, "bigmodel");
    assert.equal(audio.rate, 16_000);
    assert.equal(audio.language, "zh-CN");
  } finally {
    await server.close();
  }
});

test("Volc error frames become readable errors", async () => {
  const server = await startVolcServer({ error: "bad key" });
  try {
    await assert.rejects(
      transcribe(silentWav(0.1), "audio/wav", {
        config: { preset: "volc", model: "bigmodel", baseUrl: `ws://127.0.0.1:${server.port}/asr` },
        apiKey: "k",
      }),
      /火山语音识别失败：bad key/,
    );
  } finally {
    await server.close();
  }
});

test("Volc transcription needs a key before connecting", async () => {
  const previous = process.env.VOLC_ASR_API_KEY;
  delete process.env.VOLC_ASR_API_KEY;
  try {
    await assert.rejects(
      transcribe(silentWav(0.1), "audio/wav", { config: { preset: "volc", model: "bigmodel" } }),
      /缺少 API Key/,
    );
  } finally {
    if (previous !== undefined) process.env.VOLC_ASR_API_KEY = previous;
  }
});

test("Volc WAV conversion resamples to 16 kHz mono PCM", () => {
  assert.equal(wavToPcm16kMono(silentWav(0.1, 8_000)).length, 3_200);
});

test("TTS settings need a voice, a sane speed, and a vendor that synthesizes", () => {
  assert.deepEqual(validateTts({ preset: "openai", model: "tts-1", voice: "nova", speed: 1 }), {
    preset: "openai", model: "tts-1", voice: "nova",
  });
  assert.equal(validateTts({ preset: "openai", model: "tts-1", voice: "nova", speed: "1.256" }).speed, 1.26);
  assert.throws(() => validateTts({ preset: "openai", model: "tts-1" }), /音色/);
  assert.throws(() => validateTts({ preset: "openai", model: "tts-1", voice: "nova", speed: 3 }), /语速/);
  assert.throws(() => validateTts({ preset: "groq", model: "x", voice: "y" }), /不提供语音合成/);
});

test("system TTS is keyless and returns a WAV", { skip: process.platform !== "darwin" }, async () => {
  const preset = VOICE_PRESETS.find((item) => item.id === "system");
  assert.ok(preset?.keyless);
  assert.deepEqual(validateTts({ preset: "system", model: "say", voice: "Tingting" }), {
    preset: "system",
    model: "say",
    voice: "Tingting",
  });
  const result = await synthesize("你好", {
    config: { preset: "system", model: "say", voice: "default" },
  });
  assert.equal(result.mimeType, "audio/wav");
  assert.equal(result.audio.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(result.audio.subarray(8, 12).toString("ascii"), "WAVE");
});

test("transcription posts multipart audio with the model, language and key", async () => {
  const calls = mockFetch(() => Response.json({ text: " 你好 " }));
  const text = await transcribe(silentWav(0.1), "audio/wav", {
    config: { preset: "openai", model: "whisper-1", language: "zh" },
    apiKey: "sk-test",
  });
  assert.equal(text, "你好");
  assert.equal(calls[0].url, "https://api.openai.com/v1/audio/transcriptions");
  assert.deepEqual(calls[0].init.headers, { Authorization: "Bearer sk-test" });
  const form = calls[0].init.body as FormData;
  assert.equal(form.get("model"), "whisper-1");
  assert.equal(form.get("language"), "zh");
  assert.equal((form.get("file") as File).name, "speech.wav");
});

test("plain-text transcription responses are accepted", async () => {
  mockFetch(() => new Response("hello there", { headers: { "content-type": "text/plain" } }));
  const text = await transcribe(silentWav(0.1), "audio/wav", {
    config: { preset: "custom", baseUrl: "http://127.0.0.1:9/v1", model: "m", allowNoKey: true },
  });
  assert.equal(text, "hello there");
});

test("vendor errors become readable messages", async () => {
  mockFetch(() => Response.json({ error: { message: "Incorrect API key" } }, { status: 401 }));
  await assert.rejects(
    transcribe(silentWav(0.1), "audio/wav", { config: { preset: "openai", model: "whisper-1" }, apiKey: "bad" }),
    /Key 无效或没有权限（Incorrect API key）/,
  );
});

test("a missing key is reported before any request", async () => {
  const calls = mockFetch(() => Response.json({}));
  const previous = process.env.SILICONFLOW_API_KEY;
  delete process.env.SILICONFLOW_API_KEY;
  try {
    await assert.rejects(
      transcribe(silentWav(0.1), "audio/wav", { config: { preset: "siliconflow", model: "FunAudioLLM/SenseVoiceSmall" } }),
      /缺少 API Key/,
    );
  } finally {
    if (previous !== undefined) process.env.SILICONFLOW_API_KEY = previous;
  }
  assert.equal(calls.length, 0);
});

test("synthesis sends JSON and returns the audio bytes", async () => {
  const calls = mockFetch(() => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } }));
  const result = await synthesize("  你好  ", {
    config: { preset: "siliconflow", model: "FunAudioLLM/CosyVoice2-0.5B", voice: "FunAudioLLM/CosyVoice2-0.5B:alex", speed: 1.2 },
    apiKey: "sk-sf",
  });
  assert.deepEqual([...result.audio], [1, 2, 3]);
  assert.equal(result.mimeType, "audio/mpeg");
  assert.equal(calls[0].url, "https://api.siliconflow.cn/v1/audio/speech");
  assert.deepEqual(JSON.parse(calls[0].init.body as string), {
    model: "FunAudioLLM/CosyVoice2-0.5B",
    input: "你好",
    voice: "FunAudioLLM/CosyVoice2-0.5B:alex",
    response_format: "mp3",
    speed: 1.2,
  });
});

test("a JSON body where audio was expected is an error", async () => {
  mockFetch(() => Response.json({ ok: true }));
  await assert.rejects(
    synthesize("hi", { config: { preset: "openai", model: "tts-1", voice: "nova" }, apiKey: "k" }),
    /没有返回音频/,
  );
});

test("Volc TTS streams JSONL and concatenates audio chunks", async () => {
  const calls = mockFetch(() => new Response([
    JSON.stringify({ event: "ready" }),
    JSON.stringify({ event: "audio", audio: Buffer.from([1, 2]).toString("base64") }),
    JSON.stringify({ event: "audio", audio: Buffer.from([3]).toString("base64") }),
    JSON.stringify({ event: "final" }),
  ].join("\n"), { headers: { "content-type": "text/plain" } }));
  const result = await synthesize("你好", {
    config: { preset: "volc", model: "doubao-seed-tts-3.0", voice: "multi_female_tuanzi_v3_uranus_bigtts", speed: 1.2 },
    apiKey: "volc-key",
  });
  assert.deepEqual([...result.audio], [1, 2, 3]);
  assert.equal(result.mimeType, "audio/mpeg");
  assert.equal(calls[0].url, "https://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming");
  assert.equal((calls[0].init.headers as Record<string, string>)["X-Api-Key"], "volc-key");
  const body = JSON.parse(calls[0].init.body as string);
  assert.equal(body.model_id, "doubao-seed-tts-3.0");
  assert.deepEqual(body.voice_settings, { speed: 1.2 });
});

test("Aliyun ASR sends audio as an input_audio data URI", async () => {
  const calls = mockFetch(() => Response.json({ choices: [{ message: { content: " 阿里你好 " } }] }));
  const text = await transcribe(silentWav(0.1), "audio/wav", {
    config: { preset: "aliyun", model: "qwen3-asr-flash", language: "zh" },
    credentials: { apiKey: "sk-ali", workspaceId: "ws-123" },
  });
  assert.equal(text, "阿里你好");
  assert.equal(calls[0].url, "https://ws-123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions");
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, "Bearer sk-ali");
  const body = JSON.parse(calls[0].init.body as string);
  assert.equal(body.model, "qwen3-asr-flash");
  assert.equal(body.asr_options.language, "zh");
  assert.match(body.messages[0].content[0].input_audio.data, /^data:audio\/wav;base64,/);
});

test("Aliyun TTS downloads the temporary audio URL", async () => {
  const calls = mockFetch((url) => {
    if (url.endsWith("/SpeechSynthesizer")) {
      return Response.json({ output: { audio: { url: "https://tmp.example/audio.mp3" } } });
    }
    return new Response(new Uint8Array([9, 8, 7]), { headers: { "content-type": "audio/mpeg" } });
  });
  const result = await synthesize("你好", {
    config: { preset: "aliyun", model: "cosyvoice-v3-flash", voice: "longanyang", speed: 1.1 },
    credentials: { apiKey: "sk-ali" },
  });
  assert.deepEqual([...result.audio], [9, 8, 7]);
  assert.equal(result.mimeType, "audio/mpeg");
  assert.equal(calls[0].url, "https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer");
  const body = JSON.parse(calls[0].init.body as string);
  assert.equal(body.input.voice, "longanyang");
  assert.equal(body.input.rate, 1.1);
  assert.equal(calls[1].url, "https://tmp.example/audio.mp3");
});

test("Tencent ASR signs the TC3 request and sends base64 audio", async () => {
  const calls = mockFetch(() => Response.json({ Response: { Result: "腾讯你好" } }));
  const audio = silentWav(0.1);
  const text = await transcribe(audio, "audio/wav", {
    config: { preset: "tencent", model: "16k_zh" },
    credentials: { secretId: "tc-id", secretKey: "tc-key" },
  });
  assert.equal(text, "腾讯你好");
  assert.equal(calls[0].url, "https://asr.tencentcloudapi.com");
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers["X-TC-Action"], "SentenceRecognition");
  assert.equal(headers["X-TC-Version"], "2019-06-14");
  assert.match(headers.Authorization, /^TC3-HMAC-SHA256 Credential=tc-id\/\d{4}-\d{2}-\d{2}\/asr\/tc3_request/);
  const body = JSON.parse(calls[0].init.body as string);
  assert.equal(body.EngSerViceType, "16k_zh");
  assert.equal(body.SourceType, 1);
  assert.equal(body.VoiceFormat, "wav");
  assert.equal(body.DataLen, audio.length);
  assert.equal(Buffer.from(body.Data, "base64").length, audio.length);
});

test("Tencent TTS posts TextToVoice and decodes base64 audio", async () => {
  const audio = Buffer.from([7, 8, 9]);
  const calls = mockFetch(() => Response.json({ Response: { Audio: audio.toString("base64") } }));
  const result = await synthesize("你好", {
    config: { preset: "tencent", model: "text-to-voice", voice: "1001", speed: 1.5 },
    credentials: { secretId: "tc-id", secretKey: "tc-key" },
  });
  assert.deepEqual([...result.audio], [7, 8, 9]);
  assert.equal(result.mimeType, "audio/mpeg");
  assert.equal(calls[0].url, "https://tts.tencentcloudapi.com");
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers["X-TC-Action"], "TextToVoice");
  assert.equal(headers["X-TC-Version"], "2019-08-23");
  const body = JSON.parse(calls[0].init.body as string);
  assert.equal(body.VoiceType, 1001);
  assert.equal(body.Codec, "mp3");
  assert.equal(body.Speed, 2);
});

test("Baidu ASR exchanges a token and posts base64 audio", async () => {
  const calls = mockFetch((url) => {
    if (url.includes("/oauth/2.0/token")) return Response.json({ access_token: "baidu-asr-token", expires_in: 3600 });
    return Response.json({ err_no: 0, result: ["百度你好"] });
  });
  const audio = silentWav(0.1);
  const text = await transcribe(audio, "audio/wav", {
    config: { preset: "baidu", model: "1537" },
    credentials: { apiKey: "baidu-asr-key", secretKey: "baidu-asr-secret" },
  });
  assert.equal(text, "百度你好");
  assert.equal(calls[0].url, "https://aip.baidubce.com/oauth/2.0/token?grant_type=client_credentials&client_id=baidu-asr-key&client_secret=baidu-asr-secret");
  assert.equal(calls[1].url, "https://vop.baidu.com/server_api");
  const body = JSON.parse(calls[1].init.body as string);
  assert.equal(body.token, "baidu-asr-token");
  assert.equal(body.dev_pid, 1537);
  assert.equal(body.format, "wav");
  assert.equal(body.len, audio.length);
  assert.equal(Buffer.from(body.speech, "base64").length, audio.length);
});

test("Baidu TTS sends form fields and returns audio bytes", async () => {
  const calls = mockFetch((url) => {
    if (url.includes("/oauth/2.0/token")) return Response.json({ access_token: "baidu-tts-token", expires_in: 3600 });
    return new Response(new Uint8Array([4, 5, 6]), { headers: { "content-type": "audio/mp3" } });
  });
  const result = await synthesize("你好", {
    config: { preset: "baidu", model: "baidu-tts", voice: "0", speed: 1.2 },
    credentials: { apiKey: "baidu-tts-key", secretKey: "baidu-tts-secret" },
  });
  assert.deepEqual([...result.audio], [4, 5, 6]);
  assert.equal(result.mimeType, "audio/mpeg");
  assert.equal(calls[1].url, "https://tsn.baidu.com/text2audio");
  const params = new URLSearchParams(calls[1].init.body as string);
  assert.equal(params.get("per"), "0");
  assert.equal(params.get("spd"), "6");
  assert.equal(params.get("aue"), "3");
  assert.equal(params.get("tok"), "baidu-tts-token");
});

test("iFlytek auth URL carries the signed authorization", () => {
  const url = iflytekAuthUrl({
    host: "iat-api.xfyun.cn",
    path: "/v2/iat",
    apiKey: "iflytek-key",
    apiSecret: "iflytek-secret",
    date: "Thu, 01 Jan 2026 00:00:00 GMT",
  });
  const parsed = new URL(url);
  assert.equal(parsed.protocol, "wss:");
  assert.equal(parsed.host, "iat-api.xfyun.cn");
  assert.equal(parsed.pathname, "/v2/iat");
  assert.equal(parsed.searchParams.get("host"), "iat-api.xfyun.cn");
  assert.equal(parsed.searchParams.get("date"), "Thu, 01 Jan 2026 00:00:00 GMT");
  assert.ok(parsed.searchParams.get("authorization"));
});

test("iFlytek ASR streams PCM frames and concatenates results", async () => {
  const server = new WebSocketServer({ port: 0 });
  const frames: Record<string, any>[] = [];
  let client: WebSocket | null = null;
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  server.on("connection", (socket) => {
    client = socket;
    socket.on("message", (data) => {
      const frame = JSON.parse(Buffer.from(data).toString("utf8")) as Record<string, any>;
      frames.push(frame);
      if (frame.data?.status === 2) {
        socket.send(JSON.stringify({
          code: 0,
          data: { status: 2, result: { ws: [{ cw: [{ w: "讯飞" }, { w: "你好" }] }] } },
        }));
      }
    });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const text = await transcribe(silentWav(0.2), "audio/wav", {
      config: { preset: "iflytek", model: "iat", language: "zh", baseUrl: `ws://127.0.0.1:${address.port}/asr` },
      credentials: { appId: "iflytek-app", apiKey: "iflytek-key", apiSecret: "iflytek-secret" },
    });
    assert.equal(text, "讯飞你好");
    assert.equal(frames[0].common.app_id, "iflytek-app");
    assert.equal(frames[0].business.language, "zh_cn");
    assert.equal(frames[0].business.accent, "mandarin");
    assert.equal(frames[0].data.status, 0);
    assert.equal(frames[0].data.encoding, "raw");
    assert.equal(frames[frames.length - 1].data.status, 2);
  } finally {
    (client as WebSocket | null)?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("iFlytek TTS concatenates base64 audio chunks", async () => {
  const server = new WebSocketServer({ port: 0 });
  let client: WebSocket | null = null;
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  server.on("connection", (socket) => {
    client = socket;
    socket.on("message", (data) => {
      const frame = JSON.parse(Buffer.from(data).toString("utf8")) as Record<string, any>;
      assert.equal(frame.common.app_id, "iflytek-app");
      assert.equal(frame.business.aue, "lame");
      assert.equal(frame.business.vcn, "xiaoyan");
      socket.send(JSON.stringify({ code: 0, data: { audio: Buffer.from([1, 2]).toString("base64"), status: 1 } }));
      socket.send(JSON.stringify({ code: 0, data: { audio: Buffer.from([3]).toString("base64"), status: 2 } }));
    });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const result = await synthesize("你好", {
      config: { preset: "iflytek", model: "tts", voice: "xiaoyan", baseUrl: `ws://127.0.0.1:${address.port}/tts` },
      credentials: { appId: "iflytek-app", apiKey: "iflytek-key", apiSecret: "iflytek-secret" },
    });
    assert.deepEqual([...result.audio], [1, 2, 3]);
    assert.equal(result.mimeType, "audio/mpeg");
  } finally {
    (client as WebSocket | null)?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("MiniMax TTS decodes the hex audio payload", async () => {
  const calls = mockFetch(() => Response.json({
    data: { audio: Buffer.from([1, 2, 3]).toString("hex") },
    base_resp: { status_code: 0, status_msg: "success" },
  }));
  const result = await synthesize("你好", {
    config: { preset: "minimax", model: "speech-02-hd", voice: "female-shaonv", speed: 1.1 },
    credentials: { apiKey: "mm-key", groupId: "g-1" },
  });
  assert.deepEqual([...result.audio], [1, 2, 3]);
  assert.equal(result.mimeType, "audio/mpeg");
  assert.equal(calls[0].url, "https://api.minimaxi.com/v1/t2a_v2?GroupId=g-1");
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, "Bearer mm-key");
  const body = JSON.parse(calls[0].init.body as string);
  assert.equal(body.model, "speech-02-hd");
  assert.equal(body.voice_setting.voice_id, "female-shaonv");
  assert.equal(body.output_format, "hex");
});

test("the silent probe is a valid 16 kHz mono WAV", () => {
  const wav = silentWav(1);
  assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(wav.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(wav.readUInt32LE(24), 16_000);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.length, 44 + 32_000);
});

test("speech catalogs separate directions, reject unrelated chat models and deduplicate", async () => {
  const calls = mockFetch(() => Response.json({ data: [
    { id: "chat" }, { id: "whisper-1" }, { id: "gpt-4o-transcribe" }, { id: "gpt-4o-transcribe-diarize" },
    { id: "tts-1" }, { id: "gpt-4o-mini-tts" }, { id: "tts-1" }, { id: "realtime" }, null,
  ] }));
  const input = { preset: "openai", apiKey: "test-input" };
  assert.deepEqual((await listVoiceCatalog("stt", input)).models, ["whisper-1", "gpt-4o-transcribe"]);
  assert.deepEqual((await listVoiceCatalog("tts", input)).models, ["tts-1", "gpt-4o-mini-tts"]);
  assert.equal(calls[0].url, "https://api.openai.com/v1/models");
  assert.equal(new Headers(calls[0].init.headers).get("Authorization"), "Bearer test-input");
  assert.equal(calls[0].init.redirect, "error");
});

test("SiliconFlow scopes uploaded voices to the model and tolerates partial catalog failure", async () => {
  let unavailable = false;
  const calls = mockFetch(url => url.endsWith("/audio/voice/list")
    ? unavailable ? new Response("not enabled", { status: 403 }) : Response.json({ results: [
      { model: "org/CosyVoice", uri: "speech:demo", customName: "Demo", text: "not for display" },
    ] })
    : Response.json({ data: [{ id: "org/CosyVoice" }, { id: "org/SenseVoice" }] }));
  const input = { preset: "siliconflow", apiKey: "test-input" };
  assert.deepEqual(await listVoiceCatalog("tts", input), {
    models: ["org/CosyVoice"], voices: [{ id: "speech:demo", label: "Demo · 自定义", models: ["org/CosyVoice"] }],
  });
  assert.match(calls[0].url, /models\?type=audio$/);
  unavailable = true;
  const partial = await listVoiceCatalog("tts", input);
  assert.deepEqual(partial.models, ["org/CosyVoice"]);
  assert.match(partial.warning!, /音色/);
  assert.deepEqual((await listVoiceCatalog("stt", input)).models, ["org/SenseVoice"]);
  assert.equal(calls.length, 5);
});

test("MiniMax queries speech voices without making a synthesis request", async () => {
  const calls = mockFetch(() => Response.json({ system_voice: [{ voice_id: "s", voice_name: "Voice" }],
    voice_cloning: [{ voice_id: "c" }], voice_generation: [{ voice_id: "g" }], music_voice: [{ voice_id: "m" }] }));
  const result = await listVoiceCatalog("tts", { preset: "minimax", apiKey: "test-input" });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v1\/get_voice$/);
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { voice_type: "all" });
  assert.deepEqual(result.voices.map(v => v.id), ["s", "c", "g"]);
});

test("catalog uses a saved key only at a trusted endpoint and sends no key for keyless services", async () => {
  const calls = mockFetch(() => Response.json({ data: [{ id: "whisper-test" }] }));
  await saveVoiceKey("groq", "stored-for-test");
  await listVoiceCatalog("stt", { preset: "groq" });
  assert.equal(new Headers(calls[0].init.headers).get("Authorization"), "Bearer stored-for-test");
  const baseUrl = "https://example.com/v1";
  await assert.rejects(listVoiceCatalog("stt", { preset: "groq", baseUrl }), /重新填写/);
  await assert.rejects(listVoiceCatalog("tts", { preset: "groq" }), /不提供/);
  await assert.rejects(listVoiceCatalog("stt", { preset: "volc" }), /内置/);
  await listVoiceCatalog("stt", { preset: "custom", baseUrl, allowNoKey: true, apiKey: "ignored" });
  assert.equal(calls.length, 2);
  assert.equal(new Headers(calls[1].init.headers).has("Authorization"), false);
});

test("catalog warnings do not copy upstream errors or secrets", async () => {
  for (const response of [new Response("private text", { status: 401 }), new Response("private text"), Response.json({ data: [] })]) {
    mockFetch(() => response);
    const result = await listVoiceCatalog("stt", { preset: "openai", apiKey: "private text" });
    assert.ok(result.warning);
    assert.doesNotMatch(JSON.stringify(result), /private text/);
  }
});

test("macOS voice names with spaces, parentheses and accents stay usable by say", () => {
  const voices = parseSystemVoices("Eddy (中文（台湾）)    zh_TW # sample\nAmélie  fr_CA # sample\ninvalid");
  assert.deepEqual(voices.map(v => v.id), ["Eddy (中文（台湾）)", "Amélie"]);
});
