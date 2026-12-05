import Anthropic from "@anthropic-ai/sdk";
import { describeHermesError, HermesError } from "./hermes";
import type { AgentTool } from "./types";

export const DEFAULT_MODEL = "claude-sonnet-5";

export const AVAILABLE_MODELS = [
  { id: "claude-opus-5", label: "Claude Opus 5" },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
  { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
] as const;

type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * Structured context about the request. The Anthropic provider ignores it (the
 * prompt already carries everything); the mock provider uses it to fake output.
 */
export type LLMContext =
  | { kind: "task"; agentName: string; role: string; title: string }
  | { kind: "poll"; agentName: string; turnsTaken: number; remaining: number }
  | { kind: "meeting"; agentName: string; role: string; topic: string; opening: boolean; last: boolean; others: string[] }
  | { kind: "review"; agentName: string; title: string; revision: number }
  | { kind: "chat"; agentName: string; role: string; message: string }
  | { kind: "recruit"; jobDescription: string }
  | { kind: "minutes"; topic: string; participants: { id: string; name: string; role: string }[] };

/** A picture or PDF handed to the model next to the prompt. */
export interface PromptMedia {
  name: string;
  kind: "image" | "pdf";
  mediaType: string;
  data: Uint8Array;
}

function base64(data: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < data.length; i += 0x8000) binary += String.fromCharCode(...data.subarray(i, i + 0x8000));
  return btoa(binary);
}

function userContent(prompt: string, media: PromptMedia[] = []): string | Anthropic.Beta.BetaContentBlockParam[] {
  if (!media.length) return prompt;
  const blocks: Anthropic.Beta.BetaContentBlockParam[] = [];
  for (const m of media) {
    blocks.push({ type: "text", text: `Attached file: ${m.name}` });
    if (m.kind === "image") {
      blocks.push({ type: "image", source: { type: "base64", media_type: m.mediaType as "image/png", data: base64(m.data) } });
    } else {
      blocks.push({ type: "document", title: m.name, source: { type: "base64", media_type: "application/pdf", data: base64(m.data) } });
    }
  }
  blocks.push({ type: "text", text: prompt });
  return blocks;
}

export interface TextRequest {
  model: string;
  system: string;
  prompt: string;
  /** Pictures and PDFs to read along with the prompt (text requests only). */
  media?: PromptMedia[];
  effort?: Effort;
  context: LLMContext;
  /** Server tools the model may use while answering (text requests only). */
  tools?: AgentTool[];
}

export interface JSONRequest extends TextRequest {
  schema: Record<string, unknown>;
}

export interface LLM {
  readonly name: string;
  /** `onTool` reports the server tool in use ("web_search: 환율") and null when its result is back. */
  streamText(req: TextRequest, onDelta: (text: string) => void, onTool?: (tool: string | null) => void): Promise<string>;
  generateJSON<T>(req: JSONRequest): Promise<T>;
}

// Server-side refusal fallback: a policy decline is re-run on Anthropic's
// recommended fallback model inside the same call.
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

function fallbackOptions(model: string) {
  const supported = model.startsWith("claude-opus-5") || model.startsWith("claude-fable");
  return supported ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {};
}

// Haiku 4.5 rejects `effort`.
function effortOption(model: string, effort?: Effort) {
  return effort && !model.startsWith("claude-haiku") ? { effort } : {};
}

function withEffort(model: string, effort?: Effort) {
  const option = effortOption(model, effort);
  return "effort" in option ? { output_config: option } : {};
}

/**
 * Anthropic server tools for the chosen capabilities. The 20260209 web tools filter results
 * with their own code sandbox, so when the employee also has the general sandbox (or runs on
 * Haiku, which lacks dynamic filtering) the plain versions are used to avoid two sandboxes.
 */
export function serverTools(model: string, tools: AgentTool[] = []): Anthropic.Beta.BetaToolUnion[] {
  const web = tools.includes("web");
  const code = tools.includes("code");
  const result: Anthropic.Beta.BetaToolUnion[] = [];
  if (web && (code || model.startsWith("claude-haiku"))) {
    result.push({ type: "web_search_20250305", name: "web_search", max_uses: 8 });
    result.push({ type: "web_fetch_20250910", name: "web_fetch", max_uses: 8 });
  } else if (web) {
    result.push({ type: "web_search_20260209", name: "web_search", max_uses: 8 });
    result.push({ type: "web_fetch_20260209", name: "web_fetch", max_uses: 8 });
  }
  if (code) result.push({ type: "code_execution_20260120", name: "code_execution" });
  return result;
}

/** A long server-tool turn pauses; resume it this many times before giving up. */
const MAX_RESUMES = 6;

