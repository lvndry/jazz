/** Provider key probes distinguish invalid credentials from endpoint permissions. */
import { describe, expect, it } from "bun:test";
import { fakeFetch } from "../test-support/fakes";
import { checkApiKey } from "./api-key-check";

function answering(status: number): typeof fetch {
  return fakeFetch(async () => new Response("{}", { status }));
}

describe("checkApiKey", () => {
  it("accepts a key the provider lists models for", async () => {
    expect(await checkApiKey("openai", "sk-good", answering(200))).toBe("accepted");
  });

  it("rejects an unauthenticated key but leaves endpoint permissions to the real request", async () => {
    expect(await checkApiKey("anthropic", "sk-bad", answering(401))).toBe("rejected");
    expect(await checkApiKey("openai", "sk-restricted", answering(403))).toBe("permission-denied");
    expect(await checkApiKey("groq", "sk-restricted", answering(403))).toBe("permission-denied");
  });

  it("leaves the key unchecked on other statuses, network errors, and unknown providers", async () => {
    const failing = fakeFetch(async () => {
      throw new Error("offline");
    });
    expect(await checkApiKey("openai", "sk", answering(500))).toBe("unchecked");
    expect(await checkApiKey("openai", "sk", failing)).toBe("unchecked");
    expect(await checkApiKey("ollama", "sk", answering(401))).toBe("unchecked");
  });

  it("sends the key the way the provider expects it", async () => {
    const seen: Record<string, string>[] = [];
    const recording = fakeFetch(async (_url: string, init?: RequestInit) => {
      seen.push(init?.headers as Record<string, string>);
      return new Response("{}", { status: 200 });
    });
    await checkApiKey("openai", "sk-1", recording);
    await checkApiKey("anthropic", "sk-2", recording);
    await checkApiKey("nodecode", "sk-nc-3", recording);
    expect(seen[0]?.["Authorization"]).toBe("Bearer sk-1");
    expect(seen[1]?.["x-api-key"]).toBe("sk-2");
    expect(seen[2]?.["Authorization"]).toBe("Bearer sk-nc-3");
  });

  it("checks Nodecode keys against /v1/models", async () => {
    const urls: string[] = [];
    const recording = fakeFetch(async (url: string) => {
      urls.push(url);
      return new Response("{}", { status: urls.length === 1 ? 200 : 401 });
    });
    expect(await checkApiKey("nodecode", "sk-nc-good", recording)).toBe("accepted");
    expect(await checkApiKey("nodecode", "sk-nc-bad", recording)).toBe("rejected");
    expect(urls).toEqual([
      "https://api.nodecode.ai/v1/models",
      "https://api.nodecode.ai/v1/models",
    ]);
  });

  it("checks Hopscotch keys against /v1/models", async () => {
    const calls: { url: string; authorization: string | undefined }[] = [];
    const recording = fakeFetch(async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        authorization: (init?.headers as Record<string, string> | undefined)?.["Authorization"],
      });
      return new Response("{}", { status: calls.length === 1 ? 200 : 401 });
    });
    expect(await checkApiKey("hopscotch", "hopscotch-good", recording)).toBe("accepted");
    expect(await checkApiKey("hopscotch", "hopscotch-bad", recording)).toBe("rejected");
    expect(calls).toEqual([
      { url: "https://api.hopscotchlabs.ai/v1/models", authorization: "Bearer hopscotch-good" },
      { url: "https://api.hopscotchlabs.ai/v1/models", authorization: "Bearer hopscotch-bad" },
    ]);
  });
});
