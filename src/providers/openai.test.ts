import { describe, expect, it, vi } from "vitest";
import { OpenAIProvider } from "./openai";

const mockStream = vi.fn();

vi.mock("openai", () => {
  return {
    OpenAI: class MockOpenAI {
      responses = {
        stream: mockStream,
      };
    },
  };
});

describe("OpenAIProvider", () => {
  const provider = new OpenAIProvider();

  it("has defaultModels containing only the GPT-6 family and migrates gpt-6.2-astra to gpt-6.3-astra", () => {
    expect(OpenAIProvider.defaultModels.length).toBeGreaterThan(0);
    expect(OpenAIProvider.defaultModels.every((m) => m.startsWith("gpt-6"))).toBe(true);
    expect(OpenAIProvider.defaultModels).toContain("gpt-6.3-astra");
    expect(OpenAIProvider.defaultModels).not.toContain("gpt-6.2-astra");
  });

  const noNoneEffortModels = ["gpt-6-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"];
  const noFlexTierModels = ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"];

  it.each(noNoneEffortModels)("returns options for %s without 'none' reasoning effort", (model) => {
    const connection = {
      id: `${model}:test-id`,
      type: "openai" as const,
      displayGroup: "openai",
      displayName: model,
      model,
      apiKey: "test-key",
    };

    const options = provider.getOptions(connection);
    expect(options.reasoningEffort).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(options.reasoningEffort).not.toContain("none");
    expect(options.verbosity).toEqual(["low", "medium", "high"]);
    expect(options.serviceTier).toEqual(noFlexTierModels.includes(model) ? ["auto", "fast"] : ["auto", "fast", "flex"]);
  });

  it.each(OpenAIProvider.defaultModels.filter((model) => !noNoneEffortModels.includes(model)))(
    "returns options for %s with 'none' reasoning effort supported",
    (model) => {
      const connection = {
        id: `${model}:test-id`,
        type: "openai" as const,
        displayGroup: "openai",
        displayName: model,
        model,
        apiKey: "test-key",
      };

      const options = provider.getOptions(connection);
      expect(options.reasoningEffort).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
      expect(options.reasoningEffort).toContain("none");
      expect(options.verbosity).toEqual(["low", "medium", "high"]);
      expect(options.serviceTier).toEqual(["auto", "fast", "flex"]);
    },
  );

  it("creates connections for all default GPT-6 models", () => {
    const credential = {
      id: "cred-openai-1",
      type: "openai" as const,
      accountName: "my-openai",
      apiKey: "sk-test",
    };

    const connections = provider.credentialToConnections(credential);
    expect(connections.map((c) => c.model)).toEqual(OpenAIProvider.defaultModels);
  });

  it("calls responses.stream with correct arguments and yields output deltas", async () => {
    mockStream.mockImplementationOnce(() => {
      const asyncIterable = (async function* () {
        yield { type: "response.output_text.delta", delta: "Hello " };
        yield { type: "response.output_text.delta", delta: "world!" };
      })();

      return Object.assign(asyncIterable, {
        finalResponse: async () => ({
          output: [],
          usage: {
            output_tokens: 12,
            input_tokens_details: { cached_tokens: 4 },
          },
        }),
      });
    });

    const defaultModel = OpenAIProvider.defaultModels[0];
    const connection = {
      id: `${defaultModel}:test-id`,
      type: "openai" as const,
      displayGroup: "openai",
      displayName: defaultModel,
      model: defaultModel,
      apiKey: "test-key",
    };

    const proxy = provider.getChatStreamProxy(connection);
    const chunks: string[] = [];
    let metadata: any;

    for await (const chunk of proxy({
      messages: [{ role: "user", content: "Hello GPT-6" }],
      search: true,
      onMetadata: (m) => {
        metadata = m;
      },
    })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual(["Hello ", "world!"]);
    expect(mockStream).toHaveBeenCalledWith(
      expect.objectContaining({
        model: defaultModel,
        tools: [{ type: "web_search" }],
        input: [{ role: "user", content: "Hello GPT-6" }],
        prompt_cache_key: "iter",
      }),
      expect.anything(),
    );
    expect(metadata).toMatchObject({
      cachedInputTokens: 4,
      totalOutputTokens: 12,
    });
  });

  it("sends inline audio attachments as input_audio on gpt-6.3-astra", async () => {
    mockStream.mockImplementationOnce(() => {
      const asyncIterable = (async function* () {
        yield { type: "response.output_text.delta", delta: "A doorbell rings." };
      })();

      return Object.assign(asyncIterable, {
        finalResponse: async () => ({
          output: [],
          usage: {
            output_tokens: 5,
            input_tokens_details: { cached_tokens: 0 },
          },
        }),
      });
    });

    const connection = {
      id: "gpt-6.3-astra:test-id",
      type: "openai" as const,
      displayGroup: "openai",
      displayName: "gpt-6.3-astra",
      model: "gpt-6.3-astra",
      apiKey: "test-key",
    };

    const proxy = provider.getChatStreamProxy(connection);
    const chunks: string[] = [];

    for await (const chunk of proxy({
      messages: [
        {
          role: "user",
          content: [
            { type: "audio/mpeg", name: "clip.mp3", url: "data:audio/mpeg;base64,SUQz" },
            { type: "audio/x-wav", name: "sample.wav", url: "data:audio/x-wav;base64,UklGRg==" },
            { type: "text/plain", url: "data:text/plain;base64,V2hhdCBoYXBwZW5lZD8=" },
          ],
        },
      ],
    })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual(["A doorbell rings."]);
    expect(mockStream).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gpt-6.3-astra",
        input: [
          {
            role: "user",
            content: [
              { type: "input_audio", audio_url: "data:audio/mpeg;base64,SUQz" },
              { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" },
              { type: "input_text", text: "What happened?" },
            ],
          },
        ],
      }),
      expect.anything(),
    );
  });
});
