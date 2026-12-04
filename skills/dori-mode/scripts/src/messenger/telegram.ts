import type { Clock } from "../run.ts";
import { guardText, type Http, MessengerError, withBackoff } from "./http.ts";

export type TgTarget = { readonly chatId: number | string; readonly threadId?: number };

const retryAfter = (body: string): number | undefined => {
  try {
    const n = (JSON.parse(body) as { parameters?: { retry_after?: number } }).parameters?.retry_after;
    return typeof n === "number" ? n : undefined;
  } catch {
    return undefined;
  }
};

export type InlineKeyboard = {
  readonly inline_keyboard: { readonly text: string; readonly callback_data: string }[][];
};

export class Telegram {
  constructor(
    private readonly http: Http,
    private readonly clock: Clock,
    private readonly botToken: string,
    private readonly base = "https://api.telegram.org",
  ) {}

  async call<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
    const res = await withBackoff(
      this.http,
      this.clock,
      {
        method: "POST",
        url: `${this.base}/bot${this.botToken}/${method}`,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
      },
      undefined,
      retryAfter,
    );
    const body = JSON.parse(res.body || "{}") as {
      ok?: boolean;
      result?: T;
      description?: string;
      error_code?: number;
    };
    if (!body.ok)
      throw new MessengerError(`telegram ${method}: ${body.description ?? res.status}`, body.error_code ?? res.status);
    return body.result as T;
  }

  private where(t: TgTarget): Record<string, unknown> {
    return { chat_id: t.chatId, ...(t.threadId ? { message_thread_id: t.threadId } : {}) };
  }

  async send(t: TgTarget, text: string, rich = false): Promise<number> {
    const r = await this.call<{ message_id: number }>("sendMessage", {
      ...this.where(t),
      text: guardText(text),
      ...(rich ? { parse_mode: "HTML" } : {}),
    });
    return r.message_id;
  }

  async edit(t: TgTarget, messageId: number, text: string, rich = false): Promise<void> {
    await this.call("editMessageText", {
      chat_id: t.chatId,
      message_id: messageId,
      text: guardText(text),
      ...(rich ? { parse_mode: "HTML" } : {}),
    });
  }

  /**
   * Replaces a message's buttons. A tap that is answered twice asks for the same keyboard again, and Telegram answers
   * that edit with 400 "message is not modified": the keyboard is already the one asked for, so the call succeeded in
   * what it was for. Every other failure still throws.
   */
  async editMarkup(t: TgTarget, messageId: number, markup: InlineKeyboard): Promise<void> {
    try {
      await this.call("editMessageReplyMarkup", { chat_id: t.chatId, message_id: messageId, reply_markup: markup });
    } catch (e) {
      if (!(e instanceof MessengerError && e.status === 400 && /message is not modified/i.test(e.message))) throw e;
    }
  }

  /**
   * Takes a message's buttons away after its press has been answered. The buttons are cosmetic by then, while a message
   * the owner deleted, or one Telegram refuses to edit after 48 hours, would otherwise throw into the listener's catch
   * and cost the next reply: every refusal here is reported as a line and swallowed, never rethrown.
   */
  async clearMarkup(t: TgTarget, messageId: number): Promise<void> {
    await this.editMarkupQuietly(t, messageId, { inline_keyboard: [] });
  }

  /** A keyboard edit made after the owner has their answer: whatever Telegram refuses is one MARKUP_ERROR line. */
  async editMarkupQuietly(t: TgTarget, messageId: number, markup: InlineKeyboard): Promise<void> {
    try {
      await this.editMarkup(t, messageId, markup);
    } catch (e) {
      console.log(`MARKUP_ERROR ${messageId} ${String(e).slice(0, 160)}`);
    }
  }

  /** Uploads a video (multipart, so no JSON body); Telegram bots may send files up to 50 MB. */
  sendVideo(t: TgTarget, bytes: Uint8Array<ArrayBuffer>, filename: string, caption = ""): Promise<number> {
    return this.upload("sendVideo", "video", new Blob([bytes], { type: "video/mp4" }), filename, t, caption, {
      supports_streaming: "true",
    });
  }

  /** Uploads a photo (PNG or JPEG bytes) with an optional caption. */
  sendPhoto(t: TgTarget, bytes: Uint8Array<ArrayBuffer>, filename: string, caption = ""): Promise<number> {
    return this.upload("sendPhoto", "photo", new Blob([bytes], { type: "image/png" }), filename, t, caption);
  }

  /** Uploads any file (a PDF, a document) as a Telegram document; bots may send up to 50 MB. */
  sendDocument(t: TgTarget, bytes: Uint8Array<ArrayBuffer>, filename: string, caption = ""): Promise<number> {
    const type = filename.toLowerCase().endsWith(".pdf") ? "application/pdf" : "application/octet-stream";
    return this.upload("sendDocument", "document", new Blob([bytes], { type }), filename, t, caption);
  }

  private async upload(
    method: string,
    field: string,
    blob: Blob,
    filename: string,
    t: TgTarget,
    caption: string,
    extra: Record<string, string> = {},
  ): Promise<number> {
    const form = new FormData();
    for (const [k, v] of Object.entries({ ...this.where(t), ...extra })) form.append(k, String(v));
    if (caption) form.append("caption", guardText(caption).slice(0, 1024));
    form.append(field, blob, filename);
    const res = await withBackoff(
      this.http,
      this.clock,
      { method: "POST", url: `${this.base}/bot${this.botToken}/${method}`, body: form },
      undefined,
      retryAfter,
    );
    const body = JSON.parse(res.body || "{}") as {
      ok?: boolean;
      result?: { message_id: number };
      description?: string;
    };
    if (!body.ok || !body.result)
      throw new MessengerError(`telegram ${method}: ${body.description ?? res.status}`, res.status);
    return body.result.message_id;
  }

  async typing(t: TgTarget): Promise<void> {
    await this.call("sendChatAction", { ...this.where(t), action: "typing" });
  }

  async draft(t: TgTarget, draftId: number, text: string): Promise<void> {
    await this.call("sendMessageDraft", { ...this.where(t), draft_id: draftId, text: guardText(text) });
  }

  async createTopic(chatId: number | string, name: string): Promise<number> {
    const r = await this.call<{ message_thread_id: number }>("createForumTopic", {
      chat_id: chatId,
      name: guardText(name).slice(0, 128),
    });
    return r.message_thread_id;
  }

  async renameTopic(chatId: number | string, threadId: number, name: string): Promise<void> {
    await this.call("editForumTopic", {
      chat_id: chatId,
      message_thread_id: threadId,
      name: guardText(name).slice(0, 128),
    });
  }

  async closeTopic(chatId: number | string, threadId: number): Promise<void> {
    await this.call("closeForumTopic", { chat_id: chatId, message_thread_id: threadId });
  }

  async reopenTopic(chatId: number | string, threadId: number): Promise<void> {
    await this.call("reopenForumTopic", { chat_id: chatId, message_thread_id: threadId });
  }
}

