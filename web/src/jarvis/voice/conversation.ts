/* The assistant's voice loop: hear a turn, run it, speak the answer while it
   streams, then keep listening for a follow-up.

     listen() ─ chime ─ "listening" ─ speech ─ "recording" ─ ~1.4 s quiet
       ─ "transcribing" ─ /api/jarvis/transcribe ─ turn (thinking … ) ─
       answer streams; each finished sentence ─ /api/jarvis/speech ─ played
       in order ("speaking") ─ follow-up window (8 s "listening") ─ silence ─
       mic released, back to "armed" (the wake word takes over again)

   Talking over the answer (barge-in) stops the playback and starts a new
   capture. The mic is opened with echo cancellation so the assistant's own
   voice stays out; the wake detector stands down while this loop holds the
   mic (`micOwned`) and live voice, which owns the mic in a channel, always
   wins. Typed turns go through the same `runTurn`.

   Replies to a draft ("yes", "haan bhej do", "only if Priya agrees") are
   plain turns too: the server judges whether one approves the draft it just
   offered and posts it itself, streaming `draft_sent` / `draft_cancelled`
   and a short spoken acknowledgement. Nothing here guesses at intent.

   Recording starts when listening does (not when speech is first heard),
   so the first word isn't clipped; a window with no speech is dropped.

   The answer outlives the panel: closing it stops listening (and drops any
   recording), but the reply keeps streaming and speaking, so it can be
   heard while reading the thread it pointed at. "Stop speaking" silences
   the rest of an answer while its text and cards keep coming. Settings and
   teardown that must hold while the panel is closed live in
   JarvisVoiceHost, which is always mounted.

   A module singleton (timers, recorder, audio), like live voice; the store
   (state/jarvis.ts) carries everything the panel renders. */

import {
  clientClock, isDraftLikeCard, jarvisSpeech, jarvisTranscribe, jarvisTurn, resetJarvisConversation,
  type ApiClient, type JarvisDraftLikeCard,
} from "@agora/core";
import { sessionToken } from "../../lib/auth";
import { armChimeNow, playChime } from "../../lib/chime";
import { recMime, voiceSupported } from "../../lib/voice";
import { toast } from "../../lib/toast";
import { isLiveDraft, useJarvis } from "../../state/jarvis";
import { useLiveVoice } from "../../state/liveVoice";
import { useUiState } from "../../state/ui";
import { announceScheduled, announceSent, saveDraftEdit, type JarvisDraftCard } from "../panel/JarvisCards";
import { jumpTo } from "../navigate";
import { jarvisLevel } from "../panel/level";
import { createEndpointer, ENDPOINT_DEFAULTS, frameRms } from "./endpointer";
import { createSentenceChunker, type Sentence } from "./sentences";
import { timeStretch, trimSilence } from "./stretch";

const TICK_MS = 50;
/** A background listen whose mic hasn't opened by then gives up visibly. */
export const MIC_START_TIMEOUT_MS = 4_000;
/** How long the loop waits for speech after opening, or after an answer. */
export const OPEN_WINDOW_MS = 10_000;
export const FOLLOW_UP_MS = 8_000;

const session = () => ({ baseUrl: "", token: sessionToken() });

/** What the panel knows: the API client and what the server can do. */
/** `ambient`: one capture requested with the panel closed (the wake word in
    the background, or the pop-up's Reply). It is a single window: it ends
    with the first utterance, or with the window if nothing usable was heard
    (a cough or noise doesn't extend it). Outside such a window nothing is
    captured with the panel closed. */
const caps = { api: null as ApiClient | null, stt: false, tts: false, open: false, ambient: false, rate: 1 };

export function configureVoice(next: Partial<typeof caps>): void {
  Object.assign(caps, next);
}

/** Voice input is possible right now (not muted, configured, no live voice). */
export function canListen(): boolean {
  const st = useJarvis.getState();
  return (caps.open || caps.ambient) && caps.stt && !st.micMuted && useLiveVoice.getState().scope === null && voiceSupported();
}

function canSpeak(): boolean {
  return caps.tts && !useJarvis.getState().speakerOff;
}

// ------------------------------------------------------------------ mic

type Capture = "off" | "waiting" | "recording" | "transcribing";

/** While waiting for speech the recording restarts this often, so a clip
    carries at most this much silence before the words (Whisper invents
    text on long silence). */
const MAX_LEAD_MS = 3_000;

