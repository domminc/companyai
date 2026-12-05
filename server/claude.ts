import Anthropic from "@anthropic-ai/sdk";
import { AnthropicLLM, type LLM, MockLLM } from "../engine/llm";
import type { SettingsStore } from "./settings";

/** What the environment says about Claude, as plain values so Node (process.env) and Workers (bindings) both fit. */
export interface ClaudeEnv {
  apiKey?: string;
  authToken?: string;
  baseURL?: string;
  /** "mock" forces demo mode; "anthropic" forces the real thing. */
  provider?: string;
  mockDelayMs: number;
}

export function claudeEnvFrom(env: Record<string, string | undefined>): ClaudeEnv {
  return {
    apiKey: env.ANTHROPIC_API_KEY || undefined,
    authToken: env.ANTHROPIC_AUTH_TOKEN || undefined,
    baseURL: env.ANTHROPIC_BASE_URL || undefined,
    provider: env.COMPANYAI_PROVIDER || undefined,
    mockDelayMs: Number(env.COMPANYAI_MOCK_DELAY_MS ?? 25),
  };
}

/** Where Claude's key comes from: the environment (wins), the key entered in the app, or none (demo mode). */
export function claudeSource(env: ClaudeEnv, settings: SettingsStore): "env" | "app" | "none" {
  if (env.provider === "mock") return "none";
  if (env.apiKey || env.authToken || env.provider === "anthropic") return "env";
  return settings.anthropicApiKey ? "app" : "none";
}

/** The Claude subscription, where the host can offer it (a computer with Claude Code; not Cloudflare). */
export interface Subscription {
  llm: LLM;
  /** Claude Code is on this computer. */
  installed(): boolean;
}

export type ClaudeMode = "subscription" | "api" | "demo";

/**
 * Subscription first: it is used whenever Claude Code is installed, unless the owner chose the
 * API. Once the owner chooses the subscription, the API is never used, key or no key.
 */
export function claudeMode(env: ClaudeEnv, settings: SettingsStore, subscription?: Subscription): ClaudeMode {
  if (env.provider === "mock") return "demo";
  const want = settings.provider;
  if (subscription && want !== "api" && env.provider !== "anthropic" && subscription.installed()) return "subscription";
  if (want === "subscription") return "demo";
  return claudeSource(env, settings) === "none" ? "demo" : "api";
}

export function chooseLLM(env: ClaudeEnv, settings: SettingsStore, subscription?: Subscription): LLM {
  const mode = claudeMode(env, settings, subscription);
  if (mode === "subscription") return subscription!.llm;
  if (mode === "demo") return new MockLLM(env.mockDelayMs);
  const source = claudeSource(env, settings);
  if (source === "env") return new AnthropicLLM(new Anthropic({ apiKey: env.apiKey, authToken: env.authToken, baseURL: env.baseURL }));
  return new AnthropicLLM(new Anthropic({ apiKey: settings.anthropicApiKey, baseURL: env.baseURL }));
}
