import { Injectable } from '@nestjs/common';
import { setTimeout } from 'node:timers/promises';
import { StorageCore } from 'src/cores/storage.core.js';
import { UserAdmin } from 'src/database.js';
import { OnEvent } from 'src/decorators.js';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { SystemConfig } from 'src/dtos/config.dto.js';
import {
  AlbumUserRole,
  AssetMetadataKey,
  ImmichWorker,
  JobName,
  NotificationType,
  StorageFolder,
  SystemMetadataKey,
} from 'src/enum.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import {
  TelegramApiError,
  TelegramBotConfig,
  TelegramButton,
  TelegramCallbackQuery,
  TelegramChat,
  TelegramMessage,
  TelegramUser,
} from 'src/repositories/telegram.repository.js';
import { AlbumService } from 'src/services/album.service.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import { BaseService } from 'src/services/base.service.js';
import { TelegramChatState, TelegramInvitedChat, TelegramNotificationSettings } from 'src/types.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { isEqualObject } from 'src/utils/object.js';

const POLL_TIMEOUT_SECONDS = 50;
const RETRY_DELAY_MS = 5000;
const TARGET_TTL_MS = 10 * 60 * 1000;
const PENDING_CHOICE_TTL_MS = 60 * 60 * 1000;
const MAX_ALBUM_SUGGESTIONS = 5;
const MIN_ALBUM_SIMILARITY = 0.4;
const SUCCESS_REACTION = '👍';
const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MEMBER_STATUSES = new Set(['creator', 'administrator', 'member']);
export const LOCAL_BOT_API_FILES_ROOT = '/var/lib/telegram-bot-api/';
const MOBILE_APP_LINK_BASE = 'https://my.immich.app';

export enum TelegramNotificationChannel {
  AlbumInvite = 'album-invite',
  AlbumUpdate = 'album-update',
  Messages = 'messages',
  Jobs = 'jobs',
}

const NotificationChannelByType: Record<NotificationType, TelegramNotificationChannel> = {
  [NotificationType.AlbumInvite]: TelegramNotificationChannel.AlbumInvite,
  [NotificationType.AlbumUpdate]: TelegramNotificationChannel.AlbumUpdate,
  [NotificationType.SystemMessage]: TelegramNotificationChannel.Messages,
  [NotificationType.Custom]: TelegramNotificationChannel.Messages,
  [NotificationType.ClusterGroupRequest]: TelegramNotificationChannel.Messages,
  [NotificationType.JobFailed]: TelegramNotificationChannel.Jobs,
  [NotificationType.BackupFailed]: TelegramNotificationChannel.Jobs,
};

const AdminOnlyChannels = new Set([TelegramNotificationChannel.Jobs]);

const DEFAULT_NOTIFICATION_SETTINGS: TelegramNotificationSettings = { enabled: true, disabledChannels: [] };

type TelegramMedia = { fileId: string; filename: string };

type ChatContext = {
  key: string;
  state?: TelegramChatState;
};

type AlbumTarget = { albumId: string; albumName: string };

type PendingAlbumChoice = {
  id: string;
  userId: string;
  name: string;
  candidates: AlbumTarget[];
  assetIds: string[];
  resolved?: AlbumTarget | null;
  expiresAt: number;
};

type ImportTarget =
  { kind: 'library' } | { kind: 'album'; album: AlbumTarget } | { kind: 'pending'; pending: PendingAlbumChoice };

type RememberedTarget = { target: ImportTarget; expiresAt: number };

const normalizeAlbumName = (name: string) =>
  name
    .normalize('NFD')
    .replaceAll(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replaceAll(/\s+/g, ' ')
    .trim();

const levenshtein = (a: string, b: string) => {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length];
};

export const albumNameSimilarity = (query: string, albumName: string) => {
  const a = normalizeAlbumName(query);
  const b = normalizeAlbumName(albumName);
  if (!a || !b) {
    return 0;
  }

  if (a.includes(b) || b.includes(a)) {
    return 0.9;
  }

  const queryWords = a.split(' ');
  const albumWords = new Set(b.split(' '));
  const sharedWords = queryWords.filter((word) => albumWords.has(word)).length;
  const wordScore = (sharedWords / queryWords.length) * 0.8;
  const editScore = 1 - levenshtein(a, b) / Math.max(a.length, b.length);
  return Math.max(wordScore, editScore);
};

export const TelegramCommands = {
  private: [
    { command: 'in', description: 'Ajouter les médias à un album : /in Nom de l’album' },
    { command: 'notif', description: 'Choisir les notifications Immich reçues ici (on/off)' },
    { command: 'help', description: 'Afficher l’aide' },
  ],
  group: [
    { command: 'invite', description: 'Admin Immich : inviter les membres du groupe (off pour arrêter)' },
    { command: 'autosave', description: 'Sauvegarder toutes les photos de la conversation (off pour arrêter)' },
    { command: 'save', description: 'En réponse à un média : le sauvegarder' },
    { command: 'help', description: 'Afficher l’aide' },
  ],
};