/** Sound this recent (even below the speech threshold) holds off a
    restart: it may be a soft first syllable. */
const ONSET_GUARD_MS = 400;

interface Mic {
  stream: MediaStream;
  recorderStarted: number;
  /** Last tick with sound near the speech threshold. */
  lastSound: number;
  ac: AudioContext;
  analyser: AnalyserNode;
  buf: Float32Array<ArrayBuffer>;
  timer: ReturnType<typeof setInterval>;
  recorder: MediaRecorder | null;
  chunks: Blob[];
  level: number;
}

let mic: Mic | null = null;
let micOpening: Promise<Mic | null> | null = null;
let wantMic = false;
let capture: Capture = "off";
/** performance.now() deadline for speech to start, or null to wait indefinitely. */
let listenUntil: number | null = null;
/** Bumped whenever capture is torn down: a transcription that finishes
    after that (the panel closed, or reopened since) is dropped. */
let captureGen = 0;
/** Quiet this long ends an utterance: a natural pause mid-request isn't
    the end of it (0.8 s split requests in two). */
export const END_OF_SPEECH_MS = 1400;
const endpointer = createEndpointer({ silenceMs: END_OF_SPEECH_MS });

async function openMic(): Promise<Mic | null> {
  if (mic) return mic;
  if (micOpening) return micOpening;
  micOpening = (async () => {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (e) {
      const denied = e instanceof DOMException && (e.name === "NotAllowedError" || e.name === "SecurityError");
      useJarvis.getState().failTurn(denied
        ? "Microphone access is off — allow it, or mute the mic and type instead."
        : `The microphone could not start: ${(e as Error).message}`);
      return null;
    }
    if (!wantMic) {
      stream.getTracks().forEach(t => t.stop());
      return null;
    }
    const ac = new AudioContext();
    if (ac.state === "suspended") void ac.resume().catch(() => {});
    const analyser = ac.createAnalyser();
    analyser.fftSize = 1024;
    ac.createMediaStreamSource(stream).connect(analyser);
    mic = {
      stream, ac, analyser, buf: new Float32Array(analyser.fftSize),
      timer: setInterval(tick, TICK_MS), recorder: null, chunks: [], level: 0, recorderStarted: 0, lastSound: 0,
    };
    useJarvis.getState().setMicOwned(true);
    return mic;
  })();
  try {
    return await micOpening;
  } finally {
    micOpening = null;
  }
}

function closeMic(): void {
  captureGen++;
  wantMic = false;
  capture = "off";
  listenUntil = null;
  endpointer.reset();
  const m = mic;
  if (!m) return;
  mic = null;
  clearInterval(m.timer);
  if (m.recorder) {
    m.recorder.ondataavailable = null;
    m.recorder.onstop = null;
    try { m.recorder.stop(); } catch { /* already stopped */ }
  }
  m.stream.getTracks().forEach(t => t.stop());
  void m.ac.close().catch(() => {});
  useJarvis.getState().setMicOwned(false);
}

/** Start (or restart) listening for a turn. `followUp` waits a shorter
    window and skips the chime: the conversation is already going. */
export async function listen(reason: "open" | "followUp" = "open"): Promise<void> {
  if (!canListen()) return;
  // Mid-answer (a wake, an unmute, or reopening while it still talks): no
  // chime and no capture, which follows once the answer is spoken, but the
  // mic still opens so talking over the answer interrupts it.
  const answering = () => useJarvis.getState().busy || speech.playing || speech.queue.length > 0;
  wantMic = true;
  if (reason === "open" && !answering()) {
    armChimeNow();
    playChime(0.5);
  }
  const m = await openMic();
  if (!m || !wantMic || !canListen()) return;
  if (capture === "recording" || capture === "transcribing") return;
  if (answering()) return; // a turn started (or is still speaking) while the mic opened
  capture = "waiting";
  endpointer.reset();
  listenUntil = performance.now() + (reason === "followUp" ? FOLLOW_UP_MS : OPEN_WINDOW_MS);
  if (startRecorder(m)) useJarvis.getState().setVoicePhase("listening");
}

/** Listen once with the panel closed ("Hey Jarvis" in the background, or
    the pop-up's Reply): the request is heard, the mic is released, and the
    answer streams and speaks without the panel. False when voice input
    isn't possible right now (the caller opens the panel instead). */
