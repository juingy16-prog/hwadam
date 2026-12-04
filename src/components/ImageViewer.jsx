import { useCallback, useEffect, useRef, useState } from 'react';
import { X, ZoomIn, ZoomOut, RotateCcw, ExternalLink } from 'lucide-react';

const MIN_SCALE = 1;
const MAX_SCALE = 6;
const STEP      = 1.5;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * 이미지 크게 보기 팝업
 * - PC: 마우스 휠 확대/축소, 드래그로 이동, 더블클릭 확대
 * - 모바일: 두 손가락 핀치 확대, 드래그로 이동, 더블탭 확대
 * - ESC / 배경 클릭 / X 버튼으로 닫기
 */
export default function ImageViewer({ src, onClose }) {
  const [view, setView] = useState({ s: 1, x: 0, y: 0 });
  const [gesturing, setGesturing] = useState(false);   // 누르고 있는 동안엔 애니메이션 끔
  const stageRef   = useRef(null);
  const imgRef     = useRef(null);
  const pointers   = useRef(new Map());
  const pinch      = useRef(null);   // { dist, cx, cy }
  const tap        = useRef({ moved: false, target: null, last: 0 });

  // 이미지가 화면 밖으로 날아가지 않도록 이동 범위 제한
  const fit = useCallback((v) => {
    const stage = stageRef.current, img = imgRef.current;
    if (!stage || !img || v.s <= MIN_SCALE) return { s: MIN_SCALE, x: 0, y: 0 };
    const maxX = Math.max(0, (img.offsetWidth  * v.s - stage.clientWidth)  / 2);
    const maxY = Math.max(0, (img.offsetHeight * v.s - stage.clientHeight) / 2);
    return { s: v.s, x: clamp(v.x, -maxX, maxX), y: clamp(v.y, -maxY, maxY) };
  }, []);

  // 화면 좌표 → 스테이지 중심 기준 좌표
  const toStage = useCallback((clientX, clientY) => {
    const r = stageRef.current.getBoundingClientRect();
    return { px: clientX - r.left - r.width / 2, py: clientY - r.top - r.height / 2 };
  }, []);

  // (px, py) 지점을 고정한 채로 배율 변경
  const zoomBy = useCallback((factor, px = 0, py = 0) => {
    setView((v) => {
      const s = clamp(v.s * factor, MIN_SCALE, MAX_SCALE);
      const k = s / v.s;
      return fit({ s, x: px - (px - v.x) * k, y: py - (py - v.y) * k });
    });
  }, [fit]);

  const reset = useCallback(() => setView({ s: 1, x: 0, y: 0 }), []);

  // 키보드
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === '+' || e.key === '=') zoomBy(STEP);
      else if (e.key === '-') zoomBy(1 / STEP);
      else if (e.key === '0') reset();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, zoomBy, reset]);

  // 마우스 휠 (preventDefault 하려면 passive:false 로 직접 등록해야 함)
  useEffect(() => {
    const el = stageRef.current;
    const onWheel = (e) => {
      e.preventDefault();
      const { px, py } = toStage(e.clientX, e.clientY);
      zoomBy(Math.exp(-e.deltaY * 0.0015), px, py);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [toStage, zoomBy]);

  function pinchInfo() {
    const [a, b] = [...pointers.current.values()];
    const { px, py } = toStage((a.x + b.x) / 2, (a.y + b.y) / 2);
    return { dist: Math.hypot(a.x - b.x, a.y - b.y), cx: px, cy: py };
  }

  function onPointerDown(e) {
    stageRef.current.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    setGesturing(true);
    if (pointers.current.size === 1) tap.current = { ...tap.current, moved: false, target: e.target };
    if (pointers.current.size === 2) { pinch.current = pinchInfo(); tap.current.moved = true; }
  }

  function onPointerMove(e) {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    const cur = { x: e.clientX, y: e.clientY };
    pointers.current.set(e.pointerId, cur);

    if (pointers.current.size >= 2 && pinch.current) {
      // 핀치: 배율 + 두 손가락 중심 이동
      const next = pinchInfo();
      const p0 = pinch.current;
      setView((v) => {
        const s = clamp(v.s * (next.dist / p0.dist), MIN_SCALE, MAX_SCALE);
        const k = s / v.s;
        return fit({
          s,
          x: next.cx - (p0.cx - v.x) * k,
          y: next.cy - (p0.cy - v.y) * k,
        });
      });
      pinch.current = next;
      return;
    }

    const dx = cur.x - prev.x, dy = cur.y - prev.y;
    if (Math.abs(dx) + Math.abs(dy) > 2) tap.current.moved = true;
    setView((v) => (v.s > MIN_SCALE ? fit({ ...v, x: v.x + dx, y: v.y + dy }) : v));
  }

  function onPointerUp(e) {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    if (pointers.current.size === 0) setGesturing(false);
    if (pointers.current.size > 0 || tap.current.moved) return;

    // 탭(클릭) 처리
    const onImage = tap.current.target === imgRef.current;
    const now = Date.now();
    if (onImage) {
      if (now - tap.current.last < 300) {
        // 더블탭: 확대 ↔ 원래대로
        const { px, py } = toStage(e.clientX, e.clientY);
        setView((v) => {
          if (v.s > MIN_SCALE) return { s: 1, x: 0, y: 0 };
          const s = 2.5;
          return fit({ s, x: px - px * s, y: py - py * s });
        });
        tap.current.last = 0;
      } else {
        tap.current.last = now;
      }
    } else {
      onClose();   // 배경 탭 → 닫기
    }
  }

  return (
    <div className="fixed inset-0 z-[60] bg-black/90 backdrop-blur-sm flex flex-col animate-fade-in select-none">
      {/* 상단 바 */}
      <div className="flex items-center justify-end gap-1 p-3 shrink-0">
        <a href={src} target="_blank" rel="noreferrer" title="원본 열기"
          className="p-2 rounded-lg text-zinc-300 hover:text-white hover:bg-white/10 transition-colors">
          <ExternalLink className="w-5 h-5" />
        </a>
        <button onClick={onClose} title="닫기 (ESC)"
          className="p-2 rounded-lg text-zinc-300 hover:text-white hover:bg-white/10 transition-colors">
          <X className="w-6 h-6" />
        </button>
      </div>

      {/* 이미지 영역 */}
      <div
        ref={stageRef}
        className="relative flex-1 overflow-hidden flex items-center justify-center"
        style={{ touchAction: 'none', cursor: view.s > 1 ? 'grab' : 'zoom-in' }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <img
          ref={imgRef}
          src={src}
          alt="확대 이미지"
          draggable={false}
          className="max-w-full max-h-full object-contain will-change-transform"
          style={{
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})`,
            transition: gesturing ? 'none' : 'transform 120ms ease-out',
          }}
        />
      </div>

      {/* 하단 확대 컨트롤 */}
      <div className="flex items-center justify-center gap-2 p-4 shrink-0">
        <button onClick={() => zoomBy(1 / STEP)} disabled={view.s <= MIN_SCALE} title="축소"
          className="p-2.5 rounded-full bg-white/10 text-white hover:bg-white/20 disabled:opacity-30 transition-colors">
          <ZoomOut className="w-5 h-5" />
        </button>
        <span className="w-14 text-center text-xs text-zinc-300 tabular-nums">
          {Math.round(view.s * 100)}%
        </span>
        <button onClick={() => zoomBy(STEP)} disabled={view.s >= MAX_SCALE} title="확대"
          className="p-2.5 rounded-full bg-white/10 text-white hover:bg-white/20 disabled:opacity-30 transition-colors">
          <ZoomIn className="w-5 h-5" />
        </button>
        <button onClick={reset} disabled={view.s === 1} title="원래 크기"
          className="p-2.5 rounded-full bg-white/10 text-white hover:bg-white/20 disabled:opacity-30 transition-colors ml-2">
          <RotateCcw className="w-5 h-5" />
        </button>
      </div>
    </div>
  );
}
