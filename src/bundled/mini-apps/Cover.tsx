import { useEffect, useRef } from "react";
import styles from "./MiniApp.module.css";
import { useLook } from "./look";

/** Any change in the code gives other numbers, and another cover. */
function numbers(code: string) {
  let next = 2166136261;
  for (let at = 0; at < code.length; at++)
    next = Math.imul(next ^ code.charCodeAt(at), 16777619);
  return () => {
    next = (Math.imul(next, 1664525) + 1013904223) >>> 0;
    return next / 2 ** 32;
  };
}

function draw(canvas: HTMLCanvasElement, code: string) {
  const { clientWidth: wide, clientHeight: high } = canvas;
  const context = canvas.getContext("2d");
  if (!context || !wide || !high) return;
  canvas.width = wide * devicePixelRatio;
  canvas.height = high * devicePixelRatio;
  context.scale(devicePixelRatio, devicePixelRatio);
  const random = numbers(code);
  const waves = Array.from({ length: 4 }, () => {
    const angle = random() * 2 * Math.PI;
    const often = (0.008 + random() * 0.016) * 1.7;
    return {
      x: Math.cos(angle) * often,
      y: Math.sin(angle) * 1.6 * often,
      from: random() * 2 * Math.PI,
    };
  });
  const { color: ink, outlineColor: accent } = getComputedStyle(canvas);
  const step = 9;
  // Behind the words when there is no room beside them.
  const faint = wide < 360 ? 0.35 : 1;
  let row = 0;
  for (let y = step / 2; y < high; y += step * 0.866, row++)
    for (let x = (row % 2) * (step / 2); x < wide; x += step) {
      let sum = 0;
      for (const wave of waves)
        sum += Math.sin(x * wave.x + y * wave.y + wave.from);
      const strength = (sum / waves.length) * 1.3 + 0.5;
      // Clear on the left, where the words are.
      const edge = Math.min(1, Math.max(0, (x / wide - 0.3) / 0.45));
      const size = Math.min(1, Math.max(0, strength)) * edge;
      if (size < 0.04) continue;
      const bright = strength > 0.78;
      context.globalAlpha = (0.3 + size * 0.7) * faint * (bright ? 1 : 0.6);
      context.fillStyle = bright ? accent : ink;
      context.beginPath();
      context.arc(x, y, size * step * 0.44, 0, 2 * Math.PI);
      context.fill();
    }
}

/** A dot pattern Buzz works out from the code, never drawn by it. */
export function Cover({ code }: { code: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const look = useLook();
  // biome-ignore lint/correctness/useExhaustiveDependencies: colors follow the look
  useEffect(() => {
    const node = canvas.current;
    if (!node) return;
    const sized = new ResizeObserver(() => draw(node, code));
    sized.observe(node);
    return () => sized.disconnect();
  }, [code, look]);
  return (
    <div aria-hidden="true">
      <canvas ref={canvas} className={styles.cover} />
    </div>
  );
}
