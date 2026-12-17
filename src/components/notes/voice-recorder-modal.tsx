"use client";

import { useEffect, useRef, useState } from "react";
import { Mic, Square, X } from "lucide-react";

export interface VoiceNotePayload {
  dataUrl: string;
  durationSec: number;
  mime: string;
  transcript: string;
}

interface VoiceRecorderModalProps {
  open: boolean;
  onClose: () => void;
  onInsert: (payload: VoiceNotePayload) => void;
}

const MAX_AUDIO_BYTES = 2_500_000;

interface SpeechRecLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: { results: ArrayLike<{ 0: { transcript: string } }> }) => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
}

function pickAudioMime(): string {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "";
  }
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  return candidates.find((mime) => MediaRecorder.isTypeSupported(mime)) ?? "";
}

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function VoiceRecorderModal({ open, onClose, onInsert }: VoiceRecorderModalProps) {
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [audioMime, setAudioMime] = useState("audio/webm");
  const [transcript, setTranscript] = useState("");
  const [enableLiveTranscript, setEnableLiveTranscript] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const speechRef = useRef<SpeechRecLike | null>(null);
  const startingRef = useRef(false);
  const openRef = useRef(open);
  const sessionIdRef = useRef(0);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  function stopTracks() {
    startingRef.current = false;
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (speechRef.current) {
      speechRef.current.onresult = null;
      try {
        if (typeof speechRef.current.abort === "function") {
          speechRef.current.abort();
        } else {
          speechRef.current.stop();
        }
      } catch {
        // ignore
      }
      speechRef.current = null;
    }
    if (recorderRef.current) {
      const rec = recorderRef.current;
      rec.ondataavailable = null;
      rec.onstop = null;
      if (rec.state !== "inactive") {
        try {
          rec.stop();
        } catch {
          // ignore
        }
      }
      recorderRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
  }

  useEffect(() => {
    openRef.current = open;
    sessionIdRef.current += 1;
    if (!open) {
      stopTracks();
      return;
    }
    queueMicrotask(() => {
      setRecording(false);
      setSeconds(0);
      setAudioUrl(null);
      setTranscript("");
      setError(null);
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      openRef.current = false;
      window.removeEventListener("keydown", onKeyDown, true);
      stopTracks();
    };
  }, [open]);

  if (!open) return null;

  async function startRecording() {
    if (startingRef.current || recording) return;
    setError(null);
    setAudioUrl(null);
    setTranscript("");
    setSeconds(0);

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setError("Audio recording is not supported in this browser.");
      return;
    }

    startingRef.current = true;
    const sessionId = sessionIdRef.current;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      startingRef.current = false;
      if (!openRef.current || sessionIdRef.current !== sessionId) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      streamRef.current = stream;
      const mime = pickAudioMime();
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        if (!openRef.current || sessionIdRef.current !== sessionId) return;
        const finalMime = recorder.mimeType || mime || "audio/webm";
        const baseMime = finalMime.split(";")[0].trim() || "audio/webm";
        const blob = new Blob(chunksRef.current, { type: baseMime });
        stopTracks();
        setRecording(false);
        if (blob.size > MAX_AUDIO_BYTES) {
          setError("Recording exceeds 2.5 MB limit. Try a shorter clip.");
          return;
        }
        const reader = new FileReader();
        reader.onload = () => {
          if (!openRef.current || sessionIdRef.current !== sessionId) return;
          if (typeof reader.result === "string") {
            setAudioMime(baseMime);
            setAudioUrl(reader.result);
          }
        };
        reader.readAsDataURL(blob);
      };

      recorderRef.current = recorder;
      recorder.start(250);
      setRecording(true);
      timerRef.current = window.setInterval(() => {
        setSeconds((prev) => prev + 1);
      }, 1000);

      // Opt-in live browser speech-to-text preview (off by default for privacy)
      if (enableLiveTranscript) {
        const w = window as unknown as {
          SpeechRecognition?: new () => SpeechRecLike;
          webkitSpeechRecognition?: new () => SpeechRecLike;
        };
        const Rec = w.SpeechRecognition ?? w.webkitSpeechRecognition;
        if (Rec) {
          try {
            const rec = new Rec();
            rec.continuous = true;
            rec.interimResults = true;
            rec.lang = navigator.language || "id-ID";
            rec.onresult = (ev) => {
              const parts: string[] = [];
              for (let i = 0; i < ev.results.length; i += 1) {
                parts.push(ev.results[i][0].transcript);
              }
              setTranscript(parts.join(" ").trim());
            };
            rec.start();
            speechRef.current = rec;
          } catch {
            // SpeechRecognition optional
          }
        }
      }
    } catch {
      startingRef.current = false;
      stopTracks();
      setError("Microphone permission denied or unavailable.");
    }
  }

  function stopRecording() {
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      recorderRef.current.stop();
    } else {
      stopTracks();
      setRecording(false);
    }
  }

  function handleInsert() {
    if (!audioUrl) return;
    onInsert({
      dataUrl: audioUrl,
      durationSec: seconds,
      mime: audioMime,
      transcript: transcript.trim(),
    });
    onClose();
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Voice note recorder">
      <div className="voice-modal">
        <header className="sketch-modal-header">
          <div className="sketch-modal-title">
            <Mic aria-hidden="true" />
            <span>Voice Note</span>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close voice note">
            <X aria-hidden="true" />
          </button>
        </header>

        <div className="voice-modal-body">
          <div className={recording ? "voice-timer is-recording" : "voice-timer"}>
            <span className="voice-dot" aria-hidden="true" />
            <span className="num">{formatDuration(seconds)}</span>
          </div>

          {!recording ? (
            <>
              <button type="button" className="primary-button voice-record-btn" onClick={startRecording}>
                <Mic aria-hidden="true" /> {audioUrl ? "Record Again" : "Start Recording"}
              </button>
              <label className="voice-transcript-optin">
                <input
                  type="checkbox"
                  checked={enableLiveTranscript}
                  onChange={(event) => setEnableLiveTranscript(event.target.checked)}
                />
                <span>Live transcript preview (uses browser speech service)</span>
              </label>
            </>
          ) : (
            <button type="button" className="danger-button voice-record-btn" onClick={stopRecording}>
              <Square aria-hidden="true" /> Stop
            </button>
          )}

          {audioUrl ? <audio className="voice-preview-audio" controls src={audioUrl} /> : null}

          {transcript ? (
            <div className="voice-transcript-preview">
              <strong>Transcript preview:</strong>
              <p>{transcript}</p>
            </div>
          ) : null}

          {error ? <p className="inline-error">{error}</p> : null}
        </div>

        <footer className="sketch-modal-footer">
          <button type="button" className="secondary-button" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            onClick={handleInsert}
            disabled={!audioUrl || recording}
          >
            Insert Voice Note
          </button>
        </footer>
      </div>
    </div>
  );
}