export const TelegramMessages = {
  accountNotLinked:
    "Ton compte Telegram n'est pas lié à Immich. Connecte-toi à Immich, puis Paramètres du compte → OAuth → Lien au service OAuth.",
  autosaveEnabled: (albumName: string) =>
    `✅ Sauvegarde automatique activée : les photos et vidéos envoyées ici seront ajoutées à l'album « ${albumName} ».`,
  autosaveDisabled: '⏸️ Sauvegarde automatique désactivée.',
  privacyModeWarning:
    '⚠️ Le mode confidentialité du bot est activé, il ne voit pas les photos du groupe. Désactive-le dans @BotFather (Bot Settings → Group Privacy → Turn off), puis retire et rajoute le bot à la conversation.',
  saveUsage: 'Réponds à une photo ou une vidéo avec /save pour la sauvegarder.',
  saved: (albumName: string) => `✅ Ajouté à l'album « ${albumName} ».`,
  alreadySaved: (albumName: string) => `Déjà dans l'album « ${albumName} ».`,
  saveFailed: (reason: string) => `❌ Impossible de sauvegarder ce média : ${reason}`,
  help: [
    '🤖 Je sauvegarde des photos et vidéos Telegram dans Immich.',
    '',
    '💬 En conversation privée avec moi :',
    '• Envoie-moi ou transfère-moi des photos et vidéos : je les ajoute à tes photos Immich (réaction 👍).',
    "• /in Nom de l'album : en légende d'une photo, en réponse à un média, ou juste avant de transférer des médias (valable 10 minutes), pour les ajouter aussi à cet album. S'il n'existe pas, je te propose des albums ressemblants ou de le créer.",
    '• /in tout seul : revenir à tes photos uniquement.',
    '• /notif : choisir les notifications Immich que je t’envoie (invitations, nouveaux médias dans les albums partagés…). /notif on ou /notif off pour tout activer ou couper.',
    '',
    '👥 Dans un groupe :',
    "• /autosave : crée un album au nom de la conversation et y sauvegarde toutes les photos et vidéos envoyées. L'album appartient à celui qui tape la commande et est partagé avec les membres dont le compte Telegram est lié.",
    '• /autosave off : met la sauvegarde automatique en pause.',
    '• /save en réponse à une photo ou une vidéo : la sauvegarde dans l’album de la conversation.',
    '',
    "• /invite (admin Immich) : permet aux membres du groupe d'obtenir un compte Immich en m'écrivant en privé. /invite off pour arrêter.",
    '',
    '• /help : affiche cette aide.',
    '',
    '🔗 Pour utiliser le bot, ton compte Telegram doit être lié à Immich : Paramètres du compte → OAuth → Lien au service OAuth.',
  ].join('\n'),
  targetLibrary: '📷 Les prochains médias iront seulement dans tes photos.',
  targetAlbum: (albumName: string) => `📁 Les prochains médias iront dans l'album « ${albumName} ».`,
  albumNotFound: (name: string) => `Je ne trouve pas d'album « ${name} ». Choisis un album ou crée-le :`,
  createAlbumButton: (name: string) => `➕ Créer « ${name} »`,
  libraryOnlyButton: '📷 Seulement dans mes photos',
  addedToAlbum: (albumName: string, count: number) =>
    count === 0
      ? `📁 Les prochains médias iront dans l'album « ${albumName} ».`
      : `✅ ${count} média${count > 1 ? 's' : ''} ajouté${count > 1 ? 's' : ''} à l'album « ${albumName} ».`,
  albumCreated: (albumName: string, count: number) =>
    count === 0
      ? `✅ Album « ${albumName} » créé : les prochains médias iront dedans.`
      : `✅ Album « ${albumName} » créé avec ${count} média${count > 1 ? 's' : ''}.`,
  keptInLibrary: '📷 Médias gardés seulement dans tes photos.',
  botAdded: 'Bonjour ! Tapez /help pour voir ce que je sais faire.',
  invitationsEnabled: (botUsername: string) =>
    `🎟️ Les membres de ce groupe peuvent obtenir un compte Immich : écrivez-moi en privé (@${botUsername}) et envoyez /start.`,
  invitationsDisabled: '🎟️ Les invitations Immich de ce groupe sont désactivées.',
  inviteAdminOnly: 'Seul un administrateur Immich peut gérer les invitations.',
  invitationReady: (link?: string) =>
    link
      ? `🎟️ Ton invitation est prête : ouvre ce lien et choisis « Se connecter avec Telegram » pour créer ton compte Immich (valable 7 jours).\n${link}`
      : '🎟️ Ton invitation est prête : ouvre Immich et choisis « Se connecter avec Telegram » pour créer ton compte (valable 7 jours).',
  openImmichButton: '📷 Ouvrir Immich',
  choiceExpired: 'Ce choix a expiré, renvoie /in avec le nom de l’album.',
  notificationSettings: (enabled: boolean) =>
    enabled
      ? '🔔 Je t’envoie tes notifications Immich. Touche une catégorie pour l’activer ou la couper :'
      : '🔕 Je ne t’envoie plus de notifications Immich. /notif on pour les réactiver.',
  notificationUsage: 'Utilise /notif pour choisir les catégories, /notif on ou /notif off pour tout activer ou couper.',
  notificationPrivateOnly: 'Écris-moi /notif en privé pour gérer tes notifications.',
  notificationChannels: {
    [TelegramNotificationChannel.AlbumInvite]: '📨 Invitations aux albums',
    [TelegramNotificationChannel.AlbumUpdate]: '🖼️ Nouveaux médias dans les albums',
    [TelegramNotificationChannel.Messages]: '💬 Messages et demandes',
    [TelegramNotificationChannel.Jobs]: '⚠️ Erreurs du serveur',
  } satisfies Record<TelegramNotificationChannel, string>,
  enableAllButton: '🔔 Tout activer',
  disableAllButton: '🔕 Tout couper',
  albumInviteNotification: (albumName: string) => `📨 Un album a été partagé avec toi : « ${albumName} »`,
  albumUpdateNotification: (albumName: string) => `🖼️ Nouveaux médias dans l'album « ${albumName} »`,
  genericNotification: (title: string, description?: string) =>
    description ? `🔔 ${title}\n${description}` : `🔔 ${title}`,
  openInAppButton: '📱 Ouvrir dans l’app',
  openOnWebButton: '🌐 Ouvrir sur le web',
};

