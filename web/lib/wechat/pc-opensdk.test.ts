import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getWechatShareRequestBody,
  getWechatShareSupport,
  mapWechatShareErrorCode,
  shareLinkToWechat,
} from "./pc-opensdk";

describe("pc opensdk helpers", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("detects https sdk support", () => {
    expect(
      getWechatShareSupport({
        locale: "zh",
        sdkLoaded: true,
        protocol: "https:",
        hostname: "tokenarena.example",
      }),
    ).toMatchObject({
      locale: "zh",
      isHttps: true,
      sdkLoaded: true,
      supported: true,
    });
  });

  it("maps common error codes to localized messages", () => {
    expect(mapWechatShareErrorCode(-11033, "zh")).toContain("HTTPS");
    expect(mapWechatShareErrorCode(-11036, "en")).toContain("PC WeChat");
  });

  it("detects localhost hostname as not a production host", () => {
    const localhost = getWechatShareSupport({
      locale: "en",
      sdkLoaded: true,
      protocol: "https:",
      hostname: "localhost",
    });
    expect(localhost.isLocalhost).toBe(true);
    expect(localhost.isHttps).toBe(true);

    const loopback = getWechatShareSupport({
      locale: "en",
      sdkLoaded: true,
      protocol: "https:",
      hostname: "127.0.0.1",
    });
    expect(loopback.isLocalhost).toBe(true);

    const normal = getWechatShareSupport({
      locale: "en",
      sdkLoaded: true,
      protocol: "https:",
      hostname: "tokenarena.example",
    });
    expect(normal.isLocalhost).toBe(false);
  });

  it("reports non-HTTPS protocol as not supported", () => {
    const result = getWechatShareSupport({
      locale: "en",
      sdkLoaded: true,
      protocol: "http:",
      hostname: "tokenarena.example",
    });
    expect(result.isHttps).toBe(false);
    expect(result.supported).toBe(false);
  });

  it("reports sdkLoaded=false as not supported", () => {
    const result = getWechatShareSupport({
      locale: "en",
      sdkLoaded: false,
      protocol: "https:",
      hostname: "tokenarena.example",
    });
    expect(result.sdkLoaded).toBe(false);
    expect(result.supported).toBe(false);
  });

  it("maps additional error codes and unknown codes", () => {
    expect(mapWechatShareErrorCode(-11034, "en")).toContain(
      "does not have WeChat share permission",
    );
    expect(mapWechatShareErrorCode(-11034, "zh")).toContain("分享权限");

    expect(mapWechatShareErrorCode(-11032, "en")).toContain("not registered");
    expect(mapWechatShareErrorCode(-11032, "zh")).toContain("域名");

    expect(mapWechatShareErrorCode(-11037, "en")).toBe(
      "WeChat share failed. Please try again.",
    );
    expect(mapWechatShareErrorCode(-11037, "zh")).toBe(
      "微信分享失败，请稍后重试。",
    );

    expect(mapWechatShareErrorCode(0, "en")).toBe(
      "WeChat share failed. Please try again.",
    );
  });

  it("getWechatShareRequestBody returns source and locale", () => {
    const body = getWechatShareRequestBody({
      source: "chat",
      locale: "zh",
    });
    expect(body).toEqual({ source: "chat", locale: "zh" });
  });

  it("restores sdk.onReady on timeout so listeners do not leak", async () => {
    vi.useFakeTimers();
    const originalOnReady = vi.fn();
    const shareLink = vi.fn().mockResolvedValue({ errcode: 0, errmsg: "ok" });
    const fakeWindow = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      wxopensdk: {
        ready: false,
        onReady: originalOnReady,
        shareLink,
      },
    };
    vi.stubGlobal("window", fakeWindow);

    const pending = shareLinkToWechat({
      appid: "wx_1",
      ticket: "t_1",
      url: "https://tokenarena.example/en/u/alice",
      title: "Alice",
      desc: "Bio",
      thumburl: "https://tokenarena.example/logo_green.svg",
      source: "chat",
      timeout: 30000,
    });

    expect(fakeWindow.wxopensdk.onReady).not.toBe(originalOnReady);
    const assertion = expect(pending).rejects.toThrow("timeout");
    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;

    // The previous handler must be restored so retries never stack wrappers.
    expect(fakeWindow.wxopensdk.onReady).toBe(originalOnReady);
  });
});
