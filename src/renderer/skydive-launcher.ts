import type { SkydiveMode, SkydiveReasoningEffort, SkydiveSnapshot } from '../shared/skydive';

const api = window.skydive;
const shell = document.getElementById('skydive-shell') as HTMLElement;
const canvas = document.getElementById('blossom-canvas') as HTMLCanvasElement;
const modePill = document.getElementById('skydive-mode-pill') as HTMLElement;
const shortcutBadge = document.getElementById('skydive-shortcut') as HTMLElement;
const subtitleEl = document.getElementById('skydive-subtitle') as HTMLElement;
const clearInkBtn = document.getElementById('skydive-clear-ink') as HTMLButtonElement;
const inkCountEl = document.getElementById('skydive-ink-count') as HTMLElement;
const openMainBtn = document.getElementById('skydive-open-main') as HTMLButtonElement;
const closeBtn = document.getElementById('skydive-close') as HTMLButtonElement;
const workingPill = document.getElementById('skydive-working-pill') as HTMLElement;
const workingText = document.getElementById('skydive-working-text') as HTMLElement;
const pauseBtn = document.getElementById('skydive-pause-btn') as HTMLButtonElement;
const resumeBtn = document.getElementById('skydive-resume-btn') as HTMLButtonElement;
const stopBtn = document.getElementById('skydive-stop-btn') as HTMLButtonElement;
const inputEl = document.getElementById('skydive-input') as HTMLTextAreaElement;
const profileSelect = document.getElementById('skydive-profile') as HTMLSelectElement;
const effortSelect = document.getElementById('skydive-effort') as HTMLSelectElement;
const steerToggle = document.getElementById('skydive-steer-toggle') as HTMLInputElement;
const voiceBtn = document.getElementById('skydive-voice-btn') as HTMLButtonElement;
const voiceLabel = document.getElementById('skydive-voice-label') as HTMLElement;
const sendBtn = document.getElementById('skydive-send-btn') as HTMLButtonElement;
const errorEl = document.getElementById('skydive-error') as HTMLElement;

const MODE_LABELS: Record<SkydiveMode, string> = {
  idle: '就绪',
  working: '执行中',
  paused: '已暂停',
  drawing: '屏幕标注',
  listening: '聆听中'
};

let currentSnapshot: SkydiveSnapshot | null = null;
let sending = false;
let localVoiceActive = false;
let localVoiceLevel = 0;
let mediaStream: MediaStream | null = null;
let audioCtx: AudioContext | null = null;
let analyser: AnalyserNode | null = null;
let voiceRafId = 0;
let recognition: any = null;
let lastVoiceReportAt = 0;