@Injectable()
export class TelegramService extends BaseService {
  private abortController?: AbortController;
  private bot?: TelegramUser;
  private botConfig: TelegramBotConfig = { botToken: '', apiUrl: '' };
  private userTargets = new Map<string, RememberedTarget>();
  private mediaGroupTargets = new Map<string, RememberedTarget>();
  private pendingChoices = new Map<string, PendingAlbumChoice>();

  @OnEvent({ name: 'AppBootstrap', workers: [ImmichWorker.Microservices] })
  async onBootstrap() {
    const { telegram } = await this.getConfig({ withCache: false });
    await this.start(telegram);
  }

  @OnEvent({ name: 'ConfigUpdate', server: true, workers: [ImmichWorker.Microservices] })
  async onConfigUpdate({ oldConfig, newConfig }: ArgOf<'ConfigUpdate'>) {
    if (isEqualObject(oldConfig.telegram, newConfig.telegram)) {
      return;
    }

    this.stop();
    await this.start(newConfig.telegram);
  }

  @OnEvent({ name: 'ConfigValidate' })
  async onConfigValidate({ oldConfig, newConfig }: ArgOf<'ConfigValidate'>) {
    const { telegram } = newConfig;
    if (!telegram.enabled || isEqualObject(oldConfig.telegram, telegram)) {
      return;
    }

    if (!telegram.botToken) {
      throw new Error('The Telegram bot token is required');
    }

    const previous = oldConfig.telegram;
    if (previous?.botToken === telegram.botToken && (previous.apiUrl ?? '') !== telegram.apiUrl) {
      try {
        await this.telegramRepository.logOut(previous);
      } catch (error) {
        this.logger.warn(`Unable to log the Telegram bot out of its previous Bot API server: ${error}`);
      }
    }

    try {
      await this.telegramRepository.getMe(telegram);
    } catch (error) {
      throw new Error(`Invalid Telegram bot configuration: ${error}`, { cause: error });
    }
  }

  @OnEvent({ name: 'NotificationCreate' })
  async onNotificationCreate({ userId, notification }: ArgOf<'NotificationCreate'>) {
    try {
      const { telegram, server } = await this.getConfig({ withCache: false });
      if (!telegram.enabled || !telegram.botToken) {
        return;
      }

      const settings = await this.getNotificationSettings(userId);
      const channel = NotificationChannelByType[notification.type];
      if (!settings.enabled || settings.disabledChannels.includes(channel)) {
        return;
      }

      const telegramId = await this.getTelegramId(userId);
      if (!telegramId) {
        return;
      }

      const { text, buttons } = await this.formatNotification(notification, server.externalDomain);
      await this.telegramRepository.sendMessage(
        { botToken: telegram.botToken, apiUrl: telegram.apiUrl },
        telegramId,
        text,
        undefined,
        buttons,
      );
    } catch (error) {
      this.logger.warn(`Unable to send Telegram notification to user ${userId}: ${error}`);
    }
  }

  private async formatNotification(notification: ArgOf<'NotificationCreate'>['notification'], externalDomain: string) {
    const albumId = this.getNotificationAlbumId(notification.data);
    const album = albumId ? await this.albumRepository.getById(albumId) : undefined;
    const path = album ? `/albums/${album.id}` : '/';

    let text: string;
    if (album && notification.type === NotificationType.AlbumInvite) {
      text = TelegramMessages.albumInviteNotification(album.albumName);
    } else if (album && notification.type === NotificationType.AlbumUpdate) {
      text = TelegramMessages.albumUpdateNotification(album.albumName);
    } else {
      text = TelegramMessages.genericNotification(notification.title, notification.description);
    }

    const buttons: TelegramButton[][] = [
      [{ text: TelegramMessages.openInAppButton, url: `${MOBILE_APP_LINK_BASE}${path}` }],
    ];
    if (externalDomain) {
      buttons.push([{ text: TelegramMessages.openOnWebButton, url: `${externalDomain}${path}` }]);
    }

    return { text, buttons };
  }

  private getNotificationAlbumId(data?: Record<string, unknown> | string) {
    let parsed: unknown = data;
    if (typeof data === 'string') {
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
    }

    const albumId = (parsed as { albumId?: unknown } | undefined)?.albumId;
    return typeof albumId === 'string' ? albumId : undefined;
  }

  private async getTelegramId(userId: string) {
    const telegramUsers = await this.systemMetadataRepository.get(SystemMetadataKey.TelegramUsers);
    const entry = Object.entries(telegramUsers ?? {}).find(([, linkedUserId]) => linkedUserId === userId);
    return entry ? Number(entry[0]) : undefined;
  }

  private async getNotificationSettings(userId: string): Promise<TelegramNotificationSettings> {
    const all = await this.systemMetadataRepository.get(SystemMetadataKey.TelegramNotifications);
    return { ...DEFAULT_NOTIFICATION_SETTINGS, ...all?.[userId] };
  }

  private async setNotificationSettings(userId: string, settings: TelegramNotificationSettings) {
    const all = (await this.systemMetadataRepository.get(SystemMetadataKey.TelegramNotifications)) ?? {};
    await this.systemMetadataRepository.set(SystemMetadataKey.TelegramNotifications, { ...all, [userId]: settings });
  }

  private getNotificationButtons(user: UserAdmin, settings: TelegramNotificationSettings): TelegramButton[][] {
    if (!settings.enabled) {
      return [[{ text: TelegramMessages.enableAllButton, callback_data: 'notif:on' }]];
    }

    const channels = Object.values(TelegramNotificationChannel).filter(
      (channel) => user.isAdmin || !AdminOnlyChannels.has(channel),
    );
    return [
      ...channels.map((channel) => [
        {
          text: `${settings.disabledChannels.includes(channel) ? '❌' : '✅'} ${TelegramMessages.notificationChannels[channel]}`,
          callback_data: `notif:${channel}`,
        },
      ]),
      [{ text: TelegramMessages.disableAllButton, callback_data: 'notif:off' }],
    ];
  }

