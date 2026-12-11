import type {
  EasyInputMessage,
  Response,
  ResponseCreateParamsStreaming,
  ResponseInputContent,
  ResponseInputFile,
  ResponseInputImage,
  ResponseInputItem,
  ResponseInputText,
  ResponseOutputText,
} from "openai/resources/responses/responses.mjs";
import type { ReasoningEffort } from "openai/resources/shared.mjs";
import { dataUrlToText, tryDecodeDataUrlAsText } from "../storage/codec";
import type {
  BaseConnection,
  BaseCredential,
  BaseProvider,
  ChatStreamProxy,
  GenericMessage,
  ModelParamOptions,
  RuntimeChatParams,
} from "./base";
import { formatReferences, type Citation } from "./citation";
import { getOpenAIOptions, OutputIndexPacer, parseEndpoint, parseModelList } from "./shared";

export interface OpenAICredential extends BaseCredential {
  id: string;
  type: "openai";
  accountName: string;
  apiKey: string;
  endpoint?: string;
  models?: string;
}

export interface OpenAIConnection extends BaseConnection {
  id: string;
  type: "openai";
  displayGroup: string;
  displayName: string;
  model: string;
  apiKey: string;
  endpoint?: string;
}

const INLINE_AUDIO_MIME_TYPES: Record<string, string> = {
  "audio/wav": "audio/wav",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/mpeg": "audio/mpeg",
  "audio/mp3": "audio/mpeg",
  "audio/mp4": "audio/mp4",
  "audio/x-m4a": "audio/mp4",
  "audio/webm": "audio/webm",
  "audio/ogg": "audio/ogg",
};

export class OpenAIProvider implements BaseProvider {
  static type = "openai";
  static defaultModels = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"];

  parseNewCredentialForm(formData: FormData): OpenAICredential[] {
    const accountName = (formData.get("newAccountName") as string)?.trim() || "openai";
    const endpoint = parseEndpoint(formData.get("newEndpoint"));
    const models = parseModelList(formData.get("newModels"));

    return [
      {
        id: crypto.randomUUID(),
        type: "openai",
        accountName,
        apiKey: formData.get("newKey") as string,
        ...(endpoint ? { endpoint } : {}),
        ...(models ? { models } : {}),
      },
    ];
  }

  credentialToConnections(credential: BaseCredential): OpenAIConnection[] {
    if (!this.isOpenAICredential(credential)) throw new Error("Invalid credential type");

    const models = credential.models
      ? credential.models
          .split(",")
          .map((model) => model.trim())
          .filter(Boolean)
      : OpenAIProvider.defaultModels;

    return models.map(
      (model) =>
        ({
          id: `${model}:${credential.id}`,
          type: "openai",
          displayGroup: credential.accountName,
          displayName: model,
          model,
          apiKey: credential.apiKey,
          ...(credential.endpoint ? { endpoint: credential.endpoint } : {}),
        }) satisfies OpenAIConnection,
    );
  }

  getCredentialSummary(credential: BaseCredential) {
    if (!this.isOpenAICredential(credential)) throw new Error("Invalid credential type");

    const models = credential.models || OpenAIProvider.defaultModels.join(",");
    const features = credential.endpoint ? `${models} · ${credential.endpoint}` : models;

    return {
      title: credential.accountName,
      tagLine: credential.type,
      features,
    };
  }

  getOptions(connection: BaseConnection): ModelParamOptions {
    if (!this.isOpenAIConnection(connection)) throw new Error("Invalid connection type");
    const model = connection.model;
    return getOpenAIOptions(model);
  }

  getChatStreamProxy(connection: BaseConnection): ChatStreamProxy {
    if (!this.isOpenAIConnection(connection)) throw new Error("Invalid connection type");
    const that = this;

    return async function* ({ messages, abortSignal, ...config }: RuntimeChatParams) {
      const OpenAI = await import("openai").then((res) => res.OpenAI);
      const client = new OpenAI({
        apiKey: connection.apiKey,
        ...(connection.endpoint ? { baseURL: connection.endpoint } : {}),
        dangerouslyAllowBrowser: true,
        /** remove telemetry */
        defaultHeaders: {
          "x-stainless-lang": null,
          "x-stainless-package-version": null,
          "x-stainless-os": null,
          "x-stainless-arch": null,
          "x-stainless-runtime": null,
          "x-stainless-runtime-version": null,
          "x-stainless-retry-count": null,
          "x-stainless-timeout": null,
          "x-stainless-helper-method": null,
        } as any,
      });

      const options = that.getOptions(connection);

      const start = performance.now();
      let latencyMs: number | undefined;
      const stream = client.responses.stream(
        {
          input: that.getOpenAIMessages(messages, {
            isSystemMessageSupported: true,
            isAudioInputSupported: that.supportsAudioInput(connection.model),
          }),
          model: connection.model,
          tools: config.search || config.fetch ? [{ type: "web_search" }] : undefined,
          temperature: options.temperature !== undefined ? config?.temperature : undefined,
          ...(options.reasoningEffort
            ? { reasoning: { effort: (config.reasoningEffort ?? options.reasoningEffort.at(0)) as ReasoningEffort } }
            : {}),
          text: {
            ...(options.verbosity
              ? { verbosity: (config?.verbosity as "low" | "medium" | "high") ?? options.verbosity.at(0) }
              : {}),
          },
          max_output_tokens: config?.maxTokens,
          prompt_cache_key: "iter",
          service_tier: (config.serviceTier ??
            options.serviceTier?.at(0)) as ResponseCreateParamsStreaming["service_tier"],
        },
        {
          signal: abortSignal,
        },
      );

      const pacer = new OutputIndexPacer();
      for await (const message of stream) {
        if (message.type === "response.output_text.delta" && message.delta) {
          latencyMs ??= performance.now() - start;
          yield pacer.process((message as any).output_index, message.delta);
        }
      }

      const finalResponse = await stream.finalResponse();
      const citations = that.extractCitations(finalResponse);
      const references = formatReferences(citations);
      if (references) {
        yield references;
      }

      const finalUsage = finalResponse.usage;
      if (finalUsage) {
        config?.onMetadata?.({
          cachedInputTokens: finalUsage.input_tokens_details.cached_tokens,
          totalOutputTokens: finalUsage.output_tokens,
          latencyMs,
          durationMs: performance.now() - start,
        });
      }
    };
  }

