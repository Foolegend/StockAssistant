/**
 * Browser-side microphone recorder that produces a 16 kHz mono 16-bit WAV.
 *
 * The offline transcription backend (Vosk) expects plain WAV, so audio is
 * captured as raw PCM via Web Audio instead of MediaRecorder (whose WebM/Opus
 * container would need ffmpeg on the server).
 */

const TARGET_SAMPLE_RATE = 16000;

export interface VoiceRecording {
  wav: Blob;
  durationMs: number;
}

export class VoiceRecorder {
  private audioContext?: AudioContext;
  private stream?: MediaStream;
  private source?: MediaStreamAudioSourceNode;
  private processor?: ScriptProcessorNode;
  private mute?: GainNode;
  private chunks: Float32Array[] = [];
  private sampleRate = TARGET_SAMPLE_RATE;
  private startedAt = 0;
  private stopping?: Promise<VoiceRecording | null>;

  async start(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('unsupported');
    }
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    try {
      const AudioContextCtor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioContextCtor) throw new Error('unsupported');
      this.audioContext = new AudioContextCtor();
      if (this.audioContext.state === 'suspended') {
        await this.audioContext.resume();
      }
      this.sampleRate = this.audioContext.sampleRate;

      this.source = this.audioContext.createMediaStreamSource(this.stream);
      this.processor = this.audioContext.createScriptProcessor(4096, 1, 1);
      this.mute = this.audioContext.createGain();
      this.mute.gain.value = 0;

      this.chunks = [];
      this.processor.onaudioprocess = (event: AudioProcessingEvent) => {
        const input = event.inputBuffer.getChannelData(0);
        // Copy: the underlying buffer is reused by the audio engine.
        this.chunks.push(new Float32Array(input));
      };

      // The processor only runs when connected to the destination; route it
      // through a zero-gain node so the microphone is not played back.
      this.source.connect(this.processor);
      this.processor.connect(this.mute);
      this.mute.connect(this.audioContext.destination);
      this.startedAt = performance.now();
    } catch (error) {
      this.teardown();
      throw error;
    }
  }

  /** Stops recording and returns the WAV, or null when nothing was captured. */
  stop(): Promise<VoiceRecording | null> {
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      const elapsed = performance.now() - this.startedAt;
      const sampleRate = this.sampleRate;
      const chunks = this.chunks;
      this.chunks = [];
      this.teardown();

      const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      if (!total) return null;

      const merged = new Float32Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      const resampled = downsample(merged, sampleRate, TARGET_SAMPLE_RATE);
      const wav = encodeWav(resampled, TARGET_SAMPLE_RATE);
      return {
        wav,
        // Prefer the wall-clock duration (it matches what the user saw) but
        // fall back to the audio length if the timer was unavailable.
        durationMs:
          elapsed > 0
            ? elapsed
            : (resampled.length / TARGET_SAMPLE_RATE) * 1000,
      };
    })();
    return this.stopping;
  }

  /** Aborts recording and releases the microphone without producing audio. */
  cancel(): void {
    this.chunks = [];
    this.stopping = Promise.resolve(null);
    this.teardown();
  }

  private teardown(): void {
    if (this.processor) {
      this.processor.onaudioprocess = null;
      try {
        this.processor.disconnect();
      } catch {
        // Ignore already-disconnected nodes.
      }
      this.processor = undefined;
    }
    try {
      this.source?.disconnect();
    } catch {
      // Ignore.
    }
    this.source = undefined;
    try {
      this.mute?.disconnect();
    } catch {
      // Ignore.
    }
    this.mute = undefined;
    this.stopTracks();
    const context = this.audioContext;
    this.audioContext = undefined;
    if (context) {
      void context.close().catch(() => undefined);
    }
  }

  private stopTracks(): void {
    for (const track of this.stream?.getTracks() ?? []) {
      try {
        track.stop();
      } catch {
        // Ignore.
      }
    }
    this.stream = undefined;
  }
}

/** Averages source frames into target-rate frames (also acts as a low-pass). */
function downsample(
  input: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (fromRate === toRate) return input;
  const ratio = fromRate / toRate;
  const length = Math.max(1, Math.floor(input.length / ratio));
  const output = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    const start = Math.floor(index * ratio);
    const end = Math.min(
      input.length,
      Math.max(start + 1, Math.floor((index + 1) * ratio)),
    );
    let sum = 0;
    for (let cursor = start; cursor < end; cursor += 1) {
      sum += input[cursor];
    }
    output[index] = sum / (end - start);
  }
  return output;
}

/** Encodes mono float samples as a 16-bit PCM WAV Blob. */
function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const bytesPerSample = 2;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeString = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      view.setUint8(offset + index, text.charCodeAt(index));
    }
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerSample, true);
  view.setUint16(32, bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let index = 0; index < samples.length; index += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[index]));
    view.setInt16(
      offset,
      clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff,
      true,
    );
    offset += bytesPerSample;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}
