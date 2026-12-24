// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { AdminModerationQueue } from "./admin-moderation-queue";

vi.mock("next-intl", () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
vi.mock("@/i18n/navigation", () => ({ Link: "a" }));

afterEach(() => vi.unstubAllGlobals());

it("submits the displayed evidence, then refreshes a conflict without approving the replacement", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const review = {
    id: "review-1",
    inputHash: "a".repeat(64),
    updatedAt: "2026-04-01T12:00:00.000Z",
    userId: "user-1",
    user: { username: "alice", name: "Alice" },
    status: "pending_review",
    source: "codex",
    triggeredReason: "batch_total_tokens_ge_50m",
    featuresJson: {},
    providerResultsJson: [],
    consensusVerdict: "uncertain",
    maxQuarantineProb: 0,
    votesQuarantine: 0,
    modelCount: 0,
  };
  const replacement = {
    ...review,
    inputHash: "b".repeat(64),
    updatedAt: "2026-04-01T12:01:00.000Z",
    status: "quarantined",
    featuresJson: { retainedQuarantine: {} },
  };
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ reviews: [review] }))
    .mockResolvedValueOnce(
      Response.json({ error: "REVIEW_CONFLICT" }, { status: 409 }),
    )
    .mockResolvedValueOnce(Response.json({ reviews: [replacement] }));
  vi.stubGlobal("fetch", fetchMock);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<AdminModerationQueue />));
    const approve = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("moderationQueue.approveAction"),
    );
    expect(approve).toBeDefined();
    await act(async () => approve?.click());
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/admin/moderation/reviews/review-1",
      expect.objectContaining({ method: "POST" }),
    );
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      action: "approve",
      inputHash: review.inputHash,
      updatedAt: review.updatedAt,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain("moderationQueue.reviewConflict");
    expect(container.textContent).toContain(
      "moderationQueue.retainedQuarantine",
    );
  } finally {
    act(() => root.unmount());
  }
});