export async function listenInBackground(): Promise<boolean> {
  caps.ambient = true;
  if (!canListen()) {
    caps.ambient = false;
    if (!caps.open) useJarvis.getState().open();
    return false;
  }
  // Show "Listening…" the moment the wake word is heard, not once the mic
  // has opened (that can lag, notably in the desktop's WebKit), and don't
  // wait on a mic that never opens: say so and open the panel instead.
  useJarvis.getState().setVoicePhase("listening");
  const opened = await Promise.race([
    listen("open").then(() => true),
    new Promise<boolean>(r => setTimeout(() => r(false), MIC_START_TIMEOUT_MS)),
  ]);
  if (!opened) toast("The microphone didn't start — opening the assistant instead", { variant: "warn" });
  // Listening (the mic opened and the window is waiting), or it can't hear
  // right now (muted, no STT, the mic refused): then the panel opens, so
  // the user can see why and type instead.
  if (capture === "waiting") return true;
  stopListening(); // releases anything half-opened, and clears `ambient`
  useJarvis.getState().setVoicePhase(null); // the early "Listening…"
  if (!caps.open) useJarvis.getState().open();
  return false;
}

/** Release the mic and go back to resting (the wake word re-arms). */
export function stopListening(): void {
  caps.ambient = false;
  const capturing = capture !== "off";
  closeMic();
  if (capturing) useJarvis.getState().setVoicePhase(null);
}

function tick(): void {
  const m = mic;
  if (!m) return;
  m.analyser.getFloatTimeDomainData(m.buf);
  const rms = frameRms(m.buf);
  m.level = Math.min(1, rms * 14);
  const now = performance.now();
  if (rms >= ENDPOINT_DEFAULTS.threshold * 0.5) m.lastSound = now;
  const playing = speech.playing;
  if (!playing && capture !== "waiting" && capture !== "recording") return;
  const event = endpointer.step(rms, now, playing);
  if (event === "barge") {
    // Talking over the answer: drop it (speech and any text still
    // streaming) and hear the interruption.
    turnSilenced = true;
    stopSpeech();
    if (turnAbort) {
      turnAbort.abort();
      turnAbort = null;
      useJarvis.getState().endTurn();
    }
    beginRecording(m);
  } else if (event === "start" && capture === "waiting") {
    beginRecording(m); // already recording since listening began: marks it
  } else if ((event === "end" || event === "discard") && capture === "recording") {
    finishRecording(m, event === "end");
  } else if (capture === "waiting" && listenUntil != null && now > listenUntil && !playing) {
    stopListening();
  } else if (capture === "waiting" && m.recorder && !endpointer.speaking && now - m.recorderStarted > MAX_LEAD_MS
    // A soft onset can postpone the restart once, not cancel it (steady
    // room noise near the threshold would otherwise keep it forever).
    && (now - m.lastSound > ONSET_GUARD_MS || now - m.recorderStarted > MAX_LEAD_MS + ONSET_GUARD_MS)) {
    restartRecorder(m);
  }
}

/** Start the recorder (no-op if running). False when it can't start. */
function startRecorder(m: Mic): boolean {
  if (m.recorder) return true;
  const mime = recMime();
  let recorder: MediaRecorder;
  try {
    recorder = mime ? new MediaRecorder(m.stream, { mimeType: mime }) : new MediaRecorder(m.stream);
  } catch (e) {
    useJarvis.getState().failTurn("Recording failed: " + (e as Error).message);
    stopListening();
    return false;
  }
  m.chunks = [];
  recorder.ondataavailable = e => { if (e.data?.size) m.chunks.push(e.data); };
  m.recorder = recorder;
  m.recorderStarted = performance.now();
  recorder.start();
  return true;
}

/** Drop what the recorder holds and start again (still waiting for speech). */
function restartRecorder(m: Mic): void {
  if (m.recorder) {
    m.recorder.ondataavailable = null;
    m.recorder.onstop = null;
    try { m.recorder.stop(); } catch { /* already stopped */ }
    m.recorder = null;
  }
  m.chunks = [];
  startRecorder(m);
}

/** New: nothing heard before it belongs in the next request. Whatever was
    being recorded or transcribed is dropped (a late transcription can't
    start a turn), and listening carries on with a fresh recording. */
function discardWaitingAudio(): void {
  captureGen++;
  const m = mic;
  if (!m || capture === "off") return;
  endpointer.reset();
  capture = "waiting";
  listenUntil = performance.now() + FOLLOW_UP_MS;
  restartRecorder(m);
  useJarvis.getState().setVoicePhase("listening");
}

