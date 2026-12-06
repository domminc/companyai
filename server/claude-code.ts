/**
 * Employees powered by the Claude subscription instead of the metered API: each request is handed
 * to the Claude Code program installed on this computer (`claude -p`), which is signed in with
 * the owner's Claude account. Nothing here ever sends an API key, so nothing is billed per token.
 * Node only: a Cloudflare Worker cannot run a program.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { JSONRequest, LLM, TextRequest } from "../engine/llm";
import { safeName } from "../engine/files";

const TIMEOUT_MS = 30 * 60_000;
const MAX_PARALLEL = 3;

/** How much of the subscription's allowance is used, as Claude Code last reported it. */
export interface SubscriptionUsage {
  /** "allowed", "allowed_warning" or "rejected". */
  status: string;
  /** 0..1 of the current window, when reported. */
  utilization?: number;
  window?: string;
  resetsAt?: string;
  at: string;
}

export interface ClaudeCodeStatus {
  installed: boolean;
  loggedIn: boolean;
  /** How it is signed in; "oauth_token" and "claude.ai" mean a subscription. */
  authMethod?: string;
  version?: string;
}

export function findClaudeCode(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.CLAUDE_CODE_BIN && existsSync(env.CLAUDE_CODE_BIN)) return env.CLAUDE_CODE_BIN;
  const home = homedir();
  const dirs = [...(env.PATH ?? "").split(":"), join(home, ".local/bin"), join(home, ".claude/local"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const dir of dirs) {
    if (dir && existsSync(join(dir, "claude"))) return join(dir, "claude");
  }
  return null;
}

/** The environment for the program: never an API key, so it can only use the signed-in account. */
function subscriptionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"]) delete out[key];
  return out;
}

export interface FigmaStatus {
  /** The Figma connection is registered in Claude Code. */
  added: boolean;
  /** ...and signed in. */
  connected: boolean;
  detail?: string;
}

const FIGMA_MCP_URL = "https://mcp.figma.com/mcp";

/** Whether Claude Code on this computer is connected to Figma (its official MCP server). */
export function figmaStatus(bin: string | null = findClaudeCode()): FigmaStatus {
  if (!bin) return { added: false, connected: false, detail: "Claude Code가 설치되어 있지 않습니다." };
  const r = spawnSync(bin, ["mcp", "list"], { encoding: "utf8", timeout: 60_000, cwd: homedir(), env: subscriptionEnv(process.env) });
  const line = `${r.stdout ?? ""}`.split("\n").find((l) => /^figma:/i.test(l.trim()));
  if (!line) return { added: false, connected: false };
  const connected = /connected/i.test(line) && !/needs auth|failed|not connected/i.test(line);
  return { added: true, connected, detail: line.split(" - ").at(-1)?.trim() };
}

/**
 * Registers Figma in Claude Code (once) and starts the sign-in: the browser on this computer opens
 * Figma's "allow" page. The sign-in command only works in a terminal, so it is given a pretend one
 * (`script`). The page's address is returned too, for when the browser does not open by itself.
 */
