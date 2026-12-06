import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { ChatMessage, ChatSession, ProposedTask } from "../../shared/types.ts";
import { readMd, writeMdAtomic } from "../core/md.ts";
import { chatsDir } from "../core/paths.ts";
import { resolveRunners } from "../core/settings.ts";
import { runHarnessTurn } from "../harness/index.ts";
import { getProject } from "./store.ts";

function chatFilePath(projectSlug: string, chatId: string): string {
  return join(chatsDir(projectSlug), `${chatId}.md`);
}

export function loadChatSession(projectSlug: string, chatId: string): ChatSession | null {
  const parsed = readMd<Record<string, any>>(chatFilePath(projectSlug, chatId));
  if (!parsed) return null;
  return {
    id: String(parsed.data.id ?? chatId),
    project: projectSlug,
    harnessSessionId: typeof parsed.data.harnessSessionId === "string" ? parsed.data.harnessSessionId : undefined,
    messages: Array.isArray(parsed.data.messages) ? (parsed.data.messages as ChatMessage[]) : [],
    updatedAt: String(parsed.data.updatedAt ?? new Date().toISOString()),
  };
}

export function listChatSessions(projectSlug: string): ChatSession[] {
  const dir = chatsDir(projectSlug);
  if (!existsSync(dir)) return [];
  const sessions: ChatSession[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".md")) continue;
    const s = loadChatSession(projectSlug, file.slice(0, -3));
    if (s) sessions.push(s);
  }
  return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function saveChatSession(session: ChatSession): void {
  mkdirSync(chatsDir(session.project), { recursive: true });
  const readableBody = session.messages
    .map((m) => `### ${m.role === "user" ? "User" : "Assistant"} (${m.at})\n\n${m.content}`)
    .join("\n\n---\n\n");
  writeMdAtomic(
    chatFilePath(session.project, session.id),
    {
      id: session.id,
      project: session.project,
      harnessSessionId: session.harnessSessionId,
      updatedAt: session.updatedAt,
      messages: session.messages,
    },
    readableBody,
  );
}

/** Extracts ` ```factory-task ... ``` ` JSON blocks from an assistant response into ProposedTask cards. */
export function extractTaskProposals(text: string): { cleanText: string; proposals: ProposedTask[] } {
  const blockRe = /```factory-task\s*\r?\n([\s\S]*?)```/g;
  const proposals: ProposedTask[] = [];
  const cleanText = text
    .replace(blockRe, (_full, jsonBody: string) => {
      try {
        const parsed = JSON.parse(jsonBody.trim());
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) {
          if (!item || typeof item !== "object" || typeof item.title !== "string" || !item.title.trim()) continue;
          proposals.push({
            id: `prop-${randomBytes(3).toString("hex")}`,
            title: item.title.trim(),
            body: typeof item.body === "string" ? item.body.trim() : "",
            mode: item.mode === "goal" ? "goal" : "normal",
            doneWhen: Array.isArray(item.doneWhen) ? item.doneWhen.map(String).filter(Boolean) : [],
          });
        }
      } catch {
        // Ignore malformed block
      }
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { cleanText, proposals };
}

function buildChatSystemPrompt(projectName: string, userMessage: string, isFirstTurn: boolean): string {
  if (!isFirstTurn) {
    return [
      userMessage,
      "",
      "(Reminder: whenever you propose concrete backlog task(s), emit one or more ```factory-task JSON blocks with {title, body, mode: \"normal\"|\"goal\", doneWhen: string[]}.)",
    ].join("\n");
  }

  return [
    `You are the **Task Drafting Assistant** for Factory on project "${projectName}".`,
    `You have read-only access to this repository. Help the user clarify ideas, inspect relevant files, and break work down into crisp, well-scoped backlog tasks.`,
    "",
    "Whenever you have concrete task proposal(s) ready for the backlog, include one ```factory-task JSON block per task (or a JSON array):",
    "```factory-task",
    JSON.stringify(
      {
        title: "Concise imperative task title",
        body: "Grounded description mentioning relevant files and expected behavior.",
        mode: "normal",
        doneWhen: ["Optional specific verifiable criterion (especially for mode: goal)"],
      },
      null,
      2,
    ),
    "```",
    "- Use `mode: \"normal\"` for straightforward changes and `mode: \"goal\"` for larger multi-step goals that should iterate until the repo checklist + `doneWhen` items all pass.",
    "- Keep prose brief and direct.",
    "",
    "User message:",
    userMessage,
  ].join("\n");
}

export async function sendChatMessage(
  projectSlug: string,
  input: { chatId?: string; message: string },
): Promise<ChatSession> {
  const project = getProject(projectSlug);
  if (!project) throw new Error(`Project not found: ${projectSlug}`);
  const text = input.message.trim();
  if (!text) throw new Error("Message cannot be empty.");

  let session: ChatSession =
    (input.chatId ? loadChatSession(projectSlug, input.chatId) : null) ?? {
      id: `chat-${Date.now()}-${randomBytes(2).toString("hex")}`,
      project: projectSlug,
      messages: [],
      updatedAt: new Date().toISOString(),
    };

  const isFirstTurn = session.messages.length === 0;
  session.messages.push({
    id: `msg-${randomBytes(3).toString("hex")}`,
    role: "user",
    content: text,
    at: new Date().toISOString(),
  });
  session.updatedAt = new Date().toISOString();
  saveChatSession(session);

  const runners = resolveRunners(project.config.runners);
  const prompt = buildChatSystemPrompt(project.name, text, isFirstTurn);

  const res = await runHarnessTurn({
    runner: runners.chat,
    cwd: project.path,
    prompt,
    readOnly: true,
    resumeSession: session.harnessSessionId,
  });

  if (res.sessionId) session.harnessSessionId = res.sessionId;
  const rawReply = res.finalText || res.error || res.allText || "(No response from agent.)";
  const { cleanText, proposals } = extractTaskProposals(rawReply);

  session.messages.push({
    id: `msg-${randomBytes(3).toString("hex")}`,
    role: "assistant",
    content: cleanText || (proposals.length ? `Proposed ${proposals.length} task(s) below:` : rawReply),
    proposals: proposals.length ? proposals : undefined,
    at: new Date().toISOString(),
  });
  session.updatedAt = new Date().toISOString();
  saveChatSession(session);
  return session;
}

export function markProposalAdded(projectSlug: string, chatId: string, proposalId: string, addedSlug: string): void {
  const session = loadChatSession(projectSlug, chatId);
  if (!session) return;
  for (const m of session.messages) {
    if (!m.proposals) continue;
    for (const p of m.proposals) {
      if (p.id === proposalId) p.addedSlug = addedSlug;
    }
  }
  saveChatSession(session);
}