/** Talking over the answer: record the interruption now. */
function beginRecording(m: Mic): void {
  if (!startRecorder(m)) return;
  capture = "recording";
  listenUntil = null;
  useJarvis.getState().setVoicePhase("recording");
}

function finishRecording(m: Mic, keep: boolean): void {
  const recorder = m.recorder;
  if (!recorder) return;
  recorder.onstop = () => {
    const chunks = m.chunks;
    m.recorder = null;
    m.chunks = [];
    if (mic !== m) return;
    if (!keep || !chunks.length) {
      // In the background one window is all there is: noise doesn't extend it.
      if (caps.ambient && !caps.open) { stopListening(); return; }
      // A cough or a click: never send it, keep listening (and recording).
      capture = "waiting";
      listenUntil = performance.now() + FOLLOW_UP_MS;
      if (startRecorder(m)) useJarvis.getState().setVoicePhase("listening");
      return;
    }
    void transcribe(new Blob(chunks, { type: recorder.mimeType || "audio/webm" }), captureGen);
  };
  capture = "transcribing";
  useJarvis.getState().setVoicePhase("transcribing");
  try { recorder.stop(); } catch { recorder.onstop?.(new Event("stop")); }
}

async function transcribe(blob: Blob, gen: number): Promise<void> {
  let text = "";
  let failed = false;
  try {
    // Breath and rustle come back as `noSpeech` (empty text): routine
    // hands-free, so it just keeps listening without an error.
    const heard = await jarvisTranscribe(session(), blob);
    text = heard.noSpeech ? "" : heard.text;
  } catch (e) {
    failed = true;
    if (gen === captureGen) useJarvis.setState({ error: (e as Error).message || "Transcription failed" });
  }
  // Capture was torn down meanwhile (panel closed, or reopened since): a
  // late result must not start a turn nobody asked for.
  if (!mic || gen !== captureGen) return;
  if (!text && caps.ambient && !caps.open) {
    stopListening();
    // In the background a failure would otherwise look like "didn't hear me".
    if (failed) toast("Jarvis couldn't hear that — " + (useJarvis.getState().error || "transcription failed"), { variant: "warn" });
    return;
  }
  if (!text) {
    capture = "waiting";
    listenUntil = performance.now() + FOLLOW_UP_MS;
    if (startRecorder(mic)) useJarvis.getState().setVoicePhase("listening");
    return;
  }
  capture = "off";
  // Heard in the background: release the mic now, so nothing more (the
  // room, the answer's own echo) is taken as a request while the panel is
  // closed. The wake word re-arms once the answer is done.
  if (!caps.open) stopListening();
  await handleUtterance(text);
}

// ------------------------------------------------------------------ turns

let turnAbort: AbortController | null = null;
/** Barge-in silences the rest of the answer being spoken. */
let turnSilenced = false;
/** "Stop speaking": silent for the rest of this turn, and no follow-up capture. */
let turnQuiet = false;

/** A spoken or typed turn. Everything goes to the server, replies to a
    draft included: it alone decides whether one approves the draft. */
export async function handleUtterance(text: string): Promise<void> {
  await runTurn(text);
}

/** The server posted a draft the user approved: the card's Undo toast —
    unless the card's Send got there first and already showed one. */
function onDraftSent(draftId: string, messageId: number, alreadySent: boolean): void {
  const entry = useJarvis.getState().cards.find(c => c.card.kind === "draft" && c.card.draft_id === draftId);
  if (entry && caps.api && !alreadySent) announceSent(caps.api, entry.id, entry.card as JarvisDraftCard, messageId);
}

/** The server applied a schedule draft the user approved out loud. */
function onScheduleApplied(draftId: string, action: string, already: boolean): void {
  const entry = useJarvis.getState().cards.find(c => isDraftLikeCard(c.card) && c.card.draft_id === draftId);
  if (entry && isDraftLikeCard(entry.card) && !already) announceScheduled(entry.card, action);
}

/** Card edits still waiting for their debounce are saved before the turn,
    so a spoken yes is judged against the text the card shows. Resolves the
    drafts whose edit could not be saved: the server won't let this turn
    approve those, since its copy is not what the card shows. */
async function flushDraftEdits(): Promise<string[]> {
  const api = caps.api;
  if (!api) return [];
  const edited = useJarvis.getState().cards.filter(c => isLiveDraft(c) && c.text !== undefined);
  const saved = await Promise.all(edited.map(c => saveDraftEdit(api, c.id)));
  return edited.filter((_, i) => !saved[i]).map(c => (c.card as JarvisDraftLikeCard).draft_id);
}

