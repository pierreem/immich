import { Injectable } from '@nestjs/common';
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

export type TelegramUser = {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  can_read_all_group_messages?: boolean;
};

export type TelegramChat = {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
  first_name?: string;
  last_name?: string;
};

export type TelegramPhotoSize = {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  file_size?: number;
};

export type TelegramFileReference = {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
};

export type TelegramMessageEntity = {
  type: string;
  offset: number;
  length: number;
};

export type TelegramMessage = {
  message_id: number;
  date: number;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
  caption?: string;
  entities?: TelegramMessageEntity[];
  media_group_id?: string;
  photo?: TelegramPhotoSize[];
  video?: TelegramFileReference;
  document?: TelegramFileReference;
  new_chat_members?: TelegramUser[];
  left_chat_member?: TelegramUser;
  group_chat_created?: boolean;
  supergroup_chat_created?: boolean;
  new_chat_title?: string;
  reply_to_message?: TelegramMessage;
};

export type TelegramCallbackQuery = {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
};

export type TelegramUpdate = {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
};

export type TelegramButton = { text: string; callback_data?: string; url?: string };

export type TelegramChatMember = {
  status: 'creator' | 'administrator' | 'member' | 'restricted' | 'left' | 'kicked';
  user: TelegramUser;
  is_member?: boolean;
};

export type TelegramFile = {
  file_id: string;
  file_size?: number;
  file_path?: string;
};

type TelegramResponse<T> = { ok: true; result: T } | { ok: false; error_code: number; description: string };

export class TelegramApiError extends Error {
  constructor(
    public readonly code: number,
    description: string,
  ) {
    super(`Telegram API error ${code}: ${description}`);
  }
}

export type TelegramBotConfig = {
  botToken: string;
  apiUrl: string;
};

const OFFICIAL_API_URL = 'https://api.telegram.org';

@Injectable()
export class TelegramRepository {
  constructor(private logger: LoggingRepository) {
    this.logger.setContext(TelegramRepository.name);
  }

  getMe(bot: TelegramBotConfig) {
    return this.call<TelegramUser>(bot, 'getMe', {});
  }

  getUpdates(bot: TelegramBotConfig, offset: number | undefined, timeoutSeconds: number, signal: AbortSignal) {
    return this.call<TelegramUpdate[]>(
      bot,
      'getUpdates',
      { offset, timeout: timeoutSeconds, allowed_updates: ['message', 'callback_query'] },
      signal,
    );
  }

  async setMyCommands(
    bot: TelegramBotConfig,
    commands: Array<{ command: string; description: string }>,
    scope: { type: string },
  ) {
    await this.call(bot, 'setMyCommands', { commands, scope });
  }

  getChatMember(bot: TelegramBotConfig, chatId: number | string, userId: number) {
    return this.call<TelegramChatMember>(bot, 'getChatMember', { chat_id: chatId, user_id: userId });
  }

  async logOut(bot: TelegramBotConfig) {
    await this.call(bot, 'logOut', {});
  }

  getFile(bot: TelegramBotConfig, fileId: string) {
    return this.call<TelegramFile>(bot, 'getFile', { file_id: fileId });
  }

  async sendMessage(
    bot: TelegramBotConfig,
    chatId: number,
    text: string,
    replyToMessageId?: number,
    buttons?: TelegramButton[][],
  ) {
    await this.call(bot, 'sendMessage', {
      chat_id: chatId,
      text,
      reply_parameters: replyToMessageId
        ? { message_id: replyToMessageId, allow_sending_without_reply: true }
        : undefined,
      reply_markup: buttons ? { inline_keyboard: buttons } : undefined,
    });
  }

  async editMessageText(
    bot: TelegramBotConfig,
    chatId: number,
    messageId: number,
    text: string,
    buttons?: TelegramButton[][],
  ) {
    await this.call(bot, 'editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      reply_markup: buttons ? { inline_keyboard: buttons } : undefined,
    });
  }

  async answerCallbackQuery(bot: TelegramBotConfig, callbackQueryId: string, text?: string) {
    await this.call(bot, 'answerCallbackQuery', { callback_query_id: callbackQueryId, text });
  }

  async setMessageReaction(bot: TelegramBotConfig, chatId: number, messageId: number, emoji: string) {
    await this.call(bot, 'setMessageReaction', {
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: 'emoji', emoji }],
    });
  }

  async downloadFile(bot: TelegramBotConfig, filePath: string, destination: string) {
    const response = await fetch(`${this.getBaseUrl(bot)}/file/bot${bot.botToken}/${filePath}`);
    if (!response.ok || !response.body) {
      throw new Error(`Failed to download Telegram file: ${response.status} ${response.statusText}`);
    }

    await pipeline(Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>), createWriteStream(destination));
  }

  private getBaseUrl({ apiUrl }: TelegramBotConfig) {
    return (apiUrl || OFFICIAL_API_URL).replace(/\/+$/, '');
  }

  private async call<T>(
    bot: TelegramBotConfig,
    method: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await fetch(`${this.getBaseUrl(bot)}/bot${bot.botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });

    const result = (await response.json()) as TelegramResponse<T>;
    if (!result.ok) {
      throw new TelegramApiError(result.error_code, result.description);
    }

    return result.result;
  }
}