  private extractCitations(response: Response): Citation[] {
    return response.output
      .flatMap((item) => (item.type === "message" ? item.content : []))
      .flatMap((content) => (content.type === "output_text" ? (content.annotations ?? []) : []))
      .filter((annotation) => annotation.type === "url_citation")
      .map((annotation) => ({ url: annotation.url, title: annotation.title }));
  }

  private supportsAudioInput(model: string): boolean {
    return model.startsWith("gpt-6.3-astra");
  }

  private getInlineAudioMimeType(mimeType: string): string | undefined {
    const normalized = mimeType.split(";")[0].trim().toLowerCase();
    return INLINE_AUDIO_MIME_TYPES[normalized];
  }

  private normalizeAudioDataUrl(dataUrl: string, mimeType: string): string {
    return dataUrl.replace(/^data:[^,]*;base64,/i, `data:${mimeType};base64,`);
  }

  private getOpenAIMessages(
    messages: GenericMessage[],
    options?: {
      isSystemMessageSupported?: boolean;
      isAudioInputSupported?: boolean;
    },
  ): ResponseInputItem[] {
    const convertedMessage = messages.map((message) => {
      switch (message.role) {
        case "user": {
          if (typeof message.content === "string") return { role: message.role, content: message.content };

          return {
            role: message.role,
            content: message.content
              .map((part) => {
                if (part.type === "text/plain" && !part.name) {
                  // unnamed message is the main body text
                  return { type: "input_text", text: dataUrlToText(part.url) } satisfies ResponseInputText;
                } else if (part.type.startsWith("image/")) {
                  return {
                    type: "input_image",
                    detail: "auto",
                    image_url: part.url,
                  } satisfies ResponseInputImage;
                } else if (part.type === "application/pdf") {
                  return {
                    type: "input_file",
                    file_data: part.url,
                    filename: part.name,
                  } satisfies ResponseInputFile;
                } else if (options?.isAudioInputSupported && this.getInlineAudioMimeType(part.type)) {
                  const audioMimeType = this.getInlineAudioMimeType(part.type)!;
                  return {
                    type: "input_audio",
                    audio_url: this.normalizeAudioDataUrl(part.url, audioMimeType),
                  } as unknown as ResponseInputContent;
                } else {
                  const maybeTextFile = tryDecodeDataUrlAsText(part.url);
                  if (maybeTextFile) {
                    return {
                      type: "input_text",
                      text: `
\`\`\`${part.name ?? "unnamed"} type=${maybeTextFile.mediaType}
${maybeTextFile.text}
\`\`\`
                      `.trim(),
                    } satisfies ResponseInputText;
                  }
                  throw new Error(`Unsupported embedded message attachment: ${part.name ?? "unnamed"} ${part.type}`);
                }
              })
              .filter((part) => part !== null),
          } satisfies EasyInputMessage;
        }
        case "assistant": {
          if (typeof message.content === "string") return { role: message.role, content: message.content };
          if (message.content.length === 0) return { role: message.role, content: "" };
          if (message.content.length === 1 && message.content[0].type === "text/plain") {
            return { role: message.role, content: dataUrlToText(message.content[0].url) };
          }

          const corcedOutputTexts = message.content.map((part) => {
            if (part.type === "text/plain") {
              return {
                type: "output_text",
                text: dataUrlToText(part.url),
              } as ResponseOutputText;
            } else {
              const maybeTextFile = tryDecodeDataUrlAsText(part.url);
              if (maybeTextFile) {
                const filePrefix = message.role === "user" ? "input" : "output";
                return {
                  type: "output_text",
                  text: `
\`\`\`${part.name ?? "unnamed"} ${filePrefix} type=${maybeTextFile.mediaType}
${maybeTextFile.text}
\`\`\`
                  `.trim(),
                } as ResponseOutputText;
              }
              throw new Error(`Unsupported embedded message attachment: ${part.name ?? "unnamed"} ${part.type}`);
            }
          });

          if (!corcedOutputTexts.length) {
            console.warn(`Unable to format assistant message content`, message.content);
            return null;
          }

          return {
            role: message.role,
            content: corcedOutputTexts as any[],
          } satisfies EasyInputMessage;
        }
        case "system":
          let finalRole: "developer" | "system" | "user" = "developer";
          if (!options?.isSystemMessageSupported) {
            console.error("System message is not supported for this model, converted to user message");
            finalRole = "user";
          }
          if (typeof message.content === "string") {
            return { role: finalRole, content: message.content } satisfies EasyInputMessage;
          } else {
            return {
              role: finalRole,
              content: message.content
                .filter((part) => part.type === "text/plain")
                .map((part) => dataUrlToText(part.url))
                .join("\n"),
            } satisfies EasyInputMessage;
          }
        default: {
          console.warn("Unknown message type", message);
          return null;
        }
      }
    });

    return convertedMessage.filter((m) => m !== null);
  }

  private isOpenAICredential(credential: BaseCredential): credential is OpenAICredential {
    return credential.type === "openai";
  }

  private isOpenAIConnection(connection: BaseConnection): connection is OpenAIConnection {
    return connection.type === "openai";
  }
}