/** A dropped connection reads as a browser error ("Failed to fetch"); say it plainly, once. */
function turnFailure(e: unknown): string {
  if (e instanceof TypeError) return "Couldn't reach Agorbis — check the connection and try again.";
  return (e as Error).message || "The assistant is unavailable";
}

/** Run one assistant turn (typed or spoken), speaking the answer as it streams. */
export async function runTurn(raw: string): Promise<void> {
  const ask = raw.trim();
  if (!ask) return;
  turnAbort?.abort();
  stopSpeech();
  if (mic?.recorder) {
    mic.recorder.ondataavailable = null;
    mic.recorder.onstop = () => { if (mic) mic.recorder = null; };
    try { mic.recorder.stop(); } catch { mic.recorder = null; }
  }
  capture = "off";
  listenUntil = null;
  captureGen++; // a transcription still in flight must not take over this turn
  turnSilenced = false;
  turnQuiet = false;
  useJarvis.setState({ speechStopped: false });
  // Asked from the background (panel closed): what it does, navigating
  // included, is what was asked for. A turn started in the panel and then
  // closed mid-answer still doesn't move the user (they may be elsewhere).
  const origin: "panel" | "background" = caps.open ? "panel" : "background";
  const ctl = new AbortController();
  turnAbort = ctl;
  const store = useJarvis.getState();
  store.beginTurn(ask);
  const unsaved = await flushDraftEdits();
  if (ctl.signal.aborted) return;
  const answerId = useJarvis.getState().log.at(-1)?.id ?? "";
  const chunker = createSentenceChunker();
  let streamed = false;
  // Asked to hide: done once this answer is spoken, instead of a follow-up —
  // unless the answer offered a draft, whose "Send it?" needs the reply.
  let hide = false;
  let drafted = false;
  // Asked to start over: the panel's "New", once this answer is spoken.
  let fresh = false;
  const ui = useUiState.getState();
  try {
    await jarvisTurn(
      session(),
      {
        text: ask,
        // Re-read after the save's await: the store is not the snapshot's.
        conversation_id: useJarvis.getState().conversationId,
        context: ui.view.kind === "channel" && ui.sel.c ? { channel_id: ui.sel.c, thread_id: ui.threadRoot } : undefined,
        unsaved_drafts: unsaved.length ? unsaved : undefined,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        ...clientClock(),
      },
      event => {
        if (ctl.signal.aborted) return;
        if (event.type === "delta") jarvisLevel.bump();
        else if (event.type === "status" && event.phase !== "speaking") jarvisLevel.bump(0.12);
        useJarvis.getState().applyEvent(event);
        if (event.type === "draft_sent") onDraftSent(event.draft_id, event.message.id, event.already_sent === true);
        if (event.type === "schedule_applied") onScheduleApplied(event.draft_id, event.action, event.already_applied === true);
        // Closed meanwhile: the answer may finish speaking, but it doesn't
        // move the user somewhere else while they're doing something.
        if (event.type === "navigate" && (caps.open || origin === "background")) jumpTo(event);
        if (event.type === "hide") hide = true;
        if (event.type === "new_conversation") fresh = true;
        // The server reported a failure: keep the panel (and the error) up.
        if (event.type === "error") hide = fresh = false;
        if (event.type === "card" && isDraftLikeCard(event.card)) drafted = true;
        // The answer is still being spoken: no flash of "armed" in between.
        if (event.type === "done" && (speech.playing || speech.queue.length)) useJarvis.getState().setVoicePhase("speaking");
        if (event.type === "delta") {
          streamed = true;
          chunker.push(event.text).forEach(s => enqueueSpeech(answerId, s));
        } else if (event.type === "done" && !streamed && event.text) {
          chunker.push(event.text).forEach(s => enqueueSpeech(answerId, s));
        }
      },
      ctl.signal,
    );
    if (ctl.signal.aborted) return;
    chunker.flush().forEach(s => enqueueSpeech(answerId, s));
    useJarvis.getState().endTurn();
  } catch (e) {
    if (ctl.signal.aborted) return;
    hide = false; // keep the panel up to show what went wrong
    fresh = false;
    useJarvis.getState().failTurn(turnFailure(e));
  } finally {
    if (turnAbort === ctl) turnAbort = null;
  }
  afterTurn(hide && !drafted, fresh && !drafted);
}