  private async handleNotif(message: TelegramMessage, user: UserAdmin, argument?: string) {
    const settings = await this.getNotificationSettings(user.id);
    const choice = argument?.toLowerCase();
    if (choice === 'on' || choice === 'off') {
      settings.enabled = choice === 'on';
      await this.setNotificationSettings(user.id, settings);
    } else if (choice) {
      await this.reply(message, TelegramMessages.notificationUsage);
      return;
    }

    await this.reply(
      message,
      TelegramMessages.notificationSettings(settings.enabled),
      this.getNotificationButtons(user, settings),
    );
  }

  private async handleNotifCallback(query: TelegramCallbackQuery, choice: string) {
    const user = await this.getLinkedUser(query.from);
    if (!user) {
      await this.answerCallbackQuery(query, TelegramMessages.accountNotLinked);
      return;
    }

    const settings = await this.getNotificationSettings(user.id);
    const channel = Object.values(TelegramNotificationChannel).find((value) => value === choice);
    if (choice === 'on' || choice === 'off') {
      settings.enabled = choice === 'on';
    } else if (channel && (user.isAdmin || !AdminOnlyChannels.has(channel))) {
      settings.disabledChannels = settings.disabledChannels.includes(channel)
        ? settings.disabledChannels.filter((disabled) => disabled !== channel)
        : [...settings.disabledChannels, channel];
    } else {
      await this.answerCallbackQuery(query);
      return;
    }

    await this.setNotificationSettings(user.id, settings);
    await this.answerCallbackQuery(query);
    if (query.message) {
      await this.telegramRepository
        .editMessageText(
          this.botConfig,
          query.message.chat.id,
          query.message.message_id,
          TelegramMessages.notificationSettings(settings.enabled),
          this.getNotificationButtons(user, settings),
        )
        .catch((error) => this.logger.warn(`Unable to edit Telegram message: ${error}`));
    }
  }

  @OnEvent({ name: 'AppShutdown', workers: [ImmichWorker.Microservices] })
  onShutdown() {
    this.stop();
  }

  private async start({ enabled, botToken, apiUrl }: SystemConfig['telegram']) {
    if (!enabled || !botToken) {
      return;
    }

    const botConfig = { botToken, apiUrl };
    try {
      this.bot = await this.telegramRepository.getMe(botConfig);
    } catch (error) {
      this.logger.error(`Unable to start the Telegram bot: ${error}`);
      return;
    }

    this.botConfig = botConfig;
    this.abortController = new AbortController();
    this.logger.log(`Telegram bot @${this.bot.username} started`);
    await this.registerCommands();
    void this.poll(this.abortController.signal);
  }

  private stop() {
    if (this.abortController) {
      this.abortController.abort();
      this.logger.log('Telegram bot stopped');
    }

    this.abortController = undefined;
    this.bot = undefined;
  }

  private async poll(signal: AbortSignal) {
    const botConfig = this.botConfig;
    let offset: number | undefined;
    while (!signal.aborted) {
      try {
        const updates = await this.telegramRepository.getUpdates(botConfig, offset, POLL_TIMEOUT_SECONDS, signal);
        for (const update of updates) {
          offset = update.update_id + 1;
          if (update.message) {
            await this.handleMessageSafely(update.message);
          }
          if (update.callback_query) {
            await this.handleCallbackQuerySafely(update.callback_query);
          }
        }
      } catch (error) {
        if (signal.aborted) {
          return;
        }

        this.logger.warn(`Telegram polling failed: ${error}`);
        await setTimeout(RETRY_DELAY_MS, undefined, { signal }).catch(() => {});
      }
    }
  }

  private async handleMessageSafely(message: TelegramMessage) {
    try {
      await this.handleMessage(message);
    } catch (error: Error | any) {
      this.logger.error(`Failed to handle Telegram message: ${error}`, error?.stack);
    }
  }

  private async registerCommands() {
    const scopes = [
      { scope: { type: 'all_private_chats' }, commands: TelegramCommands.private },
      { scope: { type: 'all_group_chats' }, commands: TelegramCommands.group },
    ];
    for (const { scope, commands } of scopes) {
      try {
        await this.telegramRepository.setMyCommands(this.botConfig, commands, scope);
      } catch (error) {
        this.logger.warn(`Unable to register Telegram bot commands: ${error}`);
      }
    }
  }

  private async handleCallbackQuerySafely(query: TelegramCallbackQuery) {
    try {
      await this.handleCallbackQuery(query);
    } catch (error: Error | any) {
      this.logger.error(`Failed to handle Telegram callback query: ${error}`, error?.stack);
    }
  }

  async handleMessage(message: TelegramMessage) {
    if (message.chat.type === 'private') {
      await this.handlePrivateMessage(message);
      return;
    }

    const chat: ChatContext = { key: String(message.chat.id) };
    if (this.bot && message.left_chat_member?.id === this.bot.id) {
      await this.setInvitedChat(chat.key);
      return;
    }

    chat.state = await this.getChatState(chat.key);

    await this.shareWithMembers(chat, [message.from, ...(message.new_chat_members ?? [])]);

    if (this.isBotAdded(message)) {
      await this.handleBotAdded(message, chat);
      return;
    }

    const command = this.parseCommand(message);
    if (command?.name === 'help') {
      await this.reply(message, TelegramMessages.help);
      return;
    }

    if (command?.name === 'invite') {
      await this.handleInvite(message, chat, command.argument);
      return;
    }

    if (command?.name === 'autosave') {
      await this.handleAutosave(message, chat, command.argument);
      return;
    }

    if (command?.name === 'save') {
      await this.handleSave(message, chat);
      return;
    }

    if (command?.name === 'notif') {
      await this.reply(message, TelegramMessages.notificationPrivateOnly);
      return;
    }

    if (chat.state?.autosave && this.getMedia(message)) {
      await this.saveMedia(chat, message, false);
    }
  }

