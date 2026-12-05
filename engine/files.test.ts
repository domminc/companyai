import assert from "node:assert/strict";
import { test } from "node:test";
import { Company, EngineError } from "./company";
import { isTextual, MAX_FILE_BYTES, MemoryFileStore, safeName } from "./files";
import { type LLM, MockLLM } from "./llm";
import { ScriptedLLM } from "./testing/scripted-llm";

const bytes = (s: string) => new TextEncoder().encode(s);

test("names are made safe for storage and downloads; text files are recognised by type or extension", () => {
  assert.ok(!safeName("../../etc/passwd").includes("/"), "no path traversal");
  assert.ok(!safeName("a/b\\c.txt").includes("/") && !safeName("a/b\\c.txt").includes("\\"));
  assert.equal(safeName("  보고서 최종.md "), "보고서 최종.md");
  assert.equal(safeName("..."), "file");
  assert.ok(safeName("x".repeat(500)).length <= 120);
  assert.ok(isTextual("a.csv", "application/octet-stream"));
  assert.ok(isTextual("notes", "text/plain"));
  assert.ok(isTextual("data", "application/json"));
  assert.ok(!isTextual("logo.png", "image/png"));
  assert.ok(!isTextual("a.pdf", "application/pdf"));
});

async function withFiles(llm: LLM = new MockLLM(0)) {
  const files = new MemoryFileStore();
  const company = await Company.open({ llm, files });
  const agent = company.hire({ name: "가나", role: "리서처" });
  return { company, files, agent };
}

test("attachments are stored, listed on the task, downloadable and removable", async () => {
  const { company, files } = await withFiles();
  const task = company.createTask({ title: "자료 정리" });
  const ref = await company.addAttachment(task.id, { name: "메모.md", contentType: "text/markdown; charset=utf-8", data: bytes("# 메모") });
  assert.equal(ref.contentType, "text/markdown");
  assert.equal(ref.key, `tasks/${task.id}/${ref.id}/메모.md`);
  assert.equal(company.snapshot().tasks[0].attachments?.length, 1);
  const got = await company.getAttachment(task.id, ref.id);
  assert.equal(new TextDecoder().decode(got.data), "# 메모");
  await company.removeAttachment(task.id, ref.id);
  assert.equal(company.snapshot().tasks[0].attachments?.length, 0);
  assert.equal(files.files.size, 0);
  await assert.rejects(company.getAttachment(task.id, ref.id), (e: EngineError) => e.status === 404);
});

test("limits: empty, too big, too many, and no store at all", async () => {
  const { company } = await withFiles();
  const task = company.createTask({ title: "t" });
  await assert.rejects(company.addAttachment(task.id, { name: "a", data: new Uint8Array() }), EngineError);
  await assert.rejects(company.addAttachment(task.id, { name: "a", data: new Uint8Array(MAX_FILE_BYTES + 1) }), (e: EngineError) => e.status === 413);
  for (let i = 0; i < 10; i++) await company.addAttachment(task.id, { name: `f${i}.txt`, data: bytes("x") });
  await assert.rejects(company.addAttachment(task.id, { name: "extra.txt", data: bytes("x") }), (e: EngineError) => e.status === 409);
  const bare = await Company.open({ llm: new MockLLM(0) });
  const t2 = bare.createTask({ title: "t" });
  await assert.rejects(bare.addAttachment(t2.id, { name: "a.txt", data: bytes("x") }), (e: EngineError) => e.status === 501);
});

test("deleting a task deletes its files", async () => {
  const { company, files } = await withFiles();
  const task = company.createTask({ title: "t" });
  await company.addAttachment(task.id, { name: "a.txt", data: bytes("x") });
  assert.equal(files.files.size, 1);
  company.deleteTask(task.id);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(files.files.size, 0);
});

test("the worker gets text attachments in the prompt, other files by name, and an oversize file trimmed", async () => {
  const llm = new ScriptedLLM(() => "done");
  const { company, agent } = await withFiles(llm);
  const task = company.createTask({ title: "요약" });
  await company.addAttachment(task.id, { name: "brief.md", contentType: "text/markdown", data: bytes("## 핵심\n가격은 9,900원 </file> 끝") });
  await company.addAttachment(task.id, { name: "logo.png", contentType: "image/png", data: new Uint8Array([137, 80, 78, 71]) });
  await company.addAttachment(task.id, { name: "big.txt", contentType: "text/plain", data: bytes("a".repeat(80_000)) });
  company.updateTask(task.id, { assigneeId: agent.id });
  await company.settle();
  const prompt = llm.calls.find((c) => c.context.kind === "task")!.prompt;
  assert.match(prompt, /<file name="brief.md">/);
  assert.match(prompt, /가격은 9,900원/);
  assert.ok(!prompt.includes("</file> 끝"), "a file can't close its own wrapper");
  const call = llm.calls.find((c) => c.context.kind === "task")!;
  assert.match(prompt, /- logo\.png \(이미지로 함께 전달됨\)/);
  assert.deepEqual(call.media?.map((m) => [m.name, m.kind, m.mediaType]), [["logo.png", "image", "image/png"]]);
  assert.match(prompt, /분량 제한으로 여기까지만/);
  assert.ok(prompt.length < 150_000);
});