/** Once the answer has been spoken, listen for a follow-up (or rest) — or,
    when the turn asked to hide, close the panel. Closing only hides it:
    Jarvis mode (`enabled`) is never touched, so the wake word re-arms once
    the panel releases the mic. A newer turn replaces this callback, so a
    hide never lands after the user has moved on. */
function afterTurn(hide = false, fresh = false): void {
  whenSpeechDrained(() => {
    if (useJarvis.getState().busy) return;
    if (fresh && caps.api) newConversation(caps.api);
    if (hide) {
      stopListening();
      if (useJarvis.getState().phase === "speaking") useJarvis.getState().setVoicePhase(null);
      useJarvis.getState().close();
      return;
    }
    // After "Stop speaking" the user is reading: no follow-up capture.
    if (canListen() && caps.open && !turnQuiet) {
      if (useJarvis.getState().phase === "speaking") useJarvis.getState().setVoicePhase(null);
      void listen("followUp");
    } else {
      stopListening();
      if (useJarvis.getState().phase === "speaking") useJarvis.getState().setVoicePhase(null);
    }
  });
}

/** The panel closed: stop listening (dropping any recording, and any
    transcription still in flight) but let the answer finish streaming and
    speaking. Jarvis mode and the wake word are untouched. */
export function panelClosed(): void {
  caps.open = false;
  stopListening();
}

/** "Stop speaking": silence the rest of this answer now, including clips
    still being synthesized, while its text and cards keep streaming; no
    follow-up capture. The next turn speaks again. Not the Sound setting. */
export function stopSpeaking(): void {
  turnQuiet = true;
  turnSilenced = true;
  useJarvis.setState({ speechStopped: true });
  // Run what waited on the speech (rest, hide, or start over) now, as the
  // Sound toggle does; mid-stream, the turn's own end runs it instead.
  const then = speech.drained;
  stopSpeech();
  if (then) then();
  else if (useJarvis.getState().phase === "speaking") useJarvis.getState().setVoicePhase(null);
}

/** Stop everything (sign-out, lost access, Jarvis mode switched off). */
export function closeVoice(): void {
  turnAbort?.abort();
  turnAbort = null;
  stopSpeech();
  stopListening();
  useJarvis.getState().endTurn();
  useJarvis.getState().setVoicePhase(null);
}

/** Abort the running turn without closing (the panel's "New"). */
export function abortTurn(): void {
  turnAbort?.abort();
  turnAbort = null;
  stopSpeech();
  useJarvis.getState().endTurn();
}

/** The panel's "New": abort the turn, tell the server to forget the
    conversation (it would otherwise keep the transcript for its idle TTL),
    and reset the session. Fire-and-forget: a failed delete just expires. */
export function newConversation(api: ApiClient): void {
  abortTurn();
  const id = useJarvis.getState().conversationId;
  if (id) void resetJarvisConversation(api, id).catch(() => {});
  useJarvis.getState().reset();
  // After reset, which rests the phase: listening shows as listening.
  discardWaitingAudio();
}

// ------------------------------------------------------------------ speech

interface Clip {
  entryId: string;
  sentence: Sentence;
  audio: Promise<Blob | null>;
  /** Decoded, trimmed and stretched as soon as the audio arrives, while the
      clip before it plays, so sentences follow each other without a gap. */
  shaped: Promise<AudioBuffer | null>;
}

const speech = {
  queue: [] as Clip[],
  playing: false,
  el: null as HTMLAudioElement | null,
  source: null as MediaElementAudioSourceNode | null,
  /** The clip playing through Web Audio (the usual path; `el` is the fallback). */
  node: null as AudioBufferSourceNode | null,
  url: "",
  gen: 0,
  abort: null as AbortController | null,
  drained: null as null | (() => void),
  warned: false,
};

let playback: { ac: AudioContext; analyser: AnalyserNode; buf: Float32Array<ArrayBuffer> } | null = null;
let playbackRouted = false;

function enqueueSpeech(entryId: string, sentence: Sentence): void {
  if (!canSpeak() || turnSilenced) return;
  speech.abort ??= new AbortController();
  const signal = speech.abort.signal;
  const audio = jarvisSpeech(session(), sentence.text, signal).catch((e: Error) => {
    if (!signal.aborted && !speech.warned) {
      speech.warned = true;
      toast("Couldn't speak the reply: " + (e.message || "speech failed"), { variant: "warn" });
    }
    return null;
  });
  const shaped = audio.then(blob => (blob ? shapeClip(blob) : null));
  speech.queue.push({ entryId, sentence, audio, shaped });
  syncAudio();
  if (!speech.playing) void playNext(speech.gen);
}