  private isBotAdded(message: TelegramMessage) {
    return (
      message.group_chat_created ||
      message.supergroup_chat_created ||
      (!!this.bot && !!message.new_chat_members?.some(({ id }) => id === this.bot?.id))
    );
  }

  private async handleBotAdded(message: TelegramMessage, chat: ChatContext) {
    const user = await this.getLinkedUser(message.from);
    if (!user?.isAdmin) {
      await this.reply(message, TelegramMessages.botAdded);
      return;
    }

    await this.setInvitedChat(chat.key, { invitedBy: user.id, title: this.getAlbumName(message.chat) });
    await this.reply(message, TelegramMessages.invitationsEnabled(this.bot?.username ?? ''));
  }

  private async handleInvite(message: TelegramMessage, chat: ChatContext, argument?: string) {
    const user = await this.getLinkedUser(message.from);
    if (!user?.isAdmin) {
      await this.reply(message, TelegramMessages.inviteAdminOnly);
      return;
    }

    if (argument?.toLowerCase() === 'off') {
      await this.setInvitedChat(chat.key);
      await this.reply(message, TelegramMessages.invitationsDisabled);
      return;
    }

    await this.setInvitedChat(chat.key, { invitedBy: user.id, title: this.getAlbumName(message.chat) });
    await this.reply(message, TelegramMessages.invitationsEnabled(this.bot?.username ?? ''));
  }

  private async handleUnlinkedUser(message: TelegramMessage) {
    const telegramUser = message.from;
    const chatId = telegramUser && !telegramUser.is_bot ? await this.findInvitedChat(telegramUser.id) : undefined;
    if (!telegramUser || !chatId) {
      await this.reply(message, TelegramMessages.accountNotLinked);
      return;
    }

    const invitations = (await this.systemMetadataRepository.get(SystemMetadataKey.TelegramInvitations)) ?? {};
    const now = Date.now();
    const activeInvitations = Object.fromEntries(
      Object.entries(invitations).filter(([, { expiresAt }]) => new Date(expiresAt).getTime() > now),
    );
    await this.systemMetadataRepository.set(SystemMetadataKey.TelegramInvitations, {
      ...activeInvitations,
      [String(telegramUser.id)]: { chatId, expiresAt: new Date(now + INVITATION_TTL_MS).toISOString() },
    });

    const { server } = await this.getConfig({ withCache: true });
    const link = server.externalDomain ? `${server.externalDomain}/auth/login?autoLaunch=1` : undefined;
    await this.reply(
      message,
      TelegramMessages.invitationReady(link),
      link ? [[{ text: TelegramMessages.openImmichButton, url: link }]] : undefined,
    );
  }

  private async findInvitedChat(telegramUserId: number) {
    const invitedChats = await this.systemMetadataRepository.get(SystemMetadataKey.TelegramInvitedChats);
    for (const chatId of Object.keys(invitedChats ?? {})) {
      try {
        const member = await this.telegramRepository.getChatMember(this.botConfig, chatId, telegramUserId);
        if (MEMBER_STATUSES.has(member.status) || (member.status === 'restricted' && member.is_member)) {
          return chatId;
        }
      } catch (error) {
        this.logger.warn(`Unable to check membership in Telegram chat ${chatId}: ${error}`);
      }
    }
  }

  private async setInvitedChat(key: string, invitedChat?: TelegramInvitedChat) {
    const invitedChats = (await this.systemMetadataRepository.get(SystemMetadataKey.TelegramInvitedChats)) ?? {};
    if (!invitedChat && !(key in invitedChats)) {
      return;
    }

    const { [key]: _, ...others } = invitedChats;
    await this.systemMetadataRepository.set(
      SystemMetadataKey.TelegramInvitedChats,
      invitedChat ? { ...others, [key]: invitedChat } : others,
    );
  }

  private async handleAutosave(message: TelegramMessage, chat: ChatContext, argument?: string) {
    if (argument?.toLowerCase() === 'off') {
      if (chat.state) {
        await this.setChatState(chat.key, { ...chat.state, autosave: false });
      }
      await this.reply(message, TelegramMessages.autosaveDisabled);
      return;
    }

    const sender = await this.getLinkedUser(message.from);
    if (!sender) {
      await this.reply(message, TelegramMessages.accountNotLinked);
      return;
    }

    const state = await this.ensureAlbum(chat, message.chat, sender);
    await this.setChatState(chat.key, { ...state, autosave: true });
    chat.state = { ...state, autosave: true };

    const album = await this.albumRepository.getById(state.albumId);
    let text = TelegramMessages.autosaveEnabled(album?.albumName ?? this.getAlbumName(message.chat));
    if (message.chat.type !== 'private' && this.bot?.can_read_all_group_messages === false) {
      text += `\n\n${TelegramMessages.privacyModeWarning}`;
    }
    await this.reply(message, text);
  }

  private async handleSave(message: TelegramMessage, chat: ChatContext) {
    const target = message.reply_to_message;
    if (!target || !this.getMedia(target)) {
      await this.reply(message, TelegramMessages.saveUsage);
      return;
    }

    const sender = await this.getLinkedUser(message.from);
    if (!sender) {
      await this.reply(message, TelegramMessages.accountNotLinked);
      return;
    }

    chat.state = await this.ensureAlbum(chat, message.chat, sender);
    await this.shareWithMembers(chat, [target.from]);
    await this.saveMedia(chat, target, true, message);
  }

  private async ensureAlbum(chat: ChatContext, telegramChat: TelegramChat, sender: UserAdmin) {
    if (chat.state) {
      const album = await this.albumRepository.getById(chat.state.albumId);
      if (album) {
        return chat.state;
      }
    }

    const albumService = BaseService.create(AlbumService, this);
    const album = await albumService.create(this.getAuth(sender), { albumName: this.getAlbumName(telegramChat) });
    const state: TelegramChatState = { albumId: album.id, ownerId: sender.id, autosave: false, sharedUserIds: [] };
    await this.setChatState(chat.key, state);
    chat.state = state;
    return state;
  }