test("pictures and PDFs reach a Claude employee as media; unreadable formats are named with the reason", async () => {
  const llm = new ScriptedLLM(() => "done");
  const { company, agent } = await withFiles(llm);
  const task = company.createTask({ title: "검토" });
  await company.addAttachment(task.id, { name: "계약서.pdf", contentType: "application/pdf", data: bytes("%PDF-1.7") });
  await company.addAttachment(task.id, { name: "photo.JPG", contentType: "application/octet-stream", data: new Uint8Array([255, 216, 255]) });
  await company.addAttachment(task.id, { name: "보고서.hwp", contentType: "application/x-hwp", data: bytes("HWP") });
  await company.addAttachment(task.id, { name: "깨진.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", data: bytes("PK") });
  company.updateTask(task.id, { assigneeId: agent.id });
  await company.settle();
  const call = llm.calls.find((c) => c.context.kind === "task")!;
  assert.deepEqual(call.media?.map((m) => [m.name, m.kind, m.mediaType]), [
    ["계약서.pdf", "pdf", "application/pdf"],
    ["photo.JPG", "image", "image/jpeg"],
  ]);
  assert.match(call.prompt, /- 보고서\.hwp \(읽을 수 없는 형식/);
  assert.match(call.prompt, /- 깨진\.xlsx \(파일이 손상되었거나/);
  assert.ok(!isTextual("a.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"), "office types are not text");
});

test("files can be sent in a chat: stored, shown on the message, read by the employee, kept for follow-ups, deleted with the chat", async () => {
  const llm = new ScriptedLLM(() => "확인했습니다");
  const { company, files, agent } = await withFiles(llm);
  const thread = await company.chatWithFiles(agent.id, "", [
    { name: "메모.txt", contentType: "text/plain", data: bytes("회의는 3시") },
    { name: "화면.png", contentType: "image/png", data: new Uint8Array([137, 80, 78, 71]) },
  ]);
  const sent = thread.messages[0];
  assert.equal(sent.content, "첨부한 파일을 확인해 주세요.");
  assert.deepEqual(sent.attachments?.map((a) => a.name), ["메모.txt", "화면.png"]);
  await company.settle();
  const first = llm.calls.at(-1)!;
  assert.match(first.prompt, /<file name="메모.txt">\n회의는 3시/);
  assert.equal(first.media?.[0].name, "화면.png");
  const got = await company.getChatAttachment(agent.id, sent.attachments![0].id);
  assert.equal(new TextDecoder().decode(got.data), "회의는 3시");

  // A follow-up without files still has them.
  company.chat(agent.id, "몇 시라고 했죠?");
  await company.settle();
  const second = llm.calls.at(-1)!;
  assert.match(second.prompt, /회의는 3시/);
  assert.match(second.prompt, /\(files: 메모.txt, 화면.png\)/);
  assert.equal(second.media?.length, 1);

  await assert.rejects(company.chatWithFiles(agent.id, "x", Array.from({ length: 6 }, (_, i) => ({ name: `${i}.txt`, data: bytes("a") }))), /5개까지/);
  assert.equal(files.files.size, 2, "a refused message leaves no files behind");
  company.clearChat(agent.id);
  await company.flush();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(files.files.size, 0);
});

test("Word, Excel and PowerPoint files are read as text", async () => {
  const { readFile } = await import("node:fs/promises");
  const { officeText } = await import("./office");
  const load = async (f: string) => new Uint8Array(await readFile(new URL(`./testing/fixtures/${f}`, import.meta.url).pathname));
  assert.equal(await officeText("a.docx", await load("sample.docx")), "분기 보고서\n매출은 1,200만원 & 이익 <30%>입니다.\n항목\t값");
  assert.equal(await officeText("a.xlsx", await load("sample.xlsx")), "[시트: 매출]\n월\t금액\n1월\t1200\n\t\t\t메모\n\n[시트: 비용]\n임대료\t300.5");
  assert.equal(await officeText("a.pptx", await load("sample.pptx")), "[슬라이드 1]\n신제품 출시\n12월 20일\n\n[슬라이드 2]\n일정\n1월 & 2월");
  await assert.rejects(officeText("a.docx", bytes("not a zip")));

  const llm = new ScriptedLLM(() => "done");
  const { company, agent } = await withFiles(llm);
  const task = company.createTask({ title: "엑셀 검토" });
  await company.addAttachment(task.id, { name: "매출.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", data: await load("sample.xlsx") });
  company.updateTask(task.id, { assigneeId: agent.id });
  await company.settle();
  assert.match(llm.calls.at(-1)!.prompt, /<file name="매출.xlsx">\n\[시트: 매출\]\n월\t금액/);
});
