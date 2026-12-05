import { Composer } from "grammy";
import type { InputRichBlock, InputRichMessage } from "grammy/types";
import { SessionStep } from "@/db/types";
import { getOrCreateUser, getSession, setSessionStep, clearSession } from "@/bot/session";
import { createNote, createVoiceNote, deleteNote, getOwnedNote, listNotes, replaceVoiceNote, updateNote, ValidationError } from "@/services/notesService";
import { trackPendingInputMessage, deletePendingInputMessages } from "@/bot/inputMessages";

export const notesRichComposer = new Composer();

function richAvailable(ctx: any): boolean {
  return (ctx.chat?.type ?? ctx.callbackQuery?.message?.chat?.type) === "private";
}

type RichNoteDraft = {
  noteId?: number;
  richChatId?: number;
  richMessageId?: number;
  ids?: number[];
};

const PAGE_SIZE = 8;

function buttons(items: Array<{ text: string; data: string; style?: "success" | "danger" }>): InputRichBlock {
  return {
    type: "buttons",
    buttons: items.map((item) => ({
      text: item.text,
      callback_data: item.data,
      ...(item.style ? { style: item.style } : {}),
    })),
    align: "center",
  };
}

function listCard(notes: Awaited<ReturnType<typeof listNotes>>, page: number): InputRichMessage {
  const totalPages = Math.max(1, Math.ceil(notes.length / PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const visible = notes.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const blocks: InputRichBlock[] = [
    { type: "heading", size: 2, text: "📝 Ваши заметки" },
    { type: "paragraph", text: notes.length ? `Всего заметок: ${notes.length}. Нажмите на запись, чтобы раскрыть её содержимое.` : "Заметок пока нет. Создайте первую!" },
  ];

  for (let i = 0; i < visible.length; i++) {
    const note = visible[i]!;
    const number = safePage * PAGE_SIZE + i + 1;
    const urls = note.text.match(/https?:\/\/[^\s<>()]+/gi) ?? [];
    const isLink = !note.voiceFileId && urls.length > 0;
    const preview = note.text.replace(/\s+/g, " ").trim();
    const summaryText = note.voiceFileId
      ? `🎙️ #${number} — Голосовая заметка`
      : isLink
        ? `🔗 #${number} — Ссылка`
        : `📝 #${number} — ${preview.slice(0, 64)}${preview.length > 64 ? "…" : ""}`;

    const detailBlocks: InputRichBlock[] = note.voiceFileId
      ? [
          { type: "paragraph", text: "Голосовая заметка" },
          buttons([
            { text: "▶️ Прослушать", data: `notes:rich:voice:${note.id}` },
            { text: "🎙️ Перезаписать", data: `notes:rich:replace:${note.id}` },
          ]),
        ]
      : isLink
        ? [
            { type: "paragraph", text: urls.join("\n") },
            ...(preview !== urls.join(" ") ? [{ type: "paragraph" as const, text: preview }] : []),
          ]
        : [{ type: "paragraph", text: note.text }];

    detailBlocks.push(buttons([
      { text: "✏️ Изменить", data: `notes:rich:edit:${note.id}` },
      { text: "🗑 Удалить", data: `notes:rich:delete:${note.id}`, style: "danger" },
    ]));

    blocks.push({ type: "details", summary: summaryText, blocks: detailBlocks });
  }

  if (totalPages > 1) {
    const nav: Array<{ text: string; data: string }> = [];
    if (safePage > 0) nav.push({ text: "‹", data: `notes:rich:list:${safePage - 1}` });
    nav.push({ text: `${safePage + 1}/${totalPages}`, data: "notes:rich:noop" });
    if (safePage < totalPages - 1) nav.push({ text: "›", data: `notes:rich:list:${safePage + 1}` });
    blocks.push(buttons(nav));
  }
  blocks.push(buttons([{ text: "➕ Новая заметка", data: "notes:rich:new", style: "success" }]));
  if (notes.length) blocks.push(buttons([{ text: "🗑 Удалить несколько", data: "notes:rich:bulk" }]));
  blocks.push(buttons([{ text: "🏠 Главное меню", data: "menu:main" }]));
  return { blocks };
}
function detailCard(
  noteId: number,
  number: number,
  text: string,
  isVoice: boolean,
): InputRichMessage {
  const blocks: InputRichBlock[] = [
    { type: "heading", size: 2, text: `📝 Заметка #${number}` },
  ];
  if (isVoice) {
    blocks.push({ type: "paragraph", text: "🎙️ Голосовое сообщение" });
    blocks.push(buttons([
      { text: "▶️ Прослушать", data: `notes:rich:voice:${noteId}` },
      { text: "🎙️ Перезаписать", data: `notes:rich:replace:${noteId}` },
    ]));
  } else {
    const normalized = text.replace(/\s+/g, " ").trim();
    const previewLength = 180;
    if (text.length > previewLength) {
    const preview = normalized;
      blocks.push({
        type: "details",
        summary: preview + "  Читать полностью",
        blocks: [{ type: "paragraph", text }],
      });
    } else {
      blocks.push({ type: "paragraph", text });
    }
    blocks.push(buttons([{ text: "✏️ Изменить", data: `notes:rich:edit:${noteId}` }]));
  }
  blocks.push(buttons([
    { text: "🗑 Удалить", data: `notes:rich:delete:${noteId}`, style: "danger" },
    { text: "⬅️ К списку", data: "notes:rich:list:0" },
  ]));
  return { blocks };
}

function promptCard(title: string, prompt: string): InputRichMessage {
  return {
    blocks: [
      { type: "heading", size: 2, text: title },
      { type: "paragraph", text: prompt },
      buttons([{ text: "❌ Отмена", data: "notes:rich:cancel", style: "danger" }]),
    ],
  };
}

async function sendList(ctx: any, userId: number, page = 0, edit?: boolean): Promise<void> {
  const notes = await listNotes(userId);
  const message = ctx.callbackQuery?.message;
  if (edit && message) {
    await ctx.api.editMessageText(message.chat.id, message.message_id, listCard(notes, page));
    return;
  }
  const chatId = ctx.chat?.id ?? message?.chat.id;
  if (!chatId) throw new Error("Missing chat for Rich notes list");
  await ctx.api.sendRichMessage(chatId, listCard(notes, page));
}

async function setPromptSession(ctx: any, userId: number, step: typeof SessionStep.NOTE_AWAITING_TEXT | typeof SessionStep.NOTE_EDIT_AWAITING_TEXT | typeof SessionStep.NOTE_VOICE_REPLACE_AWAITING, draft: RichNoteDraft): Promise<void> {
  const message = ctx.callbackQuery?.message;
  if (!message) throw new Error("Missing callback message");
  const current = await getSession(userId);
  if (current && current.step !== SessionStep.IDLE) {
    await ctx.reply("Сначала завершите или отмените текущий сценарий, затем вернитесь к заметкам.");
    return;
  }
  await setSessionStep(userId, step, { ...draft, richChatId: message.chat.id, richMessageId: message.message_id });
  const title = step === SessionStep.NOTE_AWAITING_TEXT ? "➕ Новая заметка" : step === SessionStep.NOTE_EDIT_AWAITING_TEXT ? "✏️ Изменение заметки" : "🎙️ Замена голосовой заметки";
  const prompt = step === SessionStep.NOTE_AWAITING_TEXT
    ? "Отправьте текст заметки или голосовое сообщение."
    : step === SessionStep.NOTE_EDIT_AWAITING_TEXT
      ? "Введите новый текст заметки отдельным сообщением."
      : "Отправьте новое голосовое сообщение. Оно заменит запись в заметке.";
  await ctx.api.editMessageText(message.chat.id, message.message_id, promptCard(title, prompt));
}

async function activeRichDraft(ctx: any, userId: number): Promise<{ session: NonNullable<Awaited<ReturnType<typeof getSession>>>; draft: RichNoteDraft } | null> {
  const session = await getSession(userId);
  const draft = (session?.draft as RichNoteDraft | null) ?? {};
  const message = ctx.callbackQuery?.message;
  if (!session || !message || draft.richChatId !== message.chat.id || draft.richMessageId !== message.message_id) return null;
  return { session, draft };
}

async function showNote(ctx: any, userId: number, noteId: number, _page: number): Promise<void> {
  const note = await getOwnedNote(userId, noteId);
  if (!note) {
    await ctx.reply("Заметка не найдена или уже удалена.");
    return;
  }
  const notes = await listNotes(userId);
  const number = notes.findIndex((item) => item.id === noteId) + 1;
  await ctx.api.editMessageText(
    ctx.callbackQuery.message.chat.id,
    ctx.callbackQuery.message.message_id,
    detailCard(noteId, number, note.text, Boolean(note.voiceFileId)),
  );
}

notesRichComposer.command("notes", async (ctx, next) => {
  if (!richAvailable(ctx)) return next();
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  await ctx.api.sendRichMessage(ctx.chat.id, listCard(await listNotes(user.id), 0));
});
notesRichComposer.hears("📝 Заметки", async (ctx, next) => {
  if (!richAvailable(ctx)) return next();
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  await ctx.api.sendRichMessage(ctx.chat.id, listCard(await listNotes(user.id), 0));
});
notesRichComposer.callbackQuery("menu:notes", async (ctx, next) => {
  if (!richAvailable(ctx)) return next();
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  await ctx.api.editMessageText(ctx.callbackQuery.message!.chat.id, ctx.callbackQuery.message!.message_id, listCard(await listNotes(user.id), 0));
});

notesRichComposer.callbackQuery("notes:rich:noop", async (ctx) => { await ctx.answerCallbackQuery(); });
notesRichComposer.callbackQuery(/^notes:rich:list:(\d+)$/, async (ctx) => {
  if (!richAvailable(ctx)) { await ctx.answerCallbackQuery({ text: "Rich-заметки доступны в личном чате." }); return; }
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  await sendList(ctx, user.id, Number(ctx.match[1]), true);
});
notesRichComposer.callbackQuery(/^notes:rich:view:(\d+):(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  await showNote(ctx, user.id, Number(ctx.match[1]), Number(ctx.match[2]));
});
notesRichComposer.callbackQuery("notes:rich:new", async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  await setPromptSession(ctx, user.id, SessionStep.NOTE_AWAITING_TEXT, {});
});
notesRichComposer.callbackQuery(/^notes:rich:edit:(\d+)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const noteId = Number(ctx.match[1]);
  if (!await getOwnedNote(user.id, noteId)) { await ctx.answerCallbackQuery({ text: "Заметка не найдена.", show_alert: true }); return; }
  await ctx.answerCallbackQuery();
  await setPromptSession(ctx, user.id, SessionStep.NOTE_EDIT_AWAITING_TEXT, { noteId });
});
notesRichComposer.callbackQuery(/^notes:rich:replace:(\d+)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const noteId = Number(ctx.match[1]);
  const note = await getOwnedNote(user.id, noteId);
  if (!note?.voiceFileId) { await ctx.answerCallbackQuery({ text: "Голосовая заметка не найдена.", show_alert: true }); return; }
  await ctx.answerCallbackQuery();
  await setPromptSession(ctx, user.id, SessionStep.NOTE_VOICE_REPLACE_AWAITING, { noteId });
});
notesRichComposer.callbackQuery(/^notes:rich:voice:(\d+)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const note = await getOwnedNote(user.id, Number(ctx.match[1]));
  await ctx.answerCallbackQuery();
  if (!note?.voiceFileId) { await ctx.reply("Голосовая заметка не найдена."); return; }
  await ctx.api.sendVoice(ctx.callbackQuery.message!.chat.id, note.voiceFileId);
});
notesRichComposer.callbackQuery(/^notes:rich:delete:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const noteId = Number(ctx.match[1]);
  const note = await getOwnedNote(user.id, noteId);
  if (!note) { await ctx.reply("Заметка не найдена или уже удалена."); return; }
  const notes = await listNotes(user.id);
  const number = notes.findIndex((item) => item.id === noteId) + 1;
  await ctx.api.editMessageText(ctx.callbackQuery.message!.chat.id, ctx.callbackQuery.message!.message_id, {
    blocks: [
      { type: "heading", size: 2, text: "🗑 Удаление заметки" },
      { type: "paragraph", text: `Удалить заметку #${number}? Это действие необратимо.` },
      buttons([{ text: "✅ Да, удалить", data: `notes:rich:delete_confirm:${noteId}`, style: "danger" }, { text: "❌ Отмена", data: `notes:rich:view:${noteId}:0` }]),
    ],
  });
});
notesRichComposer.callbackQuery(/^notes:rich:delete_confirm:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  await deleteNote(user.id, Number(ctx.match[1]));
  await sendList(ctx, user.id, 0, true);
});