function speakText(entryId: string, text: string): void {
  const chunker = createSentenceChunker();
  [...chunker.push(text), ...chunker.flush()].forEach(s => enqueueSpeech(entryId, s));
}

/** The playback graph (context → analyser → speakers), created once. */
function ensurePlayback(): typeof playback {
  ensurePlaybackGraph();
  return playback;
}

/** Wake a suspended context (WebKit suspends it when idle) before using it,
    briefly: if it won't run, the clip plays through an element instead. */
async function runningPlayback(): Promise<typeof playback> {
  const pb = ensurePlayback();
  if (!pb || pb.ac.state === "running") return pb;
  await Promise.race([pb.ac.resume().catch(() => {}), new Promise(r => setTimeout(r, 300))]);
  return pb;
}

function ensurePlaybackGraph(): void {
  try {
    if (!playback) {
      const ac = new AudioContext();
      const analyser = ac.createAnalyser();
      analyser.fftSize = 1024;
      analyser.connect(ac.destination);
      playback = { ac, analyser, buf: new Float32Array(analyser.fftSize) };
    }
    if (playback.ac.state === "suspended") void playback.ac.resume().catch(() => {});
  } catch { /* no Web Audio: element playback */ }
}

/** A clip ready for Web Audio: decoded, its silence trimmed (TTS pads both
    ends, so sentences sounded stitched together), and sped up to the
    Jarvis speaking speed with the pitch kept (stretch.ts). Null when Web
    Audio can't take it; the clip then plays through an element. */
async function shapeClip(blob: Blob): Promise<AudioBuffer | null> {
  const pb = ensurePlayback();
  if (!pb || typeof pb.ac.decodeAudioData !== "function") return null;
  try {
    const decoded = await pb.ac.decodeAudioData(await blob.arrayBuffer());
    const sr = decoded.sampleRate;
    let mono = decoded.getChannelData(0);
    if (decoded.numberOfChannels > 1) {
      const other = decoded.getChannelData(1);
      mono = mono.map((v, i) => (v + other[i]) / 2);
    }
    const [start, end] = trimSilence(mono, sr);
    const shaped = timeStretch(mono.subarray(start, end), caps.rate, sr);
    const buf = pb.ac.createBuffer(1, Math.max(1, shaped.length), sr);
    buf.copyToChannel(Float32Array.from(shaped), 0);
    return buf;
  } catch {
    return null;
  }
}

function routeThroughAnalyser(el: HTMLAudioElement): void {
  playbackRouted = false;
  try {
    ensurePlayback();
    // A suspended context would swallow the audio: only route when running.
    if (!playback || playback.ac.state !== "running") return;
    speech.source = playback.ac.createMediaElementSource(el);
    speech.source.connect(playback.analyser);
    playbackRouted = true;
  } catch { /* plain element playback; the beam falls back to a simulated level */ }
}

