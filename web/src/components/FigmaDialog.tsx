import { useEffect, useState } from "react";
import { api } from "../api";
import { ErrorText, Modal, useAction } from "./common";

type Status = Awaited<ReturnType<typeof api.figmaStatus>>;

/** Connects the company's Figma account, so employees with the Figma tool can read and draw there. */
export function FigmaDialog({ onClose }: { onClose: () => void }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [url, setUrl] = useState<string>();
  const load = useAction();
  const connect = useAction();

  useEffect(() => {
    void load.run(async () => setStatus(await api.figmaStatus()));
  }, [load.run]);
  // After the browser sign-in starts, look again every few seconds until it is done.
  useEffect(() => {
    if (!waiting || status?.connected) return;
    const id = setInterval(() => void api.figmaStatus().then(setStatus, () => {}), 4000);
    return () => clearInterval(id);
  }, [waiting, status?.connected]);

  return (
    <Modal title="피그마 연결" onClose={onClose}>
      <div className="stack">
        <ErrorText error={load.error} />
        {!status && !load.error && <p className="muted">확인하는 중… (10초쯤 걸릴 수 있습니다)</p>}
        {status?.connected && (
          <>
            <p>
              ✅ <strong>피그마에 연결되어 있습니다.</strong>
            </p>
            <p className="muted small">
              직원 정보에서 <strong>🎨 피그마</strong> 도구를 켠 직원은 피그마 링크의 디자인을 읽고, 플로우차트·화면 흐름·와이어프레임을 피그마/피그잼에 직접 그립니다. 그린 파일의 링크는
              답변에 함께 옵니다.
            </p>
          </>
        )}
        {status && !status.connected && (
          <>
            <p>아직 피그마에 연결되어 있지 않습니다.</p>
            <p className="muted small">
              아래 버튼을 누르면 <strong>이 서버가 돌고 있는 컴퓨터(Mac)의 브라우저</strong>에 피그마 로그인 창이 열립니다. 거기서 "허용"을 누르면 끝납니다. 밖에서 접속 중이라면 Mac
              앞에서 해 주세요.
            </p>
            {waiting && <p className="notice-line">브라우저에서 허용을 누르면 여기가 자동으로 바뀝니다…</p>}
            {waiting && url && (
              <p className="small">
                로그인 창이 안 열렸다면{" "}
                <a href={url} target="_blank" rel="noreferrer">
                  여기를 눌러 여세요
                </a>{" "}
                (Mac의 브라우저에서 열어야 합니다).
              </p>
            )}
            <p className="muted small">
              그래도 안 되면 Mac의 터미널에서 <code>claude mcp login figma</code> 를 실행하세요.
            </p>
            <ErrorText error={connect.error} />
            <div className="row end">
              <button
                className="btn primary"
                disabled={connect.busy}
                onClick={() =>
                  connect.run(async () => {
                    setUrl((await api.connectFigma()).url);
                    setWaiting(true);
                  })
                }
              >
                {waiting ? "로그인 창 다시 열기" : "피그마 연결하기"}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