function clipLabel(text: string, max = 48): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** "web_search: 2026 환율 전망" - what the activity chip shows while a server tool runs. */
export function describeToolUse(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const detail = [i.query, i.url, i.command, i.path, i.code].find((v): v is string => typeof v === "string" && !!v.trim());
  return detail ? `${name}: ${clipLabel(detail)}` : name;
}

function assertNotRefused(message: Anthropic.Beta.BetaMessage) {
  if (message.stop_reason === "refusal") {
    const detail = message.stop_details?.explanation ?? message.stop_details?.category ?? "no details";
    throw new Error(`The model declined this request (${detail}).`);
  }
}

function textOf(message: Anthropic.Beta.BetaMessage): string {
  return message.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

export function describeError(err: unknown): string {
  if (err instanceof HermesError) return describeHermesError(err);
  if (err instanceof Anthropic.AuthenticationError) return "Anthropic API 인증 실패: ANTHROPIC_API_KEY를 확인하세요.";
  if (err instanceof Anthropic.RateLimitError) return "Anthropic API 요청 한도 초과: 잠시 후 다시 시도하세요.";
  if (err instanceof Anthropic.BadRequestError) return `잘못된 요청: ${err.message}`;
  if (err instanceof Anthropic.APIError) return `Anthropic API 오류 (${err.status ?? "network"}): ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

export class AnthropicLLM implements LLM {
  readonly name = "anthropic";
  private client: Anthropic;

  constructor(client = new Anthropic()) {
    this.client = client;
  }

  async streamText(req: TextRequest, onDelta: (text: string) => void, onTool?: (tool: string | null) => void): Promise<string> {
    const tools = serverTools(req.model, req.tools);
    const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: userContent(req.prompt, req.media) }];
    // What we return is exactly what was streamed, so the live view and the result agree.
    let out = "";
    let afterTool = false;
    const emit = (text: string) => {
      out += text;
      onDelta(text);
    };

    for (let round = 0; ; round++) {
      const stream = this.client.beta.messages.stream({
        model: req.model,
        max_tokens: 64000,
        system: req.system,
        messages,
        ...(tools.length > 0 ? { tools } : {}),
        ...withEffort(req.model, req.effort),
        ...fallbackOptions(req.model),
      });
      for await (const event of stream) {
        if (event.type === "content_block_start") {
          const block = event.content_block;
          if (block.type === "server_tool_use") {
            afterTool = true;
            onTool?.(block.name);
          } else if (block.type === "text" && afterTool) {
            // Text on either side of a search is two paragraphs, not one run-on sentence.
            if (out && !out.endsWith("\n\n")) emit("\n\n");
            afterTool = false;
          } else if (block.type.endsWith("_tool_result")) {
            onTool?.(null);
          }
        } else if (event.type === "content_block_stop") {
          // The input arrives as JSON deltas; the snapshot has it parsed once the block ends.
          const block = stream.currentMessage?.content[event.index];
          if (block?.type === "server_tool_use") onTool?.(describeToolUse(block.name, block.input));
        } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          emit(event.delta.text);
        }
      }
      const message = await stream.finalMessage();
      assertNotRefused(message);
      if (message.stop_reason !== "pause_turn") break;
      if (round >= MAX_RESUMES) throw new Error("도구 사용이 너무 길어져 중단했습니다.");
      // Re-send the paused turn as is; the API picks up at its trailing server_tool_use.
      messages.push({ role: "assistant", content: message.content as Anthropic.Beta.BetaContentBlockParam[] });
    }
    onTool?.(null);
    return out;
  }

  async generateJSON<T>(req: JSONRequest): Promise<T> {
    const message = await this.client.beta.messages.create({
      model: req.model,
      max_tokens: 16000,
      system: req.system,
      messages: [{ role: "user", content: req.prompt }],
      output_config: {
        ...effortOption(req.model, req.effort),
        format: { type: "json_schema", schema: req.schema },
      },
      ...fallbackOptions(req.model),
    });
    assertNotRefused(message);
    if (message.stop_reason === "max_tokens") throw new Error("Structured response was truncated.");
    return JSON.parse(textOf(message)) as T;
  }
}

/** Offline provider so the whole app can be tried without an API key. */
export class MockLLM implements LLM {
  readonly name = "mock";

  constructor(private delayMs = 25) {}

  async streamText(req: TextRequest, onDelta: (text: string) => void, onTool?: (tool: string | null) => void): Promise<string> {
    // Pretend to use the tools the employee has, so the activity chip can be tried offline.
    const wait = () => new Promise((r) => setTimeout(r, this.delayMs * 8));
    if (req.context.kind === "task" || req.context.kind === "chat") {
      const topic = req.context.kind === "task" ? req.context.title : req.context.message;
      if (req.tools?.includes("web")) {
        onTool?.(describeToolUse("web_search", { query: topic }));
        await wait();
        onTool?.(null);
      }
      if (req.tools?.includes("code") && req.context.kind === "task") {
        onTool?.(describeToolUse("bash_code_execution", { command: "python analyze.py" }));
        await wait();
        onTool?.(null);
      }
    }
    const text = mockText(req.context);
    const chunks = text.match(/\S+\s*/g) ?? [text];
    for (const chunk of chunks) {
      if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
      onDelta(chunk);
    }
    return text;
  }

  async generateJSON<T>(req: JSONRequest): Promise<T> {
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs * 10));
    const ctx = req.context;
    if (ctx.kind === "recruit") {
      const pick = MOCK_NAMES[Math.floor(Math.random() * MOCK_NAMES.length)];
      const role = ctx.jobDescription.split(/[\n.,]/)[0].trim().slice(0, 40) || "제너럴리스트";
      return {
        name: pick,
        role,
        persona: `${pick}은(는) "${role}" 포지션에 지원한 후보입니다. 꼼꼼하고 협업을 즐기며, 결론부터 말하고 근거를 덧붙이는 스타일입니다.`,
        skills: ["문제 정의", "커뮤니케이션", "실행력"],
      } as T;
    }
    if (ctx.kind === "minutes") {
      return {
        summary: `"${ctx.topic}"에 대해 ${ctx.participants.length}명이 논의했습니다. (mock 모드 요약)`,
        decisions: [`${ctx.topic} 관련 1차 실행안을 진행한다`],
        actionItems: ctx.participants.map((p, i) => ({
          title: `${ctx.topic} - ${p.role} 관점 실행안 작성`,
          description: `회의 결정사항을 바탕으로 ${p.role} 관점의 구체적인 실행안을 작성합니다.`,
          acceptance: `${p.role} 관점의 실행 항목 3개 이상과 일정이 포함될 것`,
          assigneeId: p.id,
          // The first item comes first; the others build on it.
          after: i === 0 ? [] : [0],
        })),
      } as T;
    }
    throw new Error(`MockLLM cannot generate JSON for ${ctx.kind}`);
  }
}

const MOCK_NAMES = ["김하늘", "이도윤", "박서연", "최민준", "정유나", "강지호"];

function mockText(ctx: LLMContext): string {
  switch (ctx.kind) {
    case "task":
      return [
        `## ${ctx.title}`,
        "",
        `${ctx.role} ${ctx.agentName}입니다. 요청하신 작업 결과를 정리했습니다.`,
        "",
        "1. 목표와 범위를 정의했습니다.",
        "2. 핵심 리스크 세 가지를 파악하고 대응책을 마련했습니다.",
        "3. 다음 단계로 이해관계자 리뷰를 제안합니다.",
        "",
        "*(mock 모드 응답입니다. ANTHROPIC_API_KEY를 설정하면 실제 Claude가 일합니다.)*",
      ].join("\n");
    case "review":
      // Send the first attempt back once, approve the revision.
      return ctx.revision === 0
        ? "CHANGES: 근거 자료와 수치를 한두 개 더 보강해 주세요.\n전체 방향은 좋습니다."
        : "APPROVE\n피드백이 잘 반영됐습니다.";
    case "chat":
      return `${ctx.role} ${ctx.agentName}입니다. "${ctx.message.slice(0, 30)}" 관련해서는 먼저 목표와 기한을 정하고, 초안을 오늘 안에 공유드리겠습니다. 업무로 등록해 주시면 바로 시작할게요.`;
    case "poll":
      // Speak twice, then pass - enough to show floor control without an endless meeting.
      return ctx.turnsTaken < 2 && ctx.remaining > 0 ? `SPEAK: ${ctx.agentName} 관점에서 보탤 내용이 있습니다` : "PASS";
    case "meeting":
      if (ctx.opening) {
        const invite = ctx.others.at(-1);
        return `오늘은 "${ctx.topic}"에 대해 우선순위와 담당을 정하려고 합니다. 목표는 이번 분기 안에 검증 가능한 결과를 내는 것입니다.${invite ? ` @${invite}님 의견부터 들어볼까요?` : ""}`;
      }
      return ctx.last
        ? `${ctx.role} 입장에서 정리하면, "${ctx.topic}"은(는) 작게 시작해서 빠르게 검증하는 방향에 동의합니다. 제가 맡을 부분을 이번 주 안에 초안으로 공유하겠습니다.`
        : `${ctx.role}로서 보면 "${ctx.topic}"에서 가장 중요한 건 우선순위입니다. 사용자 가치가 가장 큰 항목부터 정하고, 제 쪽에서는 필요한 리소스를 추정해 보겠습니다.`;
    default:
      return "";
  }
}