// ===== Blossom Liquid Glass Shader (ported from Skydive.app BlossomSurface.metal) =====
const VERT_SRC = `#version 300 es
precision highp float;
const vec2 POS[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
out vec2 vUv;
void main() {
  vec2 p = POS[gl_VertexID];
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform float uTime;
uniform float uVoiceBlend;
uniform float uSpeechLevel;
uniform float uSpeechPhase;
uniform float uModePulse;
uniform vec3 uAccent;

vec2 rotate2d(vec2 p, float a) {
  float c = cos(a), s = sin(a);
  return vec2(c * p.x - s * p.y, s * p.x + c * p.y);
}

void main() {
  vec2 uv = vUv * 2.0 - 1.0;
  float r = length(uv);
  if (r > 1.02) {
    fragColor = vec4(0.0);
    return;
  }

  // Soft circular capsule mask with anti-aliased edge
  float mask = smoothstep(1.0, 0.92, r);
  float rimT = smoothstep(0.58, 0.98, r);
  float innerLip = exp(-pow((r - 0.84) * 9.5, 2.0));

  // Dual twisted pigment pools inspired by BlossomSurface.metal
  float speed = 0.72 + uModePulse * 0.85 + uVoiceBlend * 0.65;
  float phase = uTime * speed + uSpeechPhase * 2.2;
  vec2 p1 = rotate2d(uv, phase * 0.65);
  vec2 p2 = rotate2d(uv, -phase * 0.48 + 1.1);

  float breath = 0.08 * sin(uTime * 1.9) + uSpeechLevel * 0.24;
  vec2 upperCenter = vec2(-0.22 + 0.14 * sin(phase * 0.9), 0.24 + 0.12 * cos(phase * 0.7));
  vec2 lowerCenter = vec2(0.24 + 0.14 * cos(phase * 0.8), -0.22 + 0.12 * sin(phase * 1.05));

  float upperPool = exp(-dot(p1 - upperCenter, p1 - upperCenter) * (2.6 - breath * 2.0));
  float lowerPool = exp(-dot(p2 - lowerCenter, p2 - lowerCenter) * (2.9 - breath * 2.2));
  float coreGlow = exp(-r * r * (2.2 - uSpeechLevel * 1.1));

  // Base liquid glass palette anchored on Skydive accent RGB(53, 102, 240)
  vec3 deepTint = uAccent * 0.62;
  vec3 brightTint = mix(uAccent, vec3(0.45, 0.78, 1.0), 0.48);
  vec3 prismTint = mix(vec3(0.58, 0.46, 1.0), vec3(0.22, 0.84, 0.98), 0.5 + 0.5 * sin(phase));

  vec3 col = mix(vec3(0.92, 0.96, 1.0), deepTint, 0.36 + 0.42 * upperPool);
  col = mix(col, brightTint, clamp(lowerPool * 0.85 + coreGlow * 0.35, 0.0, 1.0));
  col += prismTint * (0.18 + 0.32 * uVoiceBlend + 0.28 * uSpeechLevel) * upperPool * lowerPool;

  // Rim frost shoulder & directional crest/spill caustics
  float crest = smoothstep(-0.25, 0.92, dot(normalize(uv + 1e-4), normalize(vec2(-0.55, 0.83))));
  float spill = smoothstep(-0.1, 0.95, dot(normalize(uv + 1e-4), normalize(vec2(0.6, -0.8))));
  col = mix(col, vec3(0.97, 0.99, 1.0), rimT * (0.28 + 0.32 * crest));
  col += vec3(1.0) * innerLip * (0.36 * crest + 0.16 * spill);

  // Subtle specular highlight droplet
  vec2 specPos = uv - vec2(-0.28, 0.32);
  float spec = exp(-dot(specPos, specPos) * 14.0);
  col += vec3(1.0, 1.0, 1.0) * spec * 0.48;

  fragColor = vec4(col, mask);
}
`;

