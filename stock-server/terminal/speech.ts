/**
 * Offline speech-to-text for the web composer.
 *
 * The browser records a short WAV clip and POSTs it to this local backend.
 * Recognition runs in-process in Bun via `sherpa-onnx-node` (SenseVoice-Small
 * ONNX model); the model is NOT loaded in the browser and Python is not
 * involved.  Models are gitignored and downloaded on first transcription
 * (with progress exposed through `GET /speech/status`).
 */

import { createWriteStream, existsSync, statSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const stockRoot = join(import.meta.dir, '..');
const repoRoot = join(stockRoot, '..');
const senseVoiceDefaultModel = join(
  stockRoot,
  'models',
  'sense-voice-zh-en-ja-ko-yue-2024-07-17',
);
const senseVoiceBaseUrl =
  'https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main';
const senseVoiceFiles: Array<{ name: string; url: string }> = [
  { name: 'model.int8.onnx', url: `${senseVoiceBaseUrl}/model.int8.onnx` },
  { name: 'tokens.txt', url: `${senseVoiceBaseUrl}/tokens.txt` },
];

/** 16 kHz mono 16-bit WAV of 60 s is about 1.9 MB. */
export const MAX_SPEECH_AUDIO_BYTES = 12 * 1024 * 1024;

const require = createRequire(import.meta.url);

export type SpeechEngine = 'sensevoice';

export interface SpeechProgress {
  downloaded_bytes: number;
  total_bytes: number;
  percent: number;
}

export interface SpeechStatus {
  available: boolean;
  /** True once the model files exist locally; false triggers auto-download. */
  ready: boolean;
  engine: SpeechEngine;
  model: string;
  detail: string;
  needs_download: boolean;
  downloading: boolean;
  progress?: SpeechProgress;
}

export class SpeechError extends Error {
  constructor(
    message: string,
    readonly unavailable = false,
  ) {
    super(message);
    this.name = 'SpeechError';
  }
}

function resolveModelDir(): string {
  const configured = process.env.INVEST_SPEECH_MODEL?.trim();
  if (!configured) return senseVoiceDefaultModel;
  return resolve(repoRoot, configured);
}

interface SenseVoiceFiles {
  model: string;
  tokens: string;
}

function findSenseVoiceFiles(modelDir: string): SenseVoiceFiles | null {
  const tokens = join(modelDir, 'tokens.txt');
  if (!existsSync(tokens)) return null;
  for (const name of ['model.int8.onnx', 'model.onnx']) {
    const model = join(modelDir, name);
    if (existsSync(model)) return { model, tokens };
  }
  return null;
}

function sherpaInstalled(): boolean {
  try {
    require.resolve('sherpa-onnx-node');
    return true;
  } catch {
    return false;
  }
}

// --- Model download (first use) -------------------------------------------

interface ModelDownloadState {
  modelDir: string;
  files: Map<string, { downloaded: number; total: number }>;
  promise: Promise<void>;
}

let downloadState: ModelDownloadState | undefined;

function currentDownload(modelDir: string): {
  downloading: boolean;
  progress?: SpeechProgress;
} {
  const state = downloadState;
  if (!state || state.modelDir !== modelDir) return { downloading: false };
  let downloaded = 0;
  let total = 0;
  for (const file of state.files.values()) {
    downloaded += file.downloaded;
    total += file.total;
  }
  if (!total) return { downloading: true };
  const percent = Math.max(
    0,
    Math.min(100, Math.round((downloaded / total) * 100)),
  );
  return {
    downloading: true,
    progress: {
      downloaded_bytes: downloaded,
      total_bytes: total,
      percent,
    },
  };
}

async function writeStreamChunk(
  stream: ReturnType<typeof createWriteStream>,
  chunk: Uint8Array,
): Promise<void> {
  if (stream.write(chunk)) return;
  await new Promise<void>((resolveDrain, rejectDrain) => {
    const onDrain = (): void => {
      stream.off('error', onError);
      resolveDrain();
    };
    const onError = (error: Error): void => {
      stream.off('drain', onDrain);
      rejectDrain(error);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
  });
}

async function downloadFile(
  url: string,
  destination: string,
  state: ModelDownloadState,
  name: string,
  allowRetry = true,
): Promise<void> {
  const part = `${destination}.part`;
  let existing = 0;
  try {
    existing = statSync(part).size;
  } catch {
    // No partial download.
  }

  const headers: Record<string, string> = {
    'User-Agent': 'StockAssistant/setup-speech',
  };
  if (existing > 0) headers['Range'] = `bytes=${existing}-`;

  let response: Response;
  try {
    response = await fetch(url, { headers, redirect: 'follow' });
  } catch (error) {
    throw new SpeechError(
      `下载离线语音模型失败：${error instanceof Error ? error.message : String(error)}`,
      true,
    );
  }

  if (response.status === 416 && allowRetry) {
    await rm(part, { force: true }).catch(() => undefined);
    return downloadFile(url, destination, state, name, false);
  }
  if (!response.ok || !response.body) {
    throw new SpeechError(
      `下载离线语音模型失败：HTTP ${response.status}`,
      true,
    );
  }

  const append = response.status === 206 && existing > 0;
  if (!append) await rm(part, { force: true }).catch(() => undefined);

  let done = append ? existing : 0;
  const contentLength = Number(response.headers.get('content-length')) || 0;
  const total = contentLength > 0 ? done + contentLength : 0;
  state.files.set(name, { downloaded: done, total });
  let lastReported = done;

  const output = createWriteStream(part, { flags: append ? 'a' : 'w' });
  try {
    const reader = response.body.getReader();
    while (true) {
      const { done: finished, value } = await reader.read();
      if (finished) break;
      if (!value || value.byteLength === 0) continue;
      await writeStreamChunk(output, value);
      done += value.byteLength;
      if (done - lastReported >= 1024 * 1024 || (total > 0 && done >= total)) {
        lastReported = done;
        state.files.set(name, { downloaded: done, total });
      }
    }
    await new Promise<void>((resolveEnd, rejectEnd) => {
      output.once('error', rejectEnd);
      output.end(resolveEnd);
    });
  } catch (error) {
    output.destroy();
    throw new SpeechError(
      `下载离线语音模型失败：${error instanceof Error ? error.message : String(error)}`,
      true,
    );
  }

  if (total > 0 && done !== total) {
    throw new SpeechError(
      `下载离线语音模型失败：${name} 文件不完整（${done}/${total}）`,
      true,
    );
  }
  state.files.set(name, { downloaded: done, total: total || done });
  await rename(part, destination);
}

async function runModelDownload(state: ModelDownloadState): Promise<void> {
  await mkdir(state.modelDir, { recursive: true });
  for (const file of senseVoiceFiles) {
    const destination = join(state.modelDir, file.name);
    if (existsSync(destination) && statSync(destination).size > 0) continue;
    await downloadFile(file.url, destination, state, file.name);
  }
}

function ensureModelDownload(
  modelDir: string,
): Promise<void> {
  if (findSenseVoiceFiles(modelDir)) return Promise.resolve();
  const active = downloadState;
  if (active && active.modelDir === modelDir) return active.promise;
  const state: ModelDownloadState = {
    modelDir,
    files: new Map(),
    promise: Promise.resolve(),
  };
  downloadState = state;
  state.promise = runModelDownload(state).finally(() => {
    if (downloadState === state) downloadState = undefined;
  });
  return state.promise;
}

async function ensureModelReady(modelDir: string): Promise<void> {
  if (findSenseVoiceFiles(modelDir)) return;
  await ensureModelDownload(modelDir);
  if (!findSenseVoiceFiles(modelDir)) {
    throw new SpeechError('模型下载完成后未找到模型文件，请重试', true);
  }
}

// --- Status ---------------------------------------------------------------

function resolveSpeech(): SpeechStatus {
  const modelDir = resolveModelDir();
  if (!sherpaInstalled()) {
    return {
      available: false,
      ready: false,
      engine: 'sensevoice',
      model: modelDir,
      detail:
        '未安装 sherpa-onnx-node，请在 stock-server 目录运行 bun install',
      needs_download: false,
      downloading: false,
    };
  }
  const ready = findSenseVoiceFiles(modelDir) !== null;
  const { downloading, progress } = currentDownload(modelDir);
  const detail = ready
    ? '离线语音识别可用（SenseVoice-Small，Bun 进程内 ONNX 推理）'
    : downloading
      ? '正在下载离线语音模型（SenseVoice）…'
      : '首次使用会自动下载 SenseVoice 模型（约 240 MB，仅需一次）';
  return {
    available: true,
    ready,
    engine: 'sensevoice',
    model: modelDir,
    detail,
    needs_download: !ready,
    downloading,
    ...(progress ? { progress } : {}),
  };
}

export async function speechStatus(): Promise<SpeechStatus> {
  return resolveSpeech();
}

// --- SenseVoice (sherpa-onnx-node) ----------------------------------------

interface WaveInput {
  samples: Float32Array;
  sampleRate: number;
}

interface OfflineStreamLike {
  acceptWaveform(input: WaveInput): void;
}

interface OfflineRecognizerLike {
  createStream(): OfflineStreamLike;
  decode(stream: OfflineStreamLike): void;
  decodeAsync?(stream: OfflineStreamLike): Promise<unknown>;
  getResult(stream: OfflineStreamLike): { text?: string };
}

type SherpaModule = {
  OfflineRecognizer: {
    new (config: unknown): OfflineRecognizerLike;
    createAsync?(config: unknown): Promise<OfflineRecognizerLike>;
  };
};

let sherpaModule: SherpaModule | undefined;

function loadSherpa(): SherpaModule {
  if (!sherpaModule) {
    sherpaModule = require('sherpa-onnx-node') as SherpaModule;
  }
  return sherpaModule;
}

let recognizerPromise: Promise<OfflineRecognizerLike> | undefined;
let recognizerKey = '';

async function createRecognizer(
  files: SenseVoiceFiles,
): Promise<OfflineRecognizerLike> {
  const sherpa = loadSherpa();
  const language = process.env.INVEST_SPEECH_LANGUAGE?.trim() || 'auto';
  const config = {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      senseVoice: {
        model: files.model,
        language,
        useInverseTextNormalization: 1,
      },
      tokens: files.tokens,
      numThreads: 2,
      provider: 'cpu',
      debug: 0,
    },
  };
  const Recognizer = sherpa.OfflineRecognizer;
  if (typeof Recognizer.createAsync === 'function') {
    return Recognizer.createAsync(config);
  }
  return new Recognizer(config);
}

async function getRecognizer(
  files: SenseVoiceFiles,
): Promise<OfflineRecognizerLike> {
  const key = `${files.model}|${files.tokens}`;
  if (recognizerPromise && recognizerKey === key) return recognizerPromise;
  recognizerKey = key;
  const created = createRecognizer(files);
  let promise: Promise<OfflineRecognizerLike>;
  promise = created.catch((error: unknown) => {
    if (recognizerPromise === promise) recognizerPromise = undefined;
    throw new SpeechError(
      `加载 SenseVoice 模型失败：${error instanceof Error ? error.message : String(error)}`,
      true,
    );
  });
  recognizerPromise = promise;
  return promise;
}

/** Extracts mono 16-bit PCM samples from a RIFF/WAVE buffer. */
function parseWav(audio: Uint8Array): WaveInput {
  if (audio.byteLength < 44) {
    throw new SpeechError('音频格式无效：WAV 数据过短');
  }
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  const tag = (offset: number): string =>
    String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3),
    );
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') {
    throw new SpeechError('音频格式无效：不是 WAV 文件');
  }

  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let dataStart = 0;
  let dataSize = 0;
  while (offset + 8 <= audio.byteLength) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ') {
      if (size < 16) throw new SpeechError('音频格式无效：fmt 块不完整');
      const format = view.getUint16(body, true);
      if (format !== 1) {
        throw new SpeechError('音频格式无效：仅支持 PCM WAV');
      }
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bitsPerSample = view.getUint16(body + 14, true);
    } else if (id === 'data') {
      dataStart = body;
      dataSize = Math.min(size, audio.byteLength - body);
      break;
    }
    offset = body + size + (size % 2);
  }

  if (!sampleRate || !dataStart) {
    throw new SpeechError('音频格式无效：缺少 fmt/data 块');
  }
  if (channels !== 1 || bitsPerSample !== 16) {
    throw new SpeechError('音频格式无效：需要 16-bit 单声道 WAV');
  }

  const pcmBytes = audio.slice(dataStart, dataStart + dataSize);
  const pcm = new Int16Array(
    pcmBytes.buffer,
    pcmBytes.byteOffset,
    Math.floor(pcmBytes.byteLength / 2),
  );
  const samples = new Float32Array(pcm.length);
  for (let index = 0; index < pcm.length; index += 1) {
    samples[index] = pcm[index] / 32768;
  }
  return { sampleRate, samples };
}