async function playNext(gen: number): Promise<void> {
  if (gen !== speech.gen || speech.playing) return;
  const clip = speech.queue.shift();
  if (!clip) {
    useJarvis.getState().setSpoken(null);
    syncAudio();
    const done = speech.drained;
    speech.drained = null;
    done?.();
    return;
  }
  speech.playing = true;
  const blob = await clip.audio;
  if (gen !== speech.gen) return;
  if (!blob) {
    speech.playing = false;
    void playNext(gen);
    return;
  }
  const shaped = await clip.shaped;
  const pb = shaped ? await runningPlayback() : null;
  if (gen !== speech.gen) return;
  const st = useJarvis.getState();
  if (shaped && pb && pb.ac.state === "running") {
    let node: AudioBufferSourceNode | null = null;
    let watchdog: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    // Ends this clip once, however it ends (played out, watchdog, or a
    // setup that threw before the node was even live), so the queue and
    // the wake word can't be left waiting. A stop or a new turn bumps the
    // generation, and then this is no longer the clip to finish.
    const done = () => {
      if (watchdog) clearTimeout(watchdog);
      if (settled || gen !== speech.gen) return;
      settled = true;
      releaseClip();
      speech.playing = false;
      void playNext(gen);
    };
    try {
      node = pb.ac.createBufferSource();
      node.buffer = shaped;
      node.connect(pb.analyser);
      speech.node = node;
      playbackRouted = true;
      endpointer.reset();
      st.setSpoken({ id: clip.entryId, start: clip.sentence.start, end: clip.sentence.end });
      st.setVoicePhase("speaking");
      node.onended = done;
      node.start();
      // If the context stalls (device change, sleep), move on rather than
      // leave the queue, and the wake word, waiting forever.
      const seconds = Number.isFinite(shaped.duration) ? shaped.duration : 30;
      watchdog = setTimeout(done, seconds * 1000 + 2_000);
    } catch {
      done();
    }
    return;
  }
  // Fallback (no running Web Audio): the browser's own rate change.
  const url = URL.createObjectURL(blob);
  const el = new Audio();
  el.setAttribute("playsinline", "");
  el.src = url;
  // Features → Jarvis speaking speed, read per clip: a change applies from
  // the next sentence. Pitch is kept so faster isn't squeakier.
  el.preservesPitch = true;
  (el as HTMLAudioElement & { webkitPreservesPitch?: boolean }).webkitPreservesPitch = true;
  el.defaultPlaybackRate = caps.rate;
  el.playbackRate = caps.rate;
  routeThroughAnalyser(el);
  speech.el = el;
  speech.url = url;
  endpointer.reset();
  st.setSpoken({ id: clip.entryId, start: clip.sentence.start, end: clip.sentence.end });
  st.setVoicePhase("speaking");
  const finished = () => {
    if (speech.el !== el) return;
    releaseClip();
    speech.playing = false;
    void playNext(gen);
  };
  el.onended = finished;
  el.onerror = finished;
  el.ontimeupdate = () => { if (!playbackRouted) jarvisLevel.bump(0.5); };
  try {
    await el.play();
  } catch {
    if (!speech.warned) {
      speech.warned = true;
      toast("Couldn't play the reply — click anywhere in Agorbis to allow sound", { variant: "warn" });
    }
    finished();
  }
}

function releaseClip(): void {
  const node = speech.node;
  if (node) {
    node.onended = null;
    try { node.stop(); } catch { /* already ended */ }
    try { node.disconnect(); } catch { /* already disconnected */ }
    speech.node = null;
  }
  const el = speech.el;
  if (el) {
    el.onended = null;
    el.onerror = null;
    el.ontimeupdate = null;
    try { el.pause(); } catch { /* already stopped */ }
  }
  speech.source?.disconnect();
  speech.source = null;
  if (speech.url) URL.revokeObjectURL(speech.url);
  speech.el = null;
  speech.url = "";
}

/** Stop speaking now and drop what is queued (barge-in, mute, close). */
export function stopSpeech(): void {
  speech.gen++;
  speech.abort?.abort();
  speech.abort = null;
  speech.queue = [];
  releaseClip();
  speech.playing = false;
  speech.drained = null;
  speech.warned = false;
  useJarvis.getState().setSpoken(null);
  syncAudio();
}

function syncAudio(): void {
  const active = speech.playing || speech.queue.length > 0;
  if (useJarvis.getState().audioActive !== active) useJarvis.setState({ audioActive: active });
}

function whenSpeechDrained(then: () => void): void {
  if (!speech.playing && !speech.queue.length) {
    then();
    return;
  }
  speech.drained = then;
}

/** The speaker toggle went off mid-answer: finish silently, then follow up. */
export function silenceSpeech(): void {
  const then = speech.drained;
  stopSpeech();
  then?.();
}

// ------------------------------------------------------------------ level

/** Beam level: playback while speaking, the mic while listening. */
function liveLevel(): number | null {
  if (speech.playing && playbackRouted && playback) {
    playback.analyser.getFloatTimeDomainData(playback.buf);
    return Math.min(1, frameRms(playback.buf) * 5);
  }
  if (speech.playing) return null; // simulated by ontimeupdate bumps
  if (mic && (capture === "waiting" || capture === "recording")) return mic.level;
  return null;
}
jarvisLevel.source = liveLevel;

// Live voice owns the mic in a channel: stand down when it starts.
useLiveVoice.subscribe((s, prev) => {
  if (s.scope && !prev.scope) {
    stopSpeech();
    stopListening();
  }
});

/** For tests and stories: what the loop is doing. */
export function voiceDebugState() {
  return { capture, micOpen: mic !== null, speaking: speech.playing, queued: speech.queue.length };
}