function initBlossomRenderer(): void {
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: true, premultipliedAlpha: false });
  let speechPhase = 0;
  let smoothVoiceBlend = 0;
  let smoothSpeechLevel = 0;
  let smoothModePulse = 0;
  let lastFrame = performance.now();

  const accentForMode = (mode: SkydiveMode): [number, number, number] => {
    if (mode === 'working') return [0.10, 0.72, 0.52];
    if (mode === 'paused') return [0.95, 0.62, 0.08];
    if (mode === 'drawing') return [0.46, 0.35, 0.96];
    return [53 / 255, 102 / 255, 240 / 255];
  };

  if (gl) {
    const compile = (type: number, src: string) => {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, src);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        return null;
      }
      return shader;
    };
    const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
    const program = vs && fs ? gl.createProgram() : null;
    if (program && vs && fs) {
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      if (gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const uTime = gl.getUniformLocation(program, 'uTime');
        const uVoiceBlend = gl.getUniformLocation(program, 'uVoiceBlend');
        const uSpeechLevel = gl.getUniformLocation(program, 'uSpeechLevel');
        const uSpeechPhase = gl.getUniformLocation(program, 'uSpeechPhase');
        const uModePulse = gl.getUniformLocation(program, 'uModePulse');
        const uAccent = gl.getUniformLocation(program, 'uAccent');
        const vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        gl.viewport(0, 0, canvas.width, canvas.height);

        const renderGl = (now: number) => {
          const dt = Math.min(0.05, Math.max(0.001, (now - lastFrame) / 1000));
          lastFrame = now;
          const mode: SkydiveMode = localVoiceActive ? 'listening' : (currentSnapshot?.mode || 'idle');
          const targetVoice = localVoiceActive || currentSnapshot?.voiceActive ? 1 : 0;
          const targetLevel = localVoiceActive ? localVoiceLevel : (currentSnapshot?.voiceLevel || 0);
          const targetPulse = mode === 'working' ? 1 : mode === 'drawing' ? 0.55 : mode === 'paused' ? 0.25 : 0;

          smoothVoiceBlend += (targetVoice - smoothVoiceBlend) * Math.min(1, dt * 8);
          smoothSpeechLevel += (targetLevel - smoothSpeechLevel) * Math.min(1, dt * 14);
          smoothModePulse += (targetPulse - smoothModePulse) * Math.min(1, dt * 6);
          speechPhase += dt * (0.4 + smoothSpeechLevel * 3.4);

          gl.clearColor(0, 0, 0, 0);
          gl.clear(gl.COLOR_BUFFER_BIT);
          gl.useProgram(program);
          gl.uniform1f(uTime, now / 1000);
          gl.uniform1f(uVoiceBlend, smoothVoiceBlend);
          gl.uniform1f(uSpeechLevel, smoothSpeechLevel);
          gl.uniform1f(uSpeechPhase, speechPhase);
          gl.uniform1f(uModePulse, smoothModePulse);
          const [r, g, b] = accentForMode(mode);
          gl.uniform3f(uAccent, r, g, b);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          requestAnimationFrame(renderGl);
        };
        requestAnimationFrame(renderGl);
        return;
      }
    }
  }

  // Graceful Canvas 2D fallback if WebGL2 context is unavailable
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const render2d = (now: number) => {
    const t = now / 1000;
    const w = canvas.width;
    const h = canvas.height;
    const mode: SkydiveMode = localVoiceActive ? 'listening' : (currentSnapshot?.mode || 'idle');
    const [r, g, b] = accentForMode(mode);
    const level = localVoiceActive ? localVoiceLevel : (currentSnapshot?.voiceLevel || 0);
    ctx.clearRect(0, 0, w, h);
    const cx = w / 2;
    const cy = h / 2;
    const rad = w * (0.44 + level * 0.04);
    const grad = ctx.createRadialGradient(
      cx + Math.cos(t * 1.4) * 10,
      cy + Math.sin(t * 1.2) * 10,
      rad * 0.12,
      cx,
      cy,
      rad
    );
    grad.addColorStop(0, '#ffffff');
    grad.addColorStop(0.55, `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`);
    grad.addColorStop(1, `rgba(${Math.round(r * 210)}, ${Math.round(g * 210)}, ${Math.round(b * 240)}, 0.92)`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.fill();
    requestAnimationFrame(render2d);
  };
  requestAnimationFrame(render2d);
}

// ===== Subtle Web Audio Chimes (inspired by Skydive VoiceSounds) =====
function playChime(kind: 'start' | 'end' | 'send'): void {
  try {
    const AudioCtor = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtor) return;
    const ctx = new AudioCtor();
    const now = ctx.currentTime;
    const notes = kind === 'start' ? [523.25, 659.25] : kind === 'end' ? [659.25, 493.88] : [587.33, 880];
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.055);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.055);
      gain.gain.exponentialRampToValueAtTime(0.06, now + idx * 0.055 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.055 + 0.14);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.055);
      osc.stop(now + idx * 0.055 + 0.15);
    });
    setTimeout(() => { void ctx.close().catch(() => undefined); }, 320);
  } catch {
    // Audio playback is purely optional.
  }
}