  private async shareWithMembers(chat: ChatContext, members: Array<TelegramUser | undefined>) {
    const state = chat.state;
    if (!state) {
      return;
    }

    const sharedUserIds = new Set(state.sharedUserIds);
    const newUsers: UserAdmin[] = [];
    for (const member of members) {
      const user = await this.getLinkedUser(member);
      if (!user || user.id === state.ownerId || sharedUserIds.has(user.id)) {
        continue;
      }

      newUsers.push(user);
      sharedUserIds.add(user.id);
    }

    if (newUsers.length === 0) {
      return;
    }

    const owner = await this.userRepository.get(state.ownerId, {});
    if (!owner) {
      return;
    }

    const albumService = BaseService.create(AlbumService, this);
    await albumService.addUsers(this.getAuth(owner), state.albumId, {
      albumUsers: newUsers.map(({ id }) => ({ userId: id, role: AlbumUserRole.Editor })),
    });

    chat.state = { ...state, sharedUserIds: [...sharedUserIds] };
    await this.setChatState(chat.key, chat.state);
  }

  private async saveMedia(
    chat: ChatContext,
    message: TelegramMessage,
    notify: boolean,
    replyTo: TelegramMessage = message,
  ) {
    const state = chat.state;
    if (!state || !this.getMedia(message)) {
      return;
    }

    const owner = await this.userRepository.get(state.ownerId, {});
    const album = await this.albumRepository.getById(state.albumId);
    if (!owner || !album) {
      return;
    }

    try {
      const assetId = await this.importMedia(owner, message);
      const albumService = BaseService.create(AlbumService, this);
      const [result] = await albumService.addAssets(this.getAuth(owner), album.id, { ids: [assetId] });
      await this.queueDuplicateDetection([assetId]);
      if (notify) {
        await this.reply(
          replyTo,
          result?.success === false
            ? TelegramMessages.alreadySaved(album.albumName)
            : TelegramMessages.saved(album.albumName),
        );
      }
    } catch (error: Error | any) {
      this.logger.warn(`Unable to save Telegram media from chat ${chat.key}: ${error}`);
      await this.reply(replyTo, TelegramMessages.saveFailed(this.describeError(error)));
    }
  }

  private async handlePrivateMessage(message: TelegramMessage) {
    const command = this.parseCommand(message);
    const mediaMessage = this.getMedia(message)
      ? message
      : command?.name === 'in' && message.reply_to_message && this.getMedia(message.reply_to_message)
        ? message.reply_to_message
        : undefined;

    if (!command && !mediaMessage) {
      return;
    }

    if (command?.name === 'help') {
      await this.reply(message, TelegramMessages.help);
      return;
    }

    const user = await this.getLinkedUser(message.from);
    if (!user) {
      await this.handleUnlinkedUser(message);
      return;
    }

    if (command?.name === 'start') {
      await this.reply(message, TelegramMessages.help);
      return;
    }

    if (command?.name === 'notif') {
      await this.handleNotif(message, user, command.argument);
      return;
    }

    let target: ImportTarget;
    if (command?.name === 'in') {
      target = command.argument ? await this.resolveAlbumTarget(user, command.argument, message) : { kind: 'library' };

      if (!mediaMessage) {
        this.userTargets.set(user.id, { target, expiresAt: Date.now() + TARGET_TTL_MS });
        if (target.kind !== 'pending') {
          await this.reply(
            message,
            target.kind === 'album'
              ? TelegramMessages.targetAlbum(target.album.albumName)
              : TelegramMessages.targetLibrary,
          );
        }
        return;
      }

      if (mediaMessage.media_group_id) {
        this.mediaGroupTargets.set(mediaMessage.media_group_id, { target, expiresAt: Date.now() + TARGET_TTL_MS });
      }
    } else {
      target = this.getRememberedTarget(user.id, message.media_group_id);
    }

    if (mediaMessage) {
      await this.importToTarget(user, mediaMessage, target);
    }
  }

  private getRememberedTarget(userId: string, mediaGroupId?: string): ImportTarget {
    const now = Date.now();
    const remembered =
      (mediaGroupId ? this.mediaGroupTargets.get(mediaGroupId) : undefined) ?? this.userTargets.get(userId);
    if (!remembered || remembered.expiresAt < now) {
      return { kind: 'library' };
    }

    remembered.expiresAt = now + TARGET_TTL_MS;
    return remembered.target;
  }

  private async importToTarget(user: UserAdmin, message: TelegramMessage, target: ImportTarget) {
    try {
      const assetId = await this.importMedia(user, message);
      const album = target.kind === 'album' ? target.album : target.kind === 'pending' ? target.pending.resolved : null;
      if (target.kind === 'pending' && target.pending.resolved === undefined) {
        target.pending.assetIds.push(assetId);
      } else if (album) {
        const albumService = BaseService.create(AlbumService, this);
        await albumService.addAssets(this.getAuth(user), album.albumId, { ids: [assetId] });
        await this.queueDuplicateDetection([assetId]);
      }

      await this.react(message, SUCCESS_REACTION);
    } catch (error: Error | any) {
      this.logger.warn(`Unable to save Telegram media for user ${user.id}: ${error}`);
      await this.reply(message, TelegramMessages.saveFailed(this.describeError(error)));
    }
  }

