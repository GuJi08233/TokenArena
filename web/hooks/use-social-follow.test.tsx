// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FollowTag } from "@/lib/social/follow-tags";
import { useSocialFollow } from "./use-social-follow";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mocks.push,
    refresh: mocks.refresh,
  }),
}));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

type ActGlobal = typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
  fetch: typeof fetch;
};

function Probe(props: {
  locale: string;
  username: string;
  initialFollowing: boolean;
  initialTag?: FollowTag | null;
}) {
  const state = useSocialFollow(props);

  return (
    <div
      data-following={String(state.following)}
      data-tag={state.tag ?? ""}
      data-error={state.error ?? ""}
    >
      <button
        type="button"
        data-action="toggle"
        onClick={state.handleFollowToggle}
      >
        toggle
      </button>
      <button
        type="button"
        data-action="tag-friend"
        onClick={() => state.handleTagChange("friend")}
      >
        friend
      </button>
    </div>
  );
}

describe("useSocialFollow", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = true;
    globalThis.fetch = fetchMock;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT;
  });

  function readState() {
    const node = container.firstElementChild as HTMLElement;
    return {
      following: node.dataset.following,
      tag: node.dataset.tag,
      error: node.dataset.error,
    };
  }

  it("syncs following and tag state when target props change", () => {
    act(() => {
      root.render(
        <Probe
          locale="en"
          username="alice"
          initialFollowing={true}
          initialTag="coworker"
        />,
      );
    });

    expect(readState()).toEqual({
      following: "true",
      tag: "coworker",
      error: "",
    });

    act(() => {
      root.render(
        <Probe
          locale="en"
          username="bob"
          initialFollowing={false}
          initialTag={null}
        />,
      );
    });

    expect(readState()).toEqual({
      following: "false",
      tag: "",
      error: "",
    });
  });

  it("redirects to login and returns early on 401 without mutating follow state", async () => {
    fetchMock.mockResolvedValue({ status: 401, ok: false } as Response);

    await act(async () => {
      root.render(
        <Probe
          locale="zh"
          username="alice"
          initialFollowing={false}
          initialTag={null}
        />,
      );
    });

    await act(async () => {
      (
        container.querySelector('[data-action="toggle"]') as HTMLButtonElement
      ).click();
    });

    expect(mocks.push).toHaveBeenCalledWith("/zh/login");
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(readState()).toEqual({
      following: "false",
      tag: "",
      error: "",
    });
  });

  it("redirects to login and returns early on 401 when updating tag", async () => {
    fetchMock.mockResolvedValue({ status: 401, ok: false } as Response);

    await act(async () => {
      root.render(
        <Probe
          locale="en"
          username="alice"
          initialFollowing={true}
          initialTag="coworker"
        />,
      );
    });

    await act(async () => {
      (
        container.querySelector(
          '[data-action="tag-friend"]',
        ) as HTMLButtonElement
      ).click();
    });

    expect(mocks.push).toHaveBeenCalledWith("/en/login");
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(readState()).toEqual({
      following: "true",
      tag: "coworker",
      error: "",
    });
  });

  it("updates follow and tag state on successful requests", async () => {
    fetchMock.mockResolvedValue({ status: 200, ok: true } as Response);

    await act(async () => {
      root.render(
        <Probe
          locale="en"
          username="alice"
          initialFollowing={false}
          initialTag={null}
        />,
      );
    });

    await act(async () => {
      (
        container.querySelector('[data-action="toggle"]') as HTMLButtonElement
      ).click();
    });

    expect(fetchMock).toHaveBeenCalledWith("/api/social/follows/alice", {
      method: "POST",
    });
    expect(readState().following).toBe("true");
    expect(mocks.refresh).toHaveBeenCalledTimes(1);

    await act(async () => {
      (
        container.querySelector(
          '[data-action="tag-friend"]',
        ) as HTMLButtonElement
      ).click();
    });

    expect(readState().tag).toBe("friend");
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });
});
