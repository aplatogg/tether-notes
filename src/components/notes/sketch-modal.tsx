"use client";

import { useEffect, useRef, useState } from "react";
import { Eraser, PenTool, Trash2, Undo2, X } from "lucide-react";

interface SketchModalProps {
  open: boolean;
  onClose: () => void;
  onInsert: (dataUrl: string) => void;
}

interface Stroke {
  color: string;
  size: number;
  eraser: boolean;
  points: Array<{ x: number; y: number }>;
}

const PEN_COLORS = ["#142126", "#0f766e", "#d97706", "#dc2626", "#2563eb"];
const PEN_SIZES = [2, 4, 8];

export function SketchModal({ open, onClose, onInsert }: SketchModalProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const strokesRef = useRef<Stroke[]>([]);
  const activeStrokeRef = useRef<Stroke | null>(null);
  const [color, setColor] = useState(PEN_COLORS[0]);
  const [size, setSize] = useState(PEN_SIZES[1]);
  const [eraser, setEraser] = useState(false);
  const [hasStrokes, setHasStrokes] = useState(false);

  function redrawAll() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    for (const stroke of strokesRef.current) {
      if (stroke.points.length === 0) continue;
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.strokeStyle = stroke.eraser ? "#ffffff" : stroke.color;
      ctx.lineWidth = stroke.eraser ? stroke.size * 3 : stroke.size;
      ctx.beginPath();
      ctx.moveTo(stroke.points[0].x, stroke.points[0].y);
      for (let i = 1; i < stroke.points.length; i += 1) {
        ctx.lineTo(stroke.points[i].x, stroke.points[i].y);
      }
      if (stroke.points.length === 1) {
        ctx.lineTo(stroke.points[0].x + 0.01, stroke.points[0].y + 0.01);
      }
      ctx.stroke();
      ctx.restore();
    }
  }

  const activePointerIdRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) return;
    strokesRef.current = [];
    activeStrokeRef.current = null;
    activePointerIdRef.current = null;
    queueMicrotask(() => setHasStrokes(false));
    const timer = window.setTimeout(redrawAll, 0);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      activePointerIdRef.current = null;
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  if (!open) return null;

  function pointFromEvent(event: React.PointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * canvas.width,
      y: ((event.clientY - rect.top) / rect.height) * canvas.height,
    };
  }

  function drawSegment(
    from: { x: number; y: number },
    to: { x: number; y: number },
    stroke: Stroke,
  ) {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = stroke.eraser ? "#ffffff" : stroke.color;
    ctx.lineWidth = stroke.eraser ? stroke.size * 3 : stroke.size;
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x === from.x && to.y === from.y ? to.x + 0.01 : to.x, to.y);
    ctx.stroke();
    ctx.restore();
  }

  function handlePointerDown(event: React.PointerEvent<HTMLCanvasElement>) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (activePointerIdRef.current !== null) return;
    activePointerIdRef.current = event.pointerId;
    event.currentTarget.setPointerCapture(event.pointerId);
    const pt = pointFromEvent(event);
    const stroke: Stroke = { color, size, eraser, points: [pt] };
    activeStrokeRef.current = stroke;
    strokesRef.current.push(stroke);
    setHasStrokes(true);
    drawSegment(pt, pt, stroke);
  }

  function handlePointerMove(event: React.PointerEvent<HTMLCanvasElement>) {
    if (activePointerIdRef.current !== event.pointerId) return;
    const stroke = activeStrokeRef.current;
    if (!stroke) return;
    const prev = stroke.points[stroke.points.length - 1] ?? pointFromEvent(event);
    const next = pointFromEvent(event);
    stroke.points.push(next);
    drawSegment(prev, next, stroke);
  }

  function handlePointerUp(event: React.PointerEvent<HTMLCanvasElement>) {
    if (activePointerIdRef.current !== event.pointerId) return;
    activePointerIdRef.current = null;
    activeStrokeRef.current = null;
  }

  function handleUndo() {
    if (strokesRef.current.length === 0) return;
    strokesRef.current.pop();
    setHasStrokes(strokesRef.current.length > 0);
    redrawAll();
  }

  function handleClear() {
    strokesRef.current = [];
    activeStrokeRef.current = null;
    activePointerIdRef.current = null;
    setHasStrokes(false);
    redrawAll();
  }

  function handleInsert() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    onInsert(canvas.toDataURL("image/png"));
    onClose();
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Sketch drawing">
      <div className="sketch-modal">
        <header className="sketch-modal-header">
          <div className="sketch-modal-title">
            <PenTool aria-hidden="true" />
            <span>Sketch</span>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close sketch">
            <X aria-hidden="true" />
          </button>
        </header>

        <div className="sketch-toolbar">
          <div className="sketch-colors" role="group" aria-label="Pen colors">
            {PEN_COLORS.map((swatch) => (
              <button
                key={swatch}
                type="button"
                className={!eraser && color === swatch ? "sketch-swatch is-active" : "sketch-swatch"}
                style={{ backgroundColor: swatch }}
                aria-label={`Color ${swatch}`}
                onClick={() => {
                  setColor(swatch);
                  setEraser(false);
                }}
              />
            ))}
          </div>

          <div className="sketch-sizes" role="group" aria-label="Stroke size">
            {PEN_SIZES.map((w) => (
              <button
                key={w}
                type="button"
                className={size === w ? "sketch-size-btn is-active" : "sketch-size-btn"}
                onClick={() => setSize(w)}
                aria-label={`Size ${w}`}
              >
                <span style={{ width: w + 4, height: w + 4 }} />
              </button>
            ))}
          </div>

          <div className="sketch-actions">
            <button
              type="button"
              className={eraser ? "icon-button is-active" : "icon-button"}
              onClick={() => setEraser((prev) => !prev)}
              title="Eraser"
              aria-label="Eraser"
            >
              <Eraser aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-button"
              onClick={handleUndo}
              disabled={!hasStrokes}
              title="Undo stroke"
              aria-label="Undo stroke"
            >
              <Undo2 aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-button"
              onClick={handleClear}
              disabled={!hasStrokes}
              title="Clear canvas"
              aria-label="Clear canvas"
            >
              <Trash2 aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="sketch-canvas-wrap">
          <canvas
            ref={canvasRef}
            width={960}
            height={580}
            className="sketch-canvas"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onLostPointerCapture={handlePointerUp}
          />
        </div>

        <footer className="sketch-modal-footer">
          <button type="button" className="secondary-button" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            onClick={handleInsert}
            disabled={!hasStrokes}
          >
            Insert Sketch
          </button>
        </footer>
      </div>
    </div>
  );
}