  private async resolveAlbumTarget(user: UserAdmin, name: string, message: TelegramMessage): Promise<ImportTarget> {
    const albums = await this.getWritableAlbums(user.id);
    const exact = albums.find(({ albumName }) => normalizeAlbumName(albumName) === normalizeAlbumName(name));
    if (exact) {
      return { kind: 'album', album: exact };
    }

    this.removeExpiredChoices();
    const candidates = albums
      .map((album) => ({ album, score: albumNameSimilarity(name, album.albumName) }))
      .filter(({ score }) => score >= MIN_ALBUM_SIMILARITY)
      .toSorted((a, b) => b.score - a.score)
      .slice(0, MAX_ALBUM_SUGGESTIONS)
      .map(({ album }) => album);

    const pending: PendingAlbumChoice = {
      id: this.cryptoRepository.randomUUID().slice(0, 8),
      userId: user.id,
      name,
      candidates,
      assetIds: [],
      expiresAt: Date.now() + PENDING_CHOICE_TTL_MS,
    };
    this.pendingChoices.set(pending.id, pending);

    const buttons: TelegramButton[][] = [
      ...candidates.map(({ albumName }, index) => [
        { text: `📁 ${albumName}`, callback_data: `in:${pending.id}:${index}` },
      ]),
      [{ text: TelegramMessages.createAlbumButton(name), callback_data: `in:${pending.id}:create` }],
      [{ text: TelegramMessages.libraryOnlyButton, callback_data: `in:${pending.id}:library` }],
    ];
    await this.reply(message, TelegramMessages.albumNotFound(name), buttons);

    return { kind: 'pending', pending };
  }

  async handleCallbackQuery(query: TelegramCallbackQuery) {
    const [prefix, choiceId, choice] = (query.data ?? '').split(':', 3);
    if (prefix === 'notif') {
      await this.handleNotifCallback(query, choiceId);
      return;
    }

    if (prefix !== 'in') {
      return;
    }

    const pending = this.pendingChoices.get(choiceId);
    const user = await this.getLinkedUser(query.from);
    if (!pending || pending.resolved !== undefined || pending.expiresAt < Date.now() || user?.id !== pending.userId) {
      await this.answerCallbackQuery(query, TelegramMessages.choiceExpired);
      return;
    }

    const auth = this.getAuth(user);
    const albumService = BaseService.create(AlbumService, this);
    pending.assetIds = await Promise.all(pending.assetIds.map((id) => this.resolveMergedAsset(user, id)));
    const count = pending.assetIds.length;
    let album: AlbumTarget | null = null;
    let text: string;

    if (choice === 'create') {
      const created = await albumService.create(auth, { albumName: pending.name, assetIds: pending.assetIds });
      album = { albumId: created.id, albumName: created.albumName };
      text = TelegramMessages.albumCreated(album.albumName, count);
    } else if (choice === 'library') {
      text = TelegramMessages.keptInLibrary;
    } else {
      const candidate = pending.candidates[Number(choice)];
      if (!candidate) {
        await this.answerCallbackQuery(query, TelegramMessages.choiceExpired);
        return;
      }

      album = candidate;
      if (count > 0) {
        await albumService.addAssets(auth, album.albumId, { ids: pending.assetIds });
      }
      text = TelegramMessages.addedToAlbum(album.albumName, count);
    }

    if (album) {
      await this.queueDuplicateDetection(pending.assetIds);
    }

    pending.resolved = album;
    pending.assetIds = [];

    const remembered = this.userTargets.get(user.id);
    if (remembered?.target.kind === 'pending' && remembered.target.pending === pending) {
      remembered.target = album ? { kind: 'album', album } : { kind: 'library' };
      remembered.expiresAt = Date.now() + TARGET_TTL_MS;
    }

    await this.answerCallbackQuery(query);
    if (query.message) {
      await this.telegramRepository
        .editMessageText(this.botConfig, query.message.chat.id, query.message.message_id, text)
        .catch((error) => this.logger.warn(`Unable to edit Telegram message: ${error}`));
    }
  }

  private removeExpiredChoices() {
    const now = Date.now();
    for (const [id, pending] of this.pendingChoices) {
      if (pending.expiresAt < now) {
        this.pendingChoices.delete(id);
      }
    }
  }

  private async getWritableAlbums(userId: string): Promise<AlbumTarget[]> {
    const albums = await this.albumRepository.getAll(userId, {});
    return albums
      .filter(({ albumUsers }) =>
        (albumUsers ?? []).some(({ user, role }) => user.id === userId && role !== AlbumUserRole.Viewer),
      )
      .map(({ id, albumName }) => ({ albumId: id, albumName }));
  }

  private async importMedia(owner: UserAdmin, message: TelegramMessage) {
    const media = this.getMedia(message);
    if (!media) {
      throw new Error('aucun média');
    }

    let originalPath: string | undefined;
    try {
      const file = await this.telegramRepository.getFile(this.botConfig, media.fileId);
      if (!file.file_path) {
        throw new Error('fichier indisponible');
      }

      const uuid = this.cryptoRepository.randomUUID();
      const folder = StorageCore.getNestedFolder(StorageFolder.Upload, owner.id, uuid);
      this.storageRepository.mkdirSync(folder);
      originalPath = `${folder}/${uuid}${this.getExtension(media.filename)}`;
      if (file.file_path.startsWith('/')) {
        await this.moveLocalBotApiFile(file.file_path, originalPath);
      } else {
        await this.telegramRepository.downloadFile(this.botConfig, file.file_path, originalPath);
      }

      const { size } = await this.storageRepository.stat(originalPath);
      const checksum = await this.cryptoRepository.hashFile(originalPath);
      const sentAt = new Date(message.date * 1000);

      const assetMediaService = BaseService.create(AssetMediaService, this);
      const { id, status } = await assetMediaService.uploadAsset(
        this.getAuth(owner),
        {
          fileCreatedAt: sentAt,
          fileModifiedAt: sentAt,
          filename: media.filename,
          metadata: [{ key: AssetMetadataKey.Telegram, value: {} }],
        },
        { uuid, checksum, originalPath, originalName: media.filename, size },
      );
      return status === AssetMediaStatus.DUPLICATE ? this.resolveMergedAsset(owner, id) : id;
    } catch (error) {
      if (originalPath) {
        await this.storageRepository.unlink(originalPath);
      }
      throw error;
    }
  }

