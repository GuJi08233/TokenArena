"use client";

import dynamic from "next/dynamic";
import { Component, type ReactNode, useEffect, useState } from "react";

const Dither = dynamic(() => import("@/components/Dither"), {
  ssr: false,
  loading: () => null,
});

/** Grayscale (R=G=B) for dark login; shader mixes black → this tone. */
const WAVE_COLOR: [number, number, number] = [0.34, 0.34, 0.34];

class DitherErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) {
      return null;
    }

    return this.props.children;
  }
}

/**
 * Full-viewport dither shader background for auth screens.
 * WebGL is client-only; the canvas is loaded dynamically.
 */
export function LoginDitherBackground() {
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);

  useEffect(() => {
    const mediaQuery = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!mediaQuery) {
      return;
    }

    setPrefersReducedMotion(mediaQuery.matches);
    const handleChange = (event: MediaQueryListEvent) => {
      setPrefersReducedMotion(event.matches);
    };
    mediaQuery.addEventListener("change", handleChange);

    return () => {
      mediaQuery.removeEventListener("change", handleChange);
    };
  }, []);

  return (
    <div
      className="pointer-events-none fixed inset-0 z-0 isolate bg-neutral-950"
      aria-hidden
    >
      <DitherErrorBoundary>
        <Dither
          colorNum={4}
          disableAnimation={prefersReducedMotion}
          enableMouseInteraction={false}
          mouseRadius={1}
          pixelSize={2}
          waveAmplitude={0.32}
          waveColor={WAVE_COLOR}
          waveFrequency={2.8}
          waveSpeed={0.045}
        />
      </DitherErrorBoundary>
    </div>
  );
}