async function transcribeWithSenseVoice(
  files: SenseVoiceFiles,
  audio: Uint8Array,
): Promise<{ text: string }> {
  const { sampleRate, samples } = parseWav(audio);
  if (!samples.length) return { text: '' };

  const recognizer = await getRecognizer(files);
  const stream = recognizer.createStream();
  stream.acceptWaveform({ samples, sampleRate });
  if (typeof recognizer.decodeAsync === 'function') {
    await recognizer.decodeAsync(stream);
  } else {
    recognizer.decode(stream);
  }
  const result = recognizer.getResult(stream);
  const text = (typeof result?.text === 'string' ? result.text : '')
    .replace(/<\|[^|]*\|>/g, '')
    .trim();
  return { text };
}

// --- Transcription --------------------------------------------------------

let speechQueue: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = speechQueue.then(task, task);
  speechQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function transcribeWav(
  audio: Uint8Array,
): Promise<{ text: string }> {
  return enqueue(async () => {
    const status = resolveSpeech();
    if (!status.available) {
      throw new SpeechError(status.detail, true);
    }
    // First use: download the model automatically, then keep it cached.
    if (!status.ready) {
      await ensureModelReady(status.model);
    }
    const files = findSenseVoiceFiles(status.model);
    if (!files) {
      throw new SpeechError('离线语音模型文件不完整，请重试', true);
    }
    try {
      return await transcribeWithSenseVoice(files, audio);
    } catch (error) {
      if (error instanceof SpeechError) throw error;
      throw new SpeechError(
        `离线语音识别失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });
}