function showError(message: string | null): void {
  if (!message) {
    errorEl.hidden = true;
    errorEl.textContent = '';
    return;
  }
  errorEl.hidden = false;
  errorEl.textContent = message.replace(/^(?:Error:\s*)?Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
}

function renderSnapshot(snap: SkydiveSnapshot): void {
  currentSnapshot = snap;
  const effectiveMode: SkydiveMode = localVoiceActive ? 'listening' : snap.mode;
  shell.dataset.mode = effectiveMode;
  modePill.textContent = MODE_LABELS[effectiveMode] || '就绪';
  shortcutBadge.textContent = snap.shortcut;

  const inkCount = snap.drawings.length;
  clearInkBtn.hidden = inkCount === 0;
  inkCountEl.textContent = String(inkCount);

  if (snap.activeTask) {
    subtitleEl.textContent = `${snap.activeTask.profileName} · ${snap.activeTask.activity || snap.activeTask.status}`;
  } else if (snap.desktopSession) {
    subtitleEl.textContent = `桌面控制：${snap.desktopSession.windowTitle}（${snap.desktopSession.mode}）`;
  } else if (inkCount > 0) {
    subtitleEl.textContent = `当前屏幕共有 ${inkCount} 条 Skydive 标注`;
  } else {
    subtitleEl.textContent = '输入指令直接驱动桌面 / 浏览器 Agent，或语音控制';
  }

  // Working pill
  if (snap.activeTask) {
    workingPill.hidden = false;
    workingText.textContent = `${snap.activeTask.title} · ${snap.activeTask.activity || snap.activeTask.status}`;
    const paused = snap.activeTask.status === 'paused' || snap.activeTask.status === 'waiting_user';
    pauseBtn.hidden = paused;
    resumeBtn.hidden = !paused;
  } else if (snap.desktopSession) {
    workingPill.hidden = false;
    workingText.textContent = `桌面 · ${snap.desktopSession.windowTitle}（${snap.desktopSession.state === 'active' ? '控制中' : '已暂停'}）`;
    pauseBtn.hidden = snap.desktopSession.state !== 'active';
    resumeBtn.hidden = true;
  } else {
    workingPill.hidden = true;
  }

  // Profile options
  const existingKeys = Array.from(profileSelect.options).map(o => `${o.value}:${o.text}`).join('|');
  const nextKeys = snap.profiles.map(p => `${p.id}:${p.name}`).join('|');
  if (existingKeys !== nextKeys) {
    profileSelect.replaceChildren(...snap.profiles.map(p => {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      return opt;
    }));
  }
  if (snap.selectedProfileId && Array.from(profileSelect.options).some(o => o.value === snap.selectedProfileId)) {
    profileSelect.value = snap.selectedProfileId;
  }

  if (effortSelect.value !== snap.reasoningEffort) {
    effortSelect.value = snap.reasoningEffort;
  }

  if (snap.lastError) showError(snap.lastError);
}

async function stopVoice(): Promise<void> {
  if (!localVoiceActive) return;
  localVoiceActive = false;
  localVoiceLevel = 0;
  voiceBtn.classList.remove('active');
  voiceLabel.textContent = '语音';
  if (voiceRafId) {
    cancelAnimationFrame(voiceRafId);
    voiceRafId = 0;
  }
  try { recognition?.stop?.(); } catch { /* ignore */ }
  recognition = null;
  if (mediaStream) {
    for (const track of mediaStream.getTracks()) track.stop();
    mediaStream = null;
  }
  if (audioCtx) {
    await audioCtx.close().catch(() => undefined);
    audioCtx = null;
  }
  analyser = null;
  playChime('end');
  void api?.setVoiceState(false, 0).catch(() => undefined);
  if (currentSnapshot) renderSnapshot(currentSnapshot);
}

async function startVoice(): Promise<void> {
  showError(null);
  try {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('当前环境不支持麦克风录音。');
    }
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const AudioCtor = window.AudioContext || (window as any).webkitAudioContext;
    audioCtx = new AudioCtor();
    const source = audioCtx.createMediaStreamSource(mediaStream);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);

    localVoiceActive = true;
    voiceBtn.classList.add('active');
    voiceLabel.textContent = '聆听中';
    playChime('start');
    void api?.setVoiceState(true, 0.1).catch(() => undefined);
    if (currentSnapshot) renderSnapshot(currentSnapshot);

    const samples = new Uint8Array(analyser.fftSize);
    const pollRms = () => {
      if (!localVoiceActive || !analyser) return;
      analyser.getByteTimeDomainData(samples);
      let sumSq = 0;
      for (let i = 0; i < samples.length; i++) {
        const norm = (samples[i] - 128) / 128;
        sumSq += norm * norm;
      }
      const rms = Math.sqrt(sumSq / samples.length);
      localVoiceLevel = Math.min(1, rms * 4.5);
      const now = performance.now();
      if (now - lastVoiceReportAt > 120) {
        lastVoiceReportAt = now;
        void api?.setVoiceState(true, localVoiceLevel).catch(() => undefined);
      }
      voiceRafId = requestAnimationFrame(pollRms);
    };
    voiceRafId = requestAnimationFrame(pollRms);

    // Optional browser speech-to-text if available in Electron runtime
    const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (SpeechRec) {
      const rec = new SpeechRec();
      rec.lang = 'zh-CN';
      rec.continuous = true;
      rec.interimResults = true;
      const baseText = inputEl.value.trim();
      rec.onresult = (event: any) => {
        let transcript = '';
        for (let i = 0; i < event.results.length; i++) {
          transcript += event.results[i][0]?.transcript || '';
        }
        const merged = [baseText, transcript.trim()].filter(Boolean).join(' ');
        inputEl.value = merged;
      };
      rec.onerror = () => { /* keep RMS visual feedback alive even if offline STT unavailable */ };
      try {
        rec.start();
        recognition = rec;
      } catch {
        recognition = null;
      }
    }
  } catch (error) {
    await stopVoice();
    showError(error instanceof Error ? error.message : '无法启动麦克风，请检查系统麦克风权限。');
  }
}

