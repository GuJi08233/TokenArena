"use client";

import { ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";

import { cn } from "@/lib/utils";

type CollapsibleSectionProps = {
  title: string;
  description?: string;
  countLabel?: string;
  headerAction?: ReactNode;
  defaultOpen?: boolean;
  className?: string;
  contentClassName?: string;
  children: ReactNode;
};

export function CollapsibleSection({
  title,
  description,
  countLabel,
  headerAction,
  defaultOpen = false,
  className,
  contentClassName,
  children,
}: CollapsibleSectionProps) {
  // react-doctor-disable-next-line react-doctor/no-derived-useState -- toggle button, initial value from prop
  const [isOpen, setIsOpen] = useState(defaultOpen);

  return (
    <section
      className={cn(
        "overflow-hidden rounded-2xl bg-card text-card-foreground ring-1 ring-foreground/10",
        className,
      )}
    >
      <div className="flex w-full items-center justify-between gap-3 px-4 py-3 sm:px-6">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          onClick={() => setIsOpen((current) => !current)}
          aria-expanded={isOpen}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 className="text-base leading-none font-medium">{title}</h2>
            {description ? (
              <span className="text-xs text-muted-foreground">
                {description}
              </span>
            ) : null}
            {countLabel ? (
              <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground tabular-nums">
                {countLabel}
              </span>
            ) : null}
          </div>
        </button>

        <div className="flex shrink-0 items-center gap-2">
          {headerAction}
          <button
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-border/60 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
            onClick={() => setIsOpen((current) => !current)}
          >
            <ChevronDown
              className={cn(
                "size-3.5 transition-transform",
                isOpen && "rotate-180",
              )}
            />
          </button>
        </div>
      </div>

      {isOpen ? (
        <div
          className={cn(
            "border-t border-border/60 px-4 py-3 sm:px-6",
            contentClassName,
          )}
        >
          {children}
        </div>
      ) : null}
    </section>
  );
}