notesRichComposer.callbackQuery("notes:rich:bulk", async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const current = await getSession(user.id);
  if (current && current.step !== SessionStep.IDLE) { await ctx.reply("Сначала завершите или отмените текущий сценарий."); return; }
  const notes = await listNotes(user.id);
  if (!notes.length) { await sendList(ctx, user.id, 0, true); return; }
  const draft: RichNoteDraft = { ids: [], richChatId: ctx.callbackQuery.message!.chat.id, richMessageId: ctx.callbackQuery.message!.message_id };
  await setSessionStep(user.id, SessionStep.IDLE, draft);
  const blocks: InputRichBlock[] = [{ type: "heading", size: 2, text: "🗑 Удаление нескольких заметок" }, { type: "paragraph", text: "Отметьте заметки, которые нужно удалить." }];
  for (let i = 0; i < notes.length; i += 2) {
    blocks.push(buttons(notes.slice(i, i + 2).map((note, offset) => ({ text: `☐ #${i + offset + 1}`, data: `notes:rich:bulk_toggle:${note.id}` }))));
  }
  blocks.push(buttons([{ text: "🗑 Удалить выбранные (0)", data: "notes:rich:bulk_confirm", style: "danger" }]));
  blocks.push(buttons([{ text: "❌ Отмена", data: "notes:rich:cancel" }]));
  await ctx.api.editMessageText(ctx.callbackQuery.message!.chat.id, ctx.callbackQuery.message!.message_id, { blocks });
});
notesRichComposer.callbackQuery(/^notes:rich:bulk_toggle:(\d+)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const active = await activeRichDraft(ctx, user.id);
  if (!active || active.session.step !== SessionStep.IDLE) { await ctx.answerCallbackQuery({ text: "Этот список уже неактуален.", show_alert: true }); return; }
  const id = Number(ctx.match[1]);
  const notes = await listNotes(user.id);
  if (!notes.some((note) => note.id === id)) { await ctx.answerCallbackQuery({ text: "Заметка больше не существует.", show_alert: true }); return; }
  await ctx.answerCallbackQuery();
  const ids = new Set(active.draft.ids ?? []);
  ids.has(id) ? ids.delete(id) : ids.add(id);
  const nextDraft = { ...active.draft, ids: [...ids] };
  await setSessionStep(user.id, SessionStep.IDLE, nextDraft);
  const blocks: InputRichBlock[] = [{ type: "heading", size: 2, text: "🗑 Удаление нескольких заметок" }, { type: "paragraph", text: "Отметьте заметки, которые нужно удалить." }];
  for (let i = 0; i < notes.length; i += 2) {
    blocks.push(buttons(notes.slice(i, i + 2).map((note, offset) => ({ text: `${ids.has(note.id) ? "☑" : "☐"} #${i + offset + 1}`, data: `notes:rich:bulk_toggle:${note.id}` }))));
  }
  blocks.push(buttons([{ text: `🗑 Удалить выбранные (${ids.size})`, data: "notes:rich:bulk_confirm", style: "danger" }]));
  blocks.push(buttons([{ text: "❌ Отмена", data: "notes:rich:cancel" }]));
  await ctx.api.editMessageText(active.draft.richChatId!, active.draft.richMessageId!, { blocks });
});
notesRichComposer.callbackQuery("notes:rich:bulk_confirm", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const active = await activeRichDraft(ctx, user.id);
  const ids = active?.draft.ids ?? [];
  if (!active || active.session.step !== SessionStep.IDLE || !ids.length) { await ctx.answerCallbackQuery({ text: "Ничего не выбрано.", show_alert: true }); return; }
  await ctx.answerCallbackQuery();
  let deleted = 0;
  for (const id of ids) if (await deleteNote(user.id, id)) deleted++;
  await clearSession(user.id);
  await ctx.api.editMessageText(active.draft.richChatId!, active.draft.richMessageId!, {
    blocks: [
      { type: "heading", size: 2, text: "🗑 Готово" },
      { type: "paragraph", text: `Удалено заметок: ${deleted}.` },
      buttons([{ text: "📝 К заметкам", data: "notes:rich:list:0" }, { text: "🏠 Главное меню", data: "menu:main" }]),
    ],
  });
});
notesRichComposer.callbackQuery("notes:rich:cancel", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const active = await activeRichDraft(ctx, user.id);
  await ctx.answerCallbackQuery();
  if (active) {
    await deletePendingInputMessages(ctx.api, user.id, active.draft.richChatId!, undefined);
    await clearSession(user.id);
  }
  await sendList(ctx, user.id, 0, true);
});

