import { useEffect, useState } from "react";
import { api, type ClaudeStatus } from "../api";
import { ErrorText, Modal, useAction } from "./common";

const WINDOW_LABEL: Record<string, string> = { five_hour: "5시간 한도", seven_day: "주간 한도", seven_day_opus: "주간 Opus 한도" };

/** How the employees are powered: the owner's Claude subscription (no per-use bill) or an API key. */
export function ClaudeKeyDialog({ canEdit, onClose }: { canEdit: boolean; onClose: () => void }) {
  const [status, setStatus] = useState<ClaudeStatus | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [showApi, setShowApi] = useState(false);
  const load = useAction();
  const save = useAction();

  useEffect(() => {
    void load.run(async () => setStatus(await api.claudeStatus(true)));
  }, [load.run]);

  const sub = status?.subscription;
  const usage = sub?.usage;
  return (
    <Modal title="Claude 연결" onClose={onClose}>
      <div className="stack">
        <ErrorText error={load.error} />
        {!status && !load.error && <p className="muted">확인하는 중…</p>}
        {status && (
          <p>
            지금은{" "}
            <strong>
              {status.mode === "subscription" ? "Claude 구독" : status.mode === "api" ? "Claude API (쓴 만큼 요금)" : "데모 모드 (가짜 답)"}
            </strong>
            {status.mode === "subscription" ? "으로 일합니다. API 요금은 나가지 않습니다." : "로 일합니다."}
          </p>
        )}

        {status && sub && (
          <div className="card stack">
            <strong>구독으로 사용 (권장)</strong>
            <p className="muted small">
              이 컴퓨터에 설치된 Claude Code가 대표님의 Claude 계정으로 일을 처리합니다. 이미 내고 있는 구독 안에서 돌아가고, 한도에 닿으면 풀릴 때까지 기다립니다.
            </p>
            <ul className="check-list">
              <li>{sub.installed ? "✅" : "❌"} Claude Code 설치{sub.version ? ` (${sub.version})` : ""}</li>
              <li>{sub.loggedIn ? "✅" : "❌"} Claude 계정 로그인</li>
            </ul>
            {!sub.installed && <p className="small">터미널에서 CompanyAI 설치 명령을 다시 실행하면 함께 설치됩니다.</p>}
            {sub.installed && !sub.loggedIn && (
              <p className="small">
                터미널에서 <code>claude auth login</code> 을 실행해 로그인한 뒤 이 창을 다시 열어 주세요.
              </p>
            )}
            {usage && (
              <p className="small">
                {WINDOW_LABEL[usage.window ?? ""] ?? "사용 한도"}
                {usage.utilization !== undefined && <> {Math.round(usage.utilization * 100)}% 사용</>}
                {usage.status === "rejected" && <strong> · 한도에 닿았습니다</strong>}
                {usage.resetsAt && <span className="muted"> · {new Date(usage.resetsAt).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" })}에 풀림</span>}
              </p>
            )}
            {canEdit && status.mode !== "subscription" && (
              <div className="row end">
                <button className="btn primary" disabled={save.busy || !sub.installed || !sub.loggedIn} onClick={() => save.run(async () => setStatus(await api.setProvider("subscription")))}>
                  구독으로 전환
                </button>
              </div>
            )}
            {canEdit && status.mode === "subscription" && status.choice !== "subscription" && (
              <div className="row between">
                <span className="muted small">"구독으로만"을 켜면 API 키가 있어도 절대 쓰지 않습니다.</span>
                <button className="btn" disabled={save.busy} onClick={() => save.run(async () => setStatus(await api.setProvider("subscription")))}>
                  구독으로만 쓰기
                </button>
              </div>
            )}
            {status.choice === "subscription" && <p className="muted small">🔒 구독으로만 쓰도록 고정되어 있습니다.</p>}
          </div>
        )}
        {status && !sub && <p className="muted small">클라우드에 올린 버전에서는 구독을 쓸 수 없어 API 키로 일합니다. 구독으로 쓰려면 Mac에서 실행하세요.</p>}

        {status?.source === "env" && <p className="muted small">서버 설정(환경 변수)에 API 키가 들어 있습니다.</p>}
        {canEdit && status && status.source !== "env" && (
          <>
            {sub && !showApi && status.mode !== "api" && (
              <button className="btn ghost small" onClick={() => setShowApi(true)}>
                API 키로 쓰기 (쓴 만큼 요금)
              </button>
            )}
            {(!sub || showApi || status.mode === "api") && (
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  save.run(async () => {
                    setStatus(await api.setClaudeKey(apiKey));
                    setApiKey("");
                  });
                }}
              >
                <label>
                  Anthropic API 키 {status.source === "app" && <span className="muted small">(저장됨: {status.keyHint})</span>}
                  <input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="sk-ant-..." autoComplete="off" spellCheck={false} />
                </label>
                <p className="muted small">
                  키는{" "}
                  <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noreferrer">
                    console.anthropic.com
                  </a>
                  에서 만듭니다. 직원이 일할 때마다 쓴 만큼 요금이 나갑니다.
                </p>
                <div className="row between">
                  {status.source === "app" ? (
                    <button type="button" className="btn ghost small danger-text" disabled={save.busy} onClick={() => save.run(async () => setStatus(await api.removeClaudeKey()))}>
                      키 지우기
                    </button>
                  ) : (
                    <span />
                  )}
                  <div className="row tight">
                    {status.source === "app" && status.mode !== "api" && (
                      <button type="button" className="btn" disabled={save.busy} onClick={() => save.run(async () => setStatus(await api.setProvider("api")))}>
                        API로 전환
                      </button>
                    )}
                    <button className="btn primary" disabled={!apiKey.trim() || save.busy}>
                      {save.busy ? "확인하는 중…" : status.source === "app" ? "키 바꾸기" : "키 저장"}
                    </button>
                  </div>
                </div>
              </form>
            )}
          </>
        )}
        <ErrorText error={save.error} />
        {!canEdit && <p className="muted small">연결 방식은 소유자만 바꿀 수 있습니다.</p>}
      </div>
    </Modal>
  );
}