  private async resolveMergedAsset(owner: UserAdmin, assetId: string): Promise<string> {
    const metadata = await this.assetRepository.getMetadataByKey(assetId, AssetMetadataKey.Telegram);
    const mergedInto = metadata?.value.mergedInto;
    if (typeof mergedInto !== 'string') {
      return assetId;
    }

    const keeper = await this.assetRepository.getById(mergedInto);
    if (keeper && !keeper.deletedAt && keeper.ownerId === owner.id) {
      return keeper.id;
    }

    await this.trashRepository.restoreAll([assetId]);
    await this.assetRepository.upsertMetadata(assetId, [{ key: AssetMetadataKey.Telegram, value: {} }]);
    await this.eventRepository.emit('AssetRestoreAll', { assetIds: [assetId], userId: owner.id });
    return assetId;
  }

  private async queueDuplicateDetection(assetIds: string[]) {
    await this.jobRepository.queueAll(assetIds.map((id) => ({ name: JobName.AssetDetectDuplicates, data: { id } })));
  }

  private async moveLocalBotApiFile(source: string, destination: string) {
    if (!source.startsWith(LOCAL_BOT_API_FILES_ROOT) || source.includes('/../')) {
      throw new Error('chemin de fichier inattendu');
    }

    await this.storageRepository.copyFile(source, destination);
    await this.storageRepository.unlink(source);
  }

  private describeError(error: Error | any) {
    if (error instanceof TelegramApiError && /too big/i.test(error.message)) {
      return 'fichier trop volumineux pour le bot (20 Mo maximum avec l’API officielle, 2 Go avec un serveur Bot API local)';
    }

    return error?.message ?? String(error);
  }

  private getMedia(message: TelegramMessage): TelegramMedia | undefined {
    const name = `telegram_${String(message.chat.id).replace('-', '')}_${message.message_id}`;

    const largestPhoto = message.photo?.at(-1);
    if (largestPhoto) {
      return { fileId: largestPhoto.file_id, filename: `${name}.jpg` };
    }

    if (message.video) {
      const extension = message.video.mime_type ? mimeTypes.toExtension(message.video.mime_type) : '.mp4';
      return { fileId: message.video.file_id, filename: message.video.file_name ?? `${name}${extension || '.mp4'}` };
    }

    const document = message.document;
    if (document?.file_name && mimeTypes.isAsset(document.file_name)) {
      return { fileId: document.file_id, filename: document.file_name };
    }
  }

  private getExtension(filename: string) {
    const index = filename.lastIndexOf('.');
    return index === -1 ? '' : filename.slice(index).toLowerCase();
  }

  private parseCommand(message: TelegramMessage) {
    const text = (message.text ?? message.caption)?.trim();
    if (!text?.startsWith('/')) {
      return;
    }

    const match = /^\/(\S+)\s*([\s\S]*)$/.exec(text);
    if (!match) {
      return;
    }

    const [name, botUsername] = match[1].toLowerCase().split('@', 2);
    if (botUsername && this.bot?.username && botUsername !== this.bot.username.toLowerCase()) {
      return;
    }

    return { name, argument: match[2].trim() || undefined };
  }

  private getAlbumName(chat: TelegramChat) {
    return chat.title ?? ([chat.first_name, chat.last_name].filter(Boolean).join(' ') || 'Telegram');
  }

  private getAuth(user: UserAdmin): AuthDto {
    return {
      user: {
        id: user.id,
        isAdmin: user.isAdmin,
        name: user.name,
        email: user.email,
        quotaUsageInBytes: user.quotaUsageInBytes,
        quotaSizeInBytes: user.quotaSizeInBytes,
      },
    };
  }

  private async getLinkedUser(telegramUser?: TelegramUser) {
    if (!telegramUser || telegramUser.is_bot) {
      return;
    }

    const telegramUsers = await this.systemMetadataRepository.get(SystemMetadataKey.TelegramUsers);
    const userId = telegramUsers?.[String(telegramUser.id)];
    if (!userId) {
      return;
    }

    return this.userRepository.get(userId, {});
  }

  private async getChatState(key: string) {
    const chats = await this.systemMetadataRepository.get(SystemMetadataKey.TelegramChats);
    return chats?.[key];
  }

  private async setChatState(key: string, state: TelegramChatState) {
    const chats = (await this.systemMetadataRepository.get(SystemMetadataKey.TelegramChats)) ?? {};
    await this.systemMetadataRepository.set(SystemMetadataKey.TelegramChats, { ...chats, [key]: state });
  }

  private async reply(message: TelegramMessage, text: string, buttons?: TelegramButton[][]) {
    try {
      await this.telegramRepository.sendMessage(this.botConfig, message.chat.id, text, message.message_id, buttons);
    } catch (error) {
      this.logger.warn(`Unable to reply in Telegram chat ${message.chat.id}: ${error}`);
    }
  }

  private async react(message: TelegramMessage, emoji: string) {
    try {
      await this.telegramRepository.setMessageReaction(this.botConfig, message.chat.id, message.message_id, emoji);
    } catch (error) {
      this.logger.warn(`Unable to react in Telegram chat ${message.chat.id}: ${error}`);
    }
  }

  private async answerCallbackQuery(query: TelegramCallbackQuery, text?: string) {
    try {
      await this.telegramRepository.answerCallbackQuery(this.botConfig, query.id, text);
    } catch (error) {
      this.logger.warn(`Unable to answer Telegram callback query: ${error}`);
    }
  }
}
