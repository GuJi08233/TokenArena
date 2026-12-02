"use client";

import { CircleHelp, Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";

type MetricDefinitionRow = {
  label: string;
  value: string;
};

type MetricDefinitionPopoverProps = {
  ariaLabel: string;
  title: string;
  paragraphs?: string[];
  rows?: MetricDefinitionRow[];
  icon?: "help" | "info";
};

export function MetricDefinitionPopover({
  ariaLabel,
  title,
  paragraphs = [],
  rows = [],
  icon = "help",
}: MetricDefinitionPopoverProps) {
  const Icon = icon === "info" ? Info : CircleHelp;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="size-5 text-muted-foreground hover:text-foreground"
          aria-label={ariaLabel}
        >
          <Icon className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 gap-2.5 p-3">
        <PopoverHeader>
          <PopoverTitle>{title}</PopoverTitle>
        </PopoverHeader>
        {paragraphs.map((paragraph) => (
          <PopoverDescription key={paragraph}>{paragraph}</PopoverDescription>
        ))}
        {rows.length > 0 ? (
          <div className="space-y-1.5 border-t border-border/60 pt-2">
            {rows.map((row) => (
              <div
                key={row.label}
                className="flex items-center justify-between gap-4 text-xs"
              >
                <span className="text-muted-foreground">{row.label}</span>
                <span className="font-medium text-foreground tabular-nums">
                  {row.value}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