export const THINKING = "Thinking…";

export type DraftStream = { push(text: string): Promise<void>; finish(text: string, rich?: boolean): Promise<number> };

export const streamDraft = (tg: Telegram, clock: Clock, t: TgTarget, minIntervalMs = 800): DraftStream => {
  const draftId = Math.max(1, clock.now() % 2_000_000_000);
  let lastAt = Number.NEGATIVE_INFINITY;
  let pending = "";
  let shown = "";
  const flush = async () => {
    if (pending === shown) return;
    await tg.draft(t, draftId, pending);
    shown = pending;
    lastAt = clock.now();
  };
  return {
    async push(text) {
      pending = text || THINKING;
      if (clock.now() - lastAt >= minIntervalMs) await flush();
    },
    async finish(text, rich = false) {
      return tg.send(t, text, rich);
    },
  };
};

export const startThinking = async (tg: Telegram, clock: Clock, t: TgTarget): Promise<DraftStream> => {
  const s = streamDraft(tg, clock, t);
  await s.push(THINKING);
  return s;
};

export const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const htmlTable = (head: readonly string[], rows: readonly (readonly string[])[]): string => {
  const cells = [head, ...rows];
  const widths = head.map((_, i) => Math.max(...cells.map((r) => (r[i] ?? "").length)));
  const line = (r: readonly string[]) => r.map((c, i) => escapeHtml(c.padEnd(widths[i] ?? 0))).join("  ");
  return `<pre>${[line(head), widths.map((w) => "-".repeat(w)).join("  "), ...rows.map(line)].join("\n")}</pre>`;
};