async function finishInput(ctx: any, userId: number, message: string): Promise<void> {
  const session = await getSession(userId);
  const draft = (session?.draft as RichNoteDraft | null) ?? {};
  if (ctx.message?.message_id && ctx.chat?.id) {
    await deletePendingInputMessages(ctx.api, userId, ctx.chat.id, ctx.message.message_id);
  }
  await clearSession(userId);
  if (draft.richChatId && draft.richMessageId) {
    await ctx.api.editMessageText(draft.richChatId, draft.richMessageId, {
      blocks: [
        { type: "heading", size: 2, text: "📝 Заметки" },
        { type: "paragraph", text: message },
        buttons([{ text: "📋 К списку", data: "notes:rich:list:0" }, { text: "🏠 Главное меню", data: "menu:main" }]),
      ],
    });
  } else {
    await ctx.reply(message);
  }
}

notesRichComposer.on("message:text", async (ctx, next) => {
  if (!richAvailable(ctx) || ctx.message.text.startsWith("/")) return next();
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  const session = await getSession(user.id);
  if (!session || (session.step !== SessionStep.NOTE_AWAITING_TEXT && session.step !== SessionStep.NOTE_EDIT_AWAITING_TEXT)) return next();
  const draft = (session.draft as RichNoteDraft | null) ?? {};
  if (draft.richChatId !== ctx.chat.id) return next();
  try {
    let message = "";
    if (session.step === SessionStep.NOTE_AWAITING_TEXT) {
      await createNote(user.id, ctx.message.text);
      message = "Заметка сохранена.";
    } else {
      if (!draft.noteId || !await getOwnedNote(user.id, draft.noteId)) throw new ValidationError("Заметка не найдена.");
      const updated = await updateNote(user.id, draft.noteId, ctx.message.text);
      if (!updated) throw new ValidationError("Заметка не найдена.");
      message = "Заметка обновлена.";
    }
    await finishInput(ctx, user.id, message);
  } catch (error) {
    if (error instanceof ValidationError) {
      await trackPendingInputMessage(user.id, ctx.chat.id, ctx.message.message_id);
      await ctx.api.editMessageText(draft.richChatId!, draft.richMessageId!, promptCard("⚠️ Ошибка ввода", `${error.message}\nОтправьте исправленный текст или отмените действие кнопкой.`));
    }
    else throw error;
  }
});
notesRichComposer.on("message:voice", async (ctx, next) => {
  if (!richAvailable(ctx)) return next();
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  const session = await getSession(user.id);
  if (!session) return next();
  const draft = (session.draft as RichNoteDraft | null) ?? {};
  if (draft.richChatId !== ctx.chat.id) return next();
  try {
    if (session.step === SessionStep.NOTE_AWAITING_TEXT) {
      await createVoiceNote(user.id, ctx.message.voice.file_id);
      await finishInput(ctx, user.id, "Голосовая заметка сохранена.");
      return;
    }
    if (session.step === SessionStep.NOTE_VOICE_REPLACE_AWAITING) {
      if (!draft.noteId || !await getOwnedNote(user.id, draft.noteId)) throw new ValidationError("Голосовая заметка не найдена.");
      const updated = await replaceVoiceNote(user.id, draft.noteId, ctx.message.voice.file_id);
      if (!updated) throw new ValidationError("Голосовая заметка не найдена.");
      await finishInput(ctx, user.id, "Голосовая заметка заменена.");
      return;
    }
    if (session.step === SessionStep.NOTE_EDIT_AWAITING_TEXT) {
      await trackPendingInputMessage(user.id, ctx.chat.id, ctx.message.message_id);
      await ctx.api.editMessageText(draft.richChatId!, draft.richMessageId!, promptCard("⚠️ Нужен текст", "Для изменения заметки отправьте текстовое сообщение. Голосовое сообщение не подходит."));
      return;
    }
    return next();
  } catch (error) {
    if (error instanceof ValidationError) {
      await trackPendingInputMessage(user.id, ctx.chat.id, ctx.message.message_id);
      await ctx.reply(`⚠️ ${error.message}\nПопробуйте ещё раз или отмените действие кнопкой.`);
    }
    else throw error;
  }
});