async function submitPrompt(): Promise<void> {
  if (!api || sending) return;
  const prompt = inputEl.value.trim();
  if (!prompt) {
    inputEl.focus();
    return;
  }
  if (localVoiceActive) await stopVoice();
  sending = true;
  sendBtn.disabled = true;
  showError(null);
  try {
    const res = await api.submitPrompt({
      prompt,
      profileId: profileSelect.value || undefined,
      steer: steerToggle.checked,
      reasoningEffort: effortSelect.value as SkydiveReasoningEffort
    });
    playChime('send');
    inputEl.value = '';
    if (res?.snapshot) renderSnapshot(res.snapshot);
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
  } finally {
    sending = false;
    sendBtn.disabled = false;
    inputEl.focus();
  }
}

// ===== Event Bindings =====
sendBtn.onclick = () => void submitPrompt();
voiceBtn.onclick = () => void (localVoiceActive ? stopVoice() : startVoice());
closeBtn.onclick = () => { void stopVoice(); void api?.hide(); };
openMainBtn.onclick = () => void api?.openMainWindow();
clearInkBtn.onclick = () => void api?.clear().then(renderSnapshot).catch(err => showError(String(err)));

profileSelect.onchange = () => {
  void api?.configure({ selectedProfileId: profileSelect.value }).then(renderSnapshot).catch(() => undefined);
};
effortSelect.onchange = () => {
  void api?.configure({ reasoningEffort: effortSelect.value as SkydiveReasoningEffort }).then(renderSnapshot).catch(() => undefined);
};

pauseBtn.onclick = () => {
  if (!api || !currentSnapshot) return;
  if (currentSnapshot.activeTask) {
    void api.taskControl('pause').then(renderSnapshot).catch(err => showError(String(err)));
  } else if (currentSnapshot.desktopSession) {
    void api.desktopControl('takeover').then(renderSnapshot).catch(err => showError(String(err)));
  }
};

resumeBtn.onclick = () => {
  if (!api || !currentSnapshot?.activeTask) return;
  void api.taskControl('resume').then(renderSnapshot).catch(err => showError(String(err)));
};

stopBtn.onclick = () => {
  if (!api || !currentSnapshot) return;
  if (currentSnapshot.activeTask) {
    void api.taskControl('cancel').then(renderSnapshot).catch(err => showError(String(err)));
  } else if (currentSnapshot.desktopSession) {
    void api.desktopControl('stop').then(renderSnapshot).catch(err => showError(String(err)));
  }
};

inputEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void submitPrompt();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    void stopVoice();
    void api?.hide();
  }
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    void stopVoice();
    void api?.hide();
  }
});

window.addEventListener('focus', () => {
  inputEl.focus();
});

initBlossomRenderer();

if (api) {
  api.onChanged((snap) => renderSnapshot(snap));
  void api.status().then(renderSnapshot).catch((err) => showError(String(err)));
}
