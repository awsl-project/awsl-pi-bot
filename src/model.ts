import type { Workspace } from "./config.ts";
import { createModels, createProvider, envApiKeyAuth } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

function register(models: ReturnType<typeof createModels>, provider: string, { baseUrl, id, keyEnv, contextWindow = 500000, maxTokens = 4096, imageMaxSide }: Workspace["model"]) {
  models.setProvider(createProvider({
    id: provider, name: provider, baseUrl,
    auth: { apiKey: envApiKeyAuth("Gateway", [keyEnv]) },
    models: [{
      id, name: id, provider, baseUrl, api: "openai-completions", reasoning: false,
      input: imageMaxSide ? ["text", "image"] : ["text"],
      ...(imageMaxSide && { inputLimits: { images: { resize: { maxWidth: imageMaxSide, maxHeight: imageMaxSide } } } }),
      contextWindow, maxTokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    }],
    api: openAICompletionsApi()
  }));
  return { provider, modelId: id };
}

export function createModel(config: Workspace["model"], fallback?: Workspace["model"]) {
  const models = createModels();
  return { models, model: register(models, "gateway", config),
    fallback: fallback && register(models, "backup", fallback) };
}
