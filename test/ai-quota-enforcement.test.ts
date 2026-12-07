/**
 * Tests that /api/personality and /api/ai-insights properly enforce the
 * shared AI quota by returning 429 responses instead of silently falling
 * back to rule-based reports.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

const mocks = vi.hoisted(() => {
  class InsightMetricsUnavailableError extends Error {
    constructor(public readonly response: Response) {
      super("Insight metrics unavailable");
    }
  }
  return {
    getServerSession: vi.fn(),
    resolveAppUser: vi.fn(),
    checkAiQuota: vi.fn(),
    metrics: vi.fn(),
    upsert: vi.fn(),
    fetch: vi.fn(),
    InsightMetricsUnavailableError,
  };
});

vi.mock("@/lib/server-session", () => ({
  getServerSession: mocks.getServerSession,
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/resolve-user", () => ({ resolveAppUser: mocks.resolveAppUser }));
vi.mock("@/lib/ai-quota", () => ({ checkAiQuota: mocks.checkAiQuota }));
vi.mock("@/lib/insight-metrics", () => ({
  loadInsightMetrics: mocks.metrics,
  InsightMetricsUnavailableError: mocks.InsightMetricsUnavailableError,
}));
vi.mock("@/lib/supabase", () => {
  const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
  const chain: Record<string, unknown> = {};
  for (const m of ["eq", "gte", "order", "limit"]) {
    chain[m] = vi.fn().mockReturnValue(chain);
  }
  chain.maybeSingle = maybeSingle;
  return {
    supabaseAdmin: {
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue(chain),
        upsert: mocks.upsert,
      }),
    },
  };
});

vi.stubGlobal("fetch", mocks.fetch);

let counter = 0;

describe("AI quota enforcement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    counter += 1;
    mocks.getServerSession.mockResolvedValue({
      githubId: "1",
      githubLogin: "alice",
    });
    mocks.resolveAppUser.mockResolvedValue({ id: `user-${counter}` });
    mocks.upsert.mockResolvedValue({ error: null });
    mocks.metrics.mockResolvedValue([
      {
        data: { "2026-01-01": 3, "2026-01-02": 2 },
        total: 5,
        timeBlocks: { morning: 1, afternoon: 1, evening: 1, night: 2 },
      },
      { open: 1, merged: 4, avgReviewHours: 48 },
      { current: 2, longest: 5, totalActiveDays: 2 },
      { repos: [{ name: "devtrack", commits: 5 }], sampledCommits: 5 },
    ]);
  });

  afterEach(() => {
    delete process.env.GROQ_API_KEY;
  });

  describe("GET /api/ai-insights", () => {
    it("returns 429 when AI quota is exhausted, not a fallback summary", async () => {
      process.env.GROQ_API_KEY = "test-key";
      mocks.checkAiQuota.mockResolvedValueOnce(
        NextResponse.json(
          { error: "AI usage limit reached. Please try again later." },
          { status: 429, headers: { "Retry-After": "1800" } }
        )
      );

      const { GET } = await import("@/app/api/ai-insights/route");
      const request = new Request(
        "http://localhost/api/ai-insights?type=weekly_summary",
        {
          headers: { cookie: "next-auth.session-token=tok" },
        }
      );
      const res = await GET(request);

      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe("1800");
      const body = await res.json();
      expect(body.error).toBe("AI usage limit reached. Please try again later.");
      // Should not cache when quota is exhausted
      expect(mocks.upsert).not.toHaveBeenCalled();
      // Should not call Groq when quota is exhausted
      expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it("does not check quota when GROQ_API_KEY is not configured", async () => {
      delete process.env.GROQ_API_KEY;

      const { GET } = await import("@/app/api/ai-insights/route");
      const request = new Request(
        "http://localhost/api/ai-insights?type=weekly_summary",
        {
          headers: { cookie: "next-auth.session-token=tok" },
        }
      );
      await GET(request);

      // Quota check should not be called when AI is not configured
      expect(mocks.checkAiQuota).not.toHaveBeenCalled();
    });

    it("does not check quota for non-weekly-summary insight types", async () => {
      process.env.GROQ_API_KEY = "test-key";

      const { GET } = await import("@/app/api/ai-insights/route");
      const request = new Request(
        "http://localhost/api/ai-insights?type=pattern",
        {
          headers: { cookie: "next-auth.session-token=tok" },
        }
      );
      await GET(request);

      // Quota check should not be called for non-AI insight types
      expect(mocks.checkAiQuota).not.toHaveBeenCalled();
    });
  });

  describe("GET /api/personality", () => {
    it("returns 429 when AI quota is exhausted, not a fallback report", async () => {
      process.env.GROQ_API_KEY = "test-key";
      mocks.checkAiQuota.mockResolvedValueOnce(
        NextResponse.json(
          { error: "AI usage limit reached. Please try again later." },
          { status: 429, headers: { "Retry-After": "3600" } }
        )
      );

      const { GET } = await import("@/app/api/personality/route");
      const request = new Request("http://localhost/api/personality", {
        headers: { cookie: "next-auth.session-token=tok" },
      });
      const res = await GET(request);

      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe("3600");
      const body = await res.json();
      expect(body.error).toBe("AI usage limit reached. Please try again later.");
      // Should not cache a fallback report when quota is exhausted
      expect(mocks.upsert).not.toHaveBeenCalled();
      // Should not call Groq when quota is exhausted
      expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it("does not check quota when GROQ_API_KEY is not configured", async () => {
      delete process.env.GROQ_API_KEY;

      const { GET } = await import("@/app/api/personality/route");
      const request = new Request("http://localhost/api/personality", {
        headers: { cookie: "next-auth.session-token=tok" },
      });
      await GET(request);

      // Quota check should not be called when AI is not configured
      expect(mocks.checkAiQuota).not.toHaveBeenCalled();
    });
  });
});
