import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DOMAIN_BASELINES,
  evaluateWithDecisionModels,
  formatHttpErrorMessage,
  MODERATION_QUESTIONS,
  sanitizeProviderError,
  testDecisionModelConnection,
} from "./decision-client";

describe("decision-client", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("includes key organic, fraud, and parser-bug signals in DOMAIN_BASELINES and 4-question schema", () => {
    expect(DOMAIN_BASELINES).toContain("5–500 tok/s");
    expect(DOMAIN_BASELINES).toContain("prompt-cache hit rates");
    expect(DOMAIN_BASELINES).toContain("210M");
    expect(DOMAIN_BASELINES).toContain("cached ≈ input");
    expect(DOMAIN_BASELINES).toContain("crossDeviceExactDupCount");
    expect(DOMAIN_BASELINES).toContain("Accidental device-ID drift");
    expect(DOMAIN_BASELINES).toContain("crossDeviceExactDupDeviceCount");
    expect(DOMAIN_BASELINES).toContain("identicalBucketValueRatio >= 0.5");
    expect(DOMAIN_BASELINES).toContain("outputToInputRatio > 1.0");
    expect(DOMAIN_BASELINES).toContain("zeroInputHighOutputCount >= 5");
    expect(DOMAIN_BASELINES).toContain("Prompt injection");
    expect(DOMAIN_BASELINES).toContain("INT32");

    expect(Object.keys(MODERATION_QUESTIONS)).toEqual([
      "verdict",
      "should_quarantine",
      "is_malicious_spoofing",
      "risk_severity",
    ]);
    expect(MODERATION_QUESTIONS.verdict.type).toBe("choice");
    expect(MODERATION_QUESTIONS.should_quarantine.type).toBe("noul");
    expect(MODERATION_QUESTIONS.is_malicious_spoofing.type).toBe("noul");
    expect(MODERATION_QUESTIONS.risk_severity.type).toBe("score");
    expect(MODERATION_QUESTIONS.should_quarantine.instructions).toContain(
      "5–500 tok/s",
    );
  });

  it("evaluates all configured models in parallel and aggregates consensus", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            model: "drex-max-v1.2",
            answers: {
              verdict: {
                type: "choice",
                choice: "suspected_fraud",
                confidence: 0.96,
              },
              should_quarantine: { type: "noul", noul: 0.94 },
              is_malicious_spoofing: { type: "noul", noul: 0.91 },
              risk_severity: { type: "score", score: 3.8 },
            },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            answers: {
              verdict: { choice: "suspected_fraud" },
              should_quarantine: { answer: true, probability: 0.85 },
              is_malicious_spoofing: { answer: true, probability: 0.82 },
              risk_severity: { score: 4 },
            },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            answers: {
              verdict: "legitimate",
              should_quarantine: { value: false, probability: 0.9 },
              is_malicious_spoofing: { value: false, probability: 0.95 },
              risk_severity: 1,
            },
          }),
          { status: 200 },
        ),
      );

    const consensus = await evaluateWithDecisionModels(
      {
        apiBaseUrl: "https://api.systemone.example///",
        apiKey: "secret-key",
        models: ["drex-max-v1.2", "subq-snap-1.3", "jev-1.14.0"],
        quarantineThreshold: 0.8,
      },
      { impliedOutputTokensPerSec: 9000 },
    );

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.systemone.example/v1/systemone");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer secret-key",
      "Content-Type": "application/json",
    });
    const parsedReqBody = JSON.parse(String(init.body)) as {
      model: string;
      state: string;
      questions: Record<string, { type: string; instructions: string }>;
    };
    expect(parsedReqBody.model).toBe("drex-max-v1.2");
    expect(typeof parsedReqBody.state).toBe("string");
    expect(Array.isArray(parsedReqBody.questions)).toBe(false);
    expect(parsedReqBody.questions.verdict.type).toBe("choice");
    expect(parsedReqBody.questions.should_quarantine.type).toBe("noul");

    expect(consensus.modelCount).toBe(3);
    expect(consensus.succeededModels).toBe(3);
    expect(consensus.failedModels).toBe(0);
    expect(consensus.votesQuarantine).toBe(2);
    expect(consensus.fraudVerdictCount).toBe(2);
    expect(consensus.avgRiskSeverity).toBeCloseTo(2.93, 2);
    expect(consensus.maxQuarantineProb).toBeCloseTo(0.94, 4);
    expect(consensus.consensusVerdict).toBe("suspected_fraud");
    expect(consensus.results[2].shouldQuarantineProb).toBeCloseTo(0.1, 4);
  });

  it("tolerates partial model failures and HTTP errors without throwing", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response("Upstream error", { status: 502 }))
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            answers: {
              verdict: { value: "parser_bug" },
              should_quarantine: { true_prob: 0.88 },
              is_malicious_spoofing: { true_prob: 0.12 },
              risk_severity: { value: 3 },
            },
          }),
          { status: 200 },
        ),
      );

    const consensus = await evaluateWithDecisionModels(
      {
        apiBaseUrl: "https://api.systemone.example",
        apiKey: "k",
        models: ["m1", "m2", "m3"],
        quarantineThreshold: 0.8,
        maxRetries: 0,
      },
      { batchTotalTokens: 100_000_000 },
    );

    expect(consensus.modelCount).toBe(3);
    expect(consensus.succeededModels).toBe(1);
    expect(consensus.failedModels).toBe(2);
    expect(consensus.votesQuarantine).toBe(1);
    expect(consensus.maxQuarantineProb).toBeCloseTo(0.88, 4);
    expect(consensus.consensusVerdict).toBe("parser_bug");
    expect(consensus.results[0]).toMatchObject({
      model: "m1",
      ok: false,
      error: expect.stringContaining("HTTP 502"),
    });
    expect(consensus.results[1]).toMatchObject({
      model: "m2",
      ok: false,
      error: "ECONNRESET",
    });
    expect(consensus.results[2]).toMatchObject({
      model: "m3",
      ok: true,
      verdict: "parser_bug",
    });
  });

  it("tests connection across all configured models with a lightweight ping", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ answers: { ping: true } }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }));

    const results = await testDecisionModelConnection({
      apiBaseUrl: "https://api.systemone.example/",
      apiKey: "test-key",
      models: ["m1", "m2"],
    });

    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ model: "m1", ok: true });
    expect(results[0].latencyMs).toBeGreaterThanOrEqual(0);
    expect(results[1]).toMatchObject({
      model: "m2",
      ok: false,
      error: expect.stringContaining("HTTP 401"),
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as {
      state: string;
      questions: Record<string, unknown>;
    };
    expect(typeof body.state).toBe("string");
    expect(Object.keys(body.questions)).toEqual(["ping"]);
  });

  it("sanitizes HTML error pages such as Cloudflare 429 responses", async () => {
    const cfHtml =
      '<!doctype html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->';
    expect(
      formatHttpErrorMessage(429, cfHtml, "text/html; charset=UTF-8"),
    ).toBe("HTTP 429 (HTML rate-limit page)");
    expect(
      formatHttpErrorMessage(
        502,
        "<html><head><title>Bad Gateway</title></head><body>Oops</body></html>",
        "text/html",
      ),
    ).toBe("HTTP 502 (HTML error page: Bad Gateway)");
    expect(formatHttpErrorMessage(500, "  upstream   failed  ")).toBe(
      "HTTP 500: upstream failed",
    );
    expect(sanitizeProviderError(`HTTP 429: ${cfHtml}`)).toBe(
      "HTTP 429 (HTML rate-limit page)",
    );
    expect(sanitizeProviderError("Timeout after 12000ms")).toBe(
      "Timeout after 12000ms",
    );

    fetchMock.mockResolvedValueOnce(
      new Response(cfHtml, {
        status: 429,
        headers: { "Content-Type": "text/html" },
      }),
    );
    const consensus = await evaluateWithDecisionModels(
      {
        apiBaseUrl: "https://api.systemone.example",
        apiKey: "k",
        models: ["m1"],
        quarantineThreshold: 0.8,
        maxRetries: 0,
      },
      { batchTotalTokens: 60_000_000 },
    );
    expect(consensus.succeededModels).toBe(0);
    expect(consensus.failedModels).toBe(1);
    expect(consensus.results[0]?.error).toBe("HTTP 429 (HTML rate-limit page)");
  });

  it("retries transient 429 and network errors but does not retry 401", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response("<!doctype html><html></html>", {
          status: 429,
          headers: { "Content-Type": "text/html" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            answers: {
              verdict: "legitimate",
              should_quarantine: { noul: 0.05 },
              is_malicious_spoofing: { noul: 0.02 },
              risk_severity: { score: 0.4 },
            },
          }),
          { status: 200 },
        ),
      );

    const recovered = await evaluateWithDecisionModels(
      {
        apiBaseUrl: "https://api.systemone.example",
        apiKey: "k",
        models: ["m1"],
        quarantineThreshold: 0.8,
        maxRetries: 2,
        retryBaseDelayMs: 0,
      },
      { batchTotalTokens: 60_000_000 },
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(recovered.succeededModels).toBe(1);
    expect(recovered.consensusVerdict).toBe("legitimate");

    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      new Response("Unauthorized", { status: 401 }),
    );
    const authFail = await evaluateWithDecisionModels(
      {
        apiBaseUrl: "https://api.systemone.example",
        apiKey: "bad-key",
        models: ["m1"],
        quarantineThreshold: 0.8,
        maxRetries: 2,
        retryBaseDelayMs: 0,
      },
      { batchTotalTokens: 60_000_000 },
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(authFail.succeededModels).toBe(0);
    expect(authFail.results[0]?.error).toContain("HTTP 401");

    // Timeouts (AbortError) fail fast without multiplying full timeout windows.
    fetchMock.mockReset();
    const abortError = new Error("Aborted");
    abortError.name = "AbortError";
    fetchMock.mockRejectedValue(abortError);
    const timedOut = await evaluateWithDecisionModels(
      {
        apiBaseUrl: "https://api.systemone.example",
        apiKey: "k",
        models: ["subq-snap-preview"],
        quarantineThreshold: 0.8,
        timeoutMs: 30_000,
        maxRetries: 2,
        retryBaseDelayMs: 0,
      },
      { batchTotalTokens: 60_000_000 },
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(timedOut.succeededModels).toBe(0);
    expect(timedOut.failedModels).toBe(1);
    expect(timedOut.results[0]?.error).toBe("Timeout after 30000ms");
  });

  it("returns uncertain instead of suspected_fraud when succeeded model verdicts tie", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            answers: {
              verdict: "legitimate",
              should_quarantine: { noul: 0.04 },
              is_malicious_spoofing: { noul: 0.05 },
              risk_severity: { score: 0.7 },
            },
          }),
          { status: 200 },
        ),
      )
      .mockRejectedValueOnce(new Error("Timeout after 12000ms"))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            answers: {
              verdict: "suspected_fraud",
              should_quarantine: { noul: 0.33 },
              is_malicious_spoofing: { noul: 0.3 },
              risk_severity: { score: 1.8 },
            },
          }),
          { status: 200 },
        ),
      );

    const split = await evaluateWithDecisionModels(
      {
        apiBaseUrl: "https://api.systemone.example",
        apiKey: "k",
        models: ["drex-latest", "subq-snap-preview", "jev-latest"],
        quarantineThreshold: 0.8,
        maxRetries: 0,
      },
      { batchTotalTokens: 61_726_764 },
    );

    expect(split.succeededModels).toBe(2);
    expect(split.votesQuarantine).toBe(0);
    expect(split.fraudVerdictCount).toBe(1);
    expect(split.consensusVerdict).toBe("uncertain");

    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            answers: {
              verdict: "legitimate",
              should_quarantine: { noul: 0.05 },
              is_malicious_spoofing: { noul: 0.05 },
              risk_severity: { score: 0.5 },
            },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            answers: {
              verdict: "parser_bug",
              should_quarantine: { noul: 0.2 },
              is_malicious_spoofing: { noul: 0.1 },
              risk_severity: { score: 1.5 },
            },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            answers: {
              verdict: "suspected_fraud",
              should_quarantine: { noul: 0.3 },
              is_malicious_spoofing: { noul: 0.3 },
              risk_severity: { score: 1.8 },
            },
          }),
          { status: 200 },
        ),
      );

    const threeWaySplit = await evaluateWithDecisionModels(
      {
        apiBaseUrl: "https://api.systemone.example",
        apiKey: "k",
        models: ["m1", "m2", "m3"],
        quarantineThreshold: 0.8,
        maxRetries: 0,
      },
      { batchTotalTokens: 60_000_000 },
    );

    expect(threeWaySplit.succeededModels).toBe(3);
    expect(threeWaySplit.consensusVerdict).toBe("uncertain");
  });
});
