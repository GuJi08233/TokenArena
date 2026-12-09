// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AdminUserSwitcher } from "./admin-user-switcher";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  searchParams: new URLSearchParams("preset=30d&model=gpt-5.4"),
}));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => mocks.searchParams,
}));

vi.mock("@/i18n/navigation", () => ({
  Link: ({
    children,
    href,
    onClick,
  }: {
    children: React.ReactNode;
    href: string;
    onClick?: () => void;
  }) => (
    <a href={href} onClick={onClick}>
      {children}
    </a>
  ),
  useRouter: () => ({
    push: mocks.push,
  }),
}));

type ActGlobal = typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

function setInputValue(input: HTMLInputElement, value: string) {
  const valueSetter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  valueSetter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("AdminUserSwitcher", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.searchParams = new URLSearchParams("preset=30d&model=gpt-5.4");
    fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        users: [
          {
            id: "user-1",
            name: "Alice",
            username: "alice",
            email: "alice@example.com",
            role: "user",
            isEnvAdmin: false,
            activeWholeAccountExclusionId: null,
          },
          {
            id: "user-2",
            name: "Bob",
            username: "bob",
            email: "bob@example.com",
            role: "admin",
            isEnvAdmin: false,
            activeWholeAccountExclusionId: "excl-1",
          },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
    delete (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT;
  });

  it("loads users on open, strips leading @ when searching, and navigates while preserving range", async () => {
    act(() => {
      root.render(<AdminUserSwitcher activeUserId="user-1" mode="switch" />);
    });

    const trigger = container.querySelector("button") as HTMLButtonElement;
    expect(trigger.textContent).toContain("switchUserAction");

    await act(async () => {
      trigger.click();
      await vi.runAllTimersAsync();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/users?limit=15",
      expect.objectContaining({ cache: "no-store" }),
    );
    expect(document.body.textContent).toContain("@alice");
    expect(document.body.textContent).toContain("@bob");

    const searchInput = document.querySelector("input") as HTMLInputElement;
    await act(async () => {
      setInputValue(searchInput, "@bob");
      await vi.advanceTimersByTimeAsync(250);
    });

    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/admin/users?limit=15&q=bob",
      expect.objectContaining({ cache: "no-store" }),
    );

    const bobOption = Array.from(
      document.querySelectorAll('[role="option"]'),
    ).find((element) =>
      element.textContent?.includes("@bob"),
    ) as HTMLButtonElement;
    expect(bobOption).toBeDefined();

    await act(async () => {
      bobOption.click();
    });

    expect(mocks.push).toHaveBeenCalledWith(
      "/admin/users/user-2/usage?preset=30d",
    );
  });

  it("renders inspect label and shows error state when API fails", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false });

    act(() => {
      root.render(<AdminUserSwitcher mode="inspect" />);
    });

    const trigger = container.querySelector("button") as HTMLButtonElement;
    expect(trigger.textContent).toContain("inspectOtherAction");

    await act(async () => {
      trigger.click();
      await vi.runAllTimersAsync();
    });

    expect(document.body.textContent).toContain("switcherLoadFailed");
  });
});