export async function connectFigma(bin: string): Promise<{ started: boolean; url?: string; detail?: string }> {
  if (!figmaStatus(bin).added) {
    const add = spawnSync(bin, ["mcp", "add", "--scope", "user", "--transport", "http", "figma", FIGMA_MCP_URL], { encoding: "utf8", timeout: 30_000, cwd: homedir(), env: subscriptionEnv(process.env) });
    if (add.status !== 0) return { started: false, detail: `${add.stderr || add.stdout}`.trim().slice(0, 300) };
  }
  const quoted = `'${bin.replace(/'/g, `'\\''`)}' mcp login figma`;
  const args = process.platform === "darwin" ? ["-q", "/dev/null", bin, "mcp", "login", "figma"] : ["-qc", quoted, "/dev/null"];
  // stdin stays open: the command waits there for a pasted address, and must not see "end of input".
  const child = spawn("script", args, { cwd: homedir(), env: subscriptionEnv(process.env), stdio: ["pipe", "pipe", "pipe"], detached: true });
  setTimeout(() => child.kill(), 10 * 60_000).unref();
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const finish = (result: { started: boolean; url?: string; detail?: string }) => {
      if (done) return;
      done = true;
      child.unref();
      resolve(result);
    };
    const read = (chunk: unknown) => {
      out += String(chunk);
      const url = out.match(/https:\/\/www\.figma\.com\/oauth\/[^\s\u001b\u0007]+/)?.[0];
      if (url) finish({ started: true, url });
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
    child.on("error", (err) => finish({ started: false, detail: `로그인 프로그램을 실행하지 못했습니다: ${err.message}` }));
    child.on("close", (code) => finish(code === 0 ? { started: true } : { started: false, detail: out.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").trim().slice(-300) }));
    setTimeout(() => finish({ started: true }), 8000).unref();
  });
}

export function claudeCodeStatus(bin: string | null = findClaudeCode()): ClaudeCodeStatus {
  if (!bin) return { installed: false, loggedIn: false };
  const version = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 15_000 }).stdout?.trim().split(" ")[0];
  const r = spawnSync(bin, ["auth", "status"], { encoding: "utf8", timeout: 20_000, env: subscriptionEnv(process.env) });
  try {
    const info = JSON.parse(r.stdout) as { loggedIn?: boolean; authMethod?: string };
    return { installed: true, loggedIn: !!info.loggedIn, authMethod: info.authMethod, version };
  } catch {
    return { installed: true, loggedIn: false, version };
  }
}

function explain(message: string): string {
  if (/login|log in|not authenticated|invalid api key|authentication/i.test(message)) {
    return "Claude Code에 로그인되어 있지 않습니다. 터미널에서 `claude auth login` 을 실행해 Claude 계정으로 로그인하세요.";
  }
  if (/limit|quota|overloaded|rate/i.test(message)) return `Claude 구독 사용 한도에 걸렸습니다. 잠시 뒤 다시 시도하세요. (${message.slice(0, 200)})`;
  return message.slice(0, 500) || "Claude Code가 답하지 못했습니다.";
}

function describeTool(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const detail = [i.query, i.url, i.file_path, i.description].find((v): v is string => typeof v === "string" && !!v.trim());
  const label = name.replace(/^mcp__/, "").replace(/__/g, ": ");
  return detail ? `${label}: ${detail.length > 60 ? `${detail.slice(0, 60)}…` : detail}` : label;
}

export class ClaudeCodeLLM implements LLM {
  readonly name = "claude-code";
  usage?: SubscriptionUsage;
  private running = 0;
  private waiting: (() => void)[] = [];

  constructor(
    private bin: string,
    private opts: { env?: NodeJS.ProcessEnv; onUsage?: (usage: SubscriptionUsage) => void } = {},
  ) {}

  setBin(bin: string) {
    this.bin = bin;
  }

  /** A few at a time: every request is a whole program, and the subscription has a rate limit. */
  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running >= MAX_PARALLEL) await new Promise<void>((r) => this.waiting.push(r));
    this.running++;
    try {
      return await fn();
    } finally {
      this.running--;
      this.waiting.shift()?.();
    }
  }

  private run(args: string[], prompt: string, cwd: string, onLine: (event: any) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.bin, args, { cwd, env: subscriptionEnv(this.opts.env ?? process.env), stdio: ["pipe", "pipe", "pipe"] });
      let buffer = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("Claude Code가 30분 안에 끝내지 못해 중단했습니다."));
      }, TIMEOUT_MS);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          try {
            onLine(JSON.parse(line));
          } catch (err) {
            if (!(err instanceof SyntaxError)) {
              clearTimeout(timer);
              child.kill("SIGKILL");
              reject(err);
            }
          }
        }
      });
      child.stderr.on("data", (c) => (stderr += String(c)));
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(new Error(`Claude Code를 실행하지 못했습니다: ${err.message}`));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (buffer.trim()) {
          try {
            onLine(JSON.parse(buffer));
          } catch (err) {
            if (!(err instanceof SyntaxError)) return reject(err);
          }
        }
        if (code === 0) resolve();
        else reject(new Error(explain(stderr.trim() || `Claude Code가 오류로 끝났습니다 (${code}).`)));
      });
      child.stdin.end(prompt);
    });
  }

  private noteUsage(event: any) {
    const info = event?.rate_limit_info;
    if (!info) return;
    const window = info.rateLimitType as string | undefined;
    const utilization = window ? info.unifiedWindows?.[window]?.utilization : undefined;
    this.usage = {
      status: String(info.status ?? "allowed"),
      ...(typeof utilization === "number" ? { utilization } : {}),
      ...(window ? { window } : {}),
      ...(info.resetsAt ? { resetsAt: new Date(info.resetsAt * 1000).toISOString() } : {}),
      at: new Date().toISOString(),
    };
    this.opts.onUsage?.(this.usage);
  }

  private baseArgs(req: TextRequest, tools: string[], opts: { figma?: boolean } = {}): string[] {
    const allowed = opts.figma ? [...tools, "mcp__figma"] : tools;
    return [
      "-p",
      "--model",
      req.model,
      "--system-prompt",
      req.system,
      "--no-session-persistence",
      // Nothing from this computer's own Claude Code setup (its CLAUDE.md, hooks, plugins) leaks into the
      // employees - except for Figma work, which needs the Figma connection stored in the user's setup.
      "--setting-sources",
      opts.figma ? "user" : "",
      "--tools",
      tools.join(","),
      ...(allowed.length ? ["--allowedTools", allowed.join(","), "--permission-mode", "dontAsk"] : []),
      ...(req.effort && !req.model.includes("haiku") ? ["--effort", req.effort] : []),
    ];
  }

  streamText(req: TextRequest, onDelta: (text: string) => void, onTool?: (tool: string | null) => void): Promise<string> {
    return this.slot(async () => {
      const dir = await mkdtemp(join(tmpdir(), "companyai-cc-"));
      try {
        const tools: string[] = [];
        let prompt = req.prompt;
        if (req.media?.length) {
          // Pictures and PDFs are put in the working folder; Claude Code reads them from there.
          const names: string[] = [];
          for (const [i, m] of req.media.entries()) {
            const name = `${i + 1}-${safeName(m.name)}`;
            await writeFile(join(dir, name), m.data);
            names.push(name);
          }
          tools.push("Read");
          prompt = `The attached files are saved in the current folder. Read each of them with the Read tool before answering:\n${names.map((n) => `- ${n}`).join("\n")}\n\n${prompt}`;
        }
        if (req.tools?.includes("web")) tools.push("WebSearch", "WebFetch");
        const figma = !!req.tools?.includes("figma");
        // Figma's own how-to guides are MCP resources; the employee reads them before drawing.
        if (figma) tools.push("ListMcpResourcesTool", "ReadMcpResourceTool");

        let out = "";
        let afterTool = false;
        let failure: string | undefined;
        let final: string | undefined;
        await this.run([...this.baseArgs(req, tools, { figma }), "--output-format", "stream-json", "--verbose", "--include-partial-messages"], prompt, dir, (event) => {
          if (event.type === "stream_event") {
            const e = event.event;
            if (e?.type === "content_block_start" && e.content_block?.type === "tool_use") {
              afterTool = true;
              onTool?.(describeTool(e.content_block.name, undefined));
            } else if (e?.type === "content_block_start" && e.content_block?.type === "text" && afterTool) {
              if (out && !out.endsWith("\n\n")) {
                out += "\n\n";
                onDelta("\n\n");
              }
              afterTool = false;
              onTool?.(null);
            } else if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") {
              out += e.delta.text;
              onDelta(e.delta.text);
            }
          } else if (event.type === "assistant") {
            for (const block of event.message?.content ?? []) if (block.type === "tool_use") onTool?.(describeTool(block.name, block.input));
          } else if (event.type === "rate_limit_event") {
            this.noteUsage(event);
          } else if (event.type === "result" || event.subtype === "success" || event.is_error !== undefined) {
            if (event.is_error) failure = String(event.result ?? event.subtype ?? "");
            else if (typeof event.result === "string") final = event.result;
          }
        });
        onTool?.(null);
        if (failure !== undefined) throw new Error(explain(failure));
        if (!out && final) {
          out = final;
          onDelta(final);
        }
        return out;
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    });
  }

  generateJSON<T>(req: JSONRequest): Promise<T> {
    return this.slot(async () => {
      const dir = await mkdtemp(join(tmpdir(), "companyai-cc-"));
      try {
        let result: any;
        await this.run([...this.baseArgs(req, []), "--output-format", "json", "--json-schema", JSON.stringify(req.schema)], req.prompt, dir, (event) => {
          if (event?.type === "rate_limit_event") this.noteUsage(event);
          else if (event && (event.structured_output !== undefined || event.is_error !== undefined)) result = event;
        });
        if (!result) throw new Error("Claude Code가 답하지 않았습니다.");
        if (result.is_error) throw new Error(explain(String(result.result ?? "")));
        if (result.structured_output !== undefined) return result.structured_output as T;
        return JSON.parse(String(result.result)) as T;
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    });
  }
}
