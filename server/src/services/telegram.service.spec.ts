import { vitest } from 'vitest';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto.js';
import { AlbumUserRole, NotificationLevel, NotificationType, SystemMetadataKey } from 'src/enum.js';
import { TelegramApiError, TelegramMessage } from 'src/repositories/telegram.repository.js';
import { AlbumService } from 'src/services/album.service.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import {
  TelegramCommands,
  TelegramMessages,
  TelegramNotificationChannel,
  TelegramService,
  albumNameSimilarity,
} from 'src/services/telegram.service.js';
import { AlbumFactory } from 'test/factories/album.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const GROUP_ID = -100_123;
const OWNER_TELEGRAM_ID = 111;
const MEMBER_TELEGRAM_ID = 222;
const STRANGER_TELEGRAM_ID = 333;

const message = (overrides: Partial<TelegramMessage> = {}): TelegramMessage => ({
  message_id: 10,
  date: 1_797_500_000,
  chat: { id: GROUP_ID, type: 'supergroup', title: 'Vacances' },
  from: { id: OWNER_TELEGRAM_ID, is_bot: false, first_name: 'Owner' },
  ...overrides,
});

const photoMessage = (overrides: Partial<TelegramMessage> = {}) =>
  message({
    message_id: 11,
    photo: [
      { file_id: 'small', file_unique_id: 's', width: 90, height: 90 },
      { file_id: 'large', file_unique_id: 'l', width: 1280, height: 960 },
    ],
    ...overrides,
  });

const privateMessage = (overrides: Partial<TelegramMessage> = {}): TelegramMessage =>
  message({ chat: { id: OWNER_TELEGRAM_ID, type: 'private', first_name: 'Owner' }, ...overrides });

const privatePhoto = (overrides: Partial<TelegramMessage> = {}) =>
  privateMessage({
    message_id: 20,
    photo: [{ file_id: 'large', file_unique_id: 'l', width: 1280, height: 960 }],
    ...overrides,
  });

const callback = (data: string) => ({
  id: 'callback-id',
  from: { id: OWNER_TELEGRAM_ID, is_bot: false, first_name: 'Owner' },
  message: privateMessage({ message_id: 99 }),
  data,
});

describe(TelegramService.name, () => {
  let sut: TelegramService;
  let mocks: ServiceMocks;
  let store: Record<string, unknown>;

  const owner = UserFactory.create();
  const member = UserFactory.create();
  const album = AlbumFactory.create({ albumName: 'Vacances' });

  const invitedChats = () => store[SystemMetadataKey.TelegramInvitedChats] as Record<string, any> | undefined;
  const chatState = () => (store[SystemMetadataKey.TelegramChats] as Record<string, any>)?.[String(GROUP_ID)];

  const albumNotification = (type: NotificationType) => ({
    id: 'notification-id',
    createdAt: new Date(),
    level: NotificationLevel.Info,
    type,
    title: 'Shared Album Update',
    data: { albumId: album.id },
  });
  const notificationSettings = () =>
    (store[SystemMetadataKey.TelegramNotifications] as Record<string, any> | undefined)?.[owner.id];

  beforeEach(() => {
    ({ sut, mocks } = newTestService(TelegramService));

    store = {
      [SystemMetadataKey.TelegramUsers]: {
        [String(OWNER_TELEGRAM_ID)]: owner.id,
        [String(MEMBER_TELEGRAM_ID)]: member.id,
      },
    };
    mocks.systemMetadata.get.mockImplementation((key) => Promise.resolve((store[key] as any) ?? null));
    mocks.systemMetadata.set.mockImplementation((key, value) => {
      store[key] = value;
      return Promise.resolve();
    });
    mocks.user.get.mockImplementation((id) =>
      Promise.resolve(({ [owner.id]: owner, [member.id]: member } as Record<string, any>)[id]),
    );
    mocks.album.getById.mockResolvedValue(album as any);
    mocks.telegram.sendMessage.mockResolvedValue();
    mocks.telegram.getFile.mockResolvedValue({ file_id: 'large', file_path: 'photos/file_1.jpg' });
    mocks.telegram.downloadFile.mockResolvedValue();
    mocks.telegram.setMyCommands.mockResolvedValue();
    mocks.crypto.randomUUID.mockReturnValue(newUuid());
    mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));
    mocks.storage.stat.mockResolvedValue({ size: 1234 } as any);

    vitest.spyOn(AlbumService.prototype, 'create').mockResolvedValue({ id: album.id } as any);
    vitest.spyOn(AlbumService.prototype, 'addUsers').mockResolvedValue({} as any);
    vitest.spyOn(AlbumService.prototype, 'addAssets').mockResolvedValue([{ id: 'asset-id', success: true }]);
    vitest
      .spyOn(AssetMediaService.prototype, 'uploadAsset')
      .mockResolvedValue({ id: 'asset-id', status: AssetMediaStatus.CREATED });
  });

  afterEach(() => {
    vitest.restoreAllMocks();
  });

  it('should work', () => {
    expect(sut).toBeDefined();
  });

  describe('configuration', () => {
    const enabledConfig = { telegram: { enabled: true, botToken: 'token', apiUrl: '' } };
    const bot = { id: 1, is_bot: true, first_name: 'Photon', username: 'photon_bot' };

    it('should not start the bot when it is disabled', async () => {
      await sut.onBootstrap();

      expect(mocks.telegram.getMe).not.toHaveBeenCalled();
      expect(mocks.telegram.getUpdates).not.toHaveBeenCalled();
    });

    it('should start polling with the configured bot', async () => {
      store[SystemMetadataKey.SystemConfig] = enabledConfig;
      mocks.telegram.getMe.mockResolvedValue(bot);
      mocks.telegram.getUpdates.mockReturnValue(new Promise(() => {}));

      await sut.onBootstrap();
      sut.onShutdown();

      expect(mocks.telegram.getUpdates).toHaveBeenCalledWith(
        { botToken: 'token', apiUrl: '' },
        undefined,
        50,
        expect.any(AbortSignal),
      );
      expect(mocks.telegram.setMyCommands).toHaveBeenCalledWith(expect.anything(), TelegramCommands.private, {
        type: 'all_private_chats',
      });
      expect(mocks.telegram.setMyCommands).toHaveBeenCalledWith(expect.anything(), TelegramCommands.group, {
        type: 'all_group_chats',
      });
    });

    it('should keep polling when the command menu cannot be registered', async () => {
      store[SystemMetadataKey.SystemConfig] = enabledConfig;
      mocks.telegram.getMe.mockResolvedValue(bot);
      mocks.telegram.setMyCommands.mockRejectedValue(new TelegramApiError(400, 'Bad Request'));
      mocks.telegram.getUpdates.mockReturnValue(new Promise(() => {}));

      await sut.onBootstrap();
      sut.onShutdown();

      expect(mocks.telegram.getUpdates).toHaveBeenCalled();
    });

    it('should restart the bot when its settings change', async () => {
      mocks.telegram.getMe.mockResolvedValue(bot);
      mocks.telegram.getUpdates.mockReturnValue(new Promise(() => {}));
      const disabled = { telegram: { enabled: false, botToken: '', apiUrl: '' } };

      await sut.onConfigUpdate({ oldConfig: disabled as any, newConfig: enabledConfig as any });
      sut.onShutdown();

      expect(mocks.telegram.getMe).toHaveBeenCalledWith({ botToken: 'token', apiUrl: '' });
      expect(mocks.telegram.getUpdates).toHaveBeenCalled();
    });

    it('should reject an enabled bot without a token', async () => {
      const newConfig = { telegram: { enabled: true, botToken: '', apiUrl: '' } };

      await expect(
        sut.onConfigValidate({ oldConfig: { telegram: {} } as any, newConfig: newConfig as any }),
      ).rejects.toThrow('The Telegram bot token is required');
    });

    it('should log the bot out of the official API when switching to a local Bot API server', async () => {
      const oldConfig = { telegram: { enabled: true, botToken: 'token', apiUrl: '' } };
      const newConfig = { telegram: { enabled: true, botToken: 'token', apiUrl: 'http://telegram-bot-api:8081' } };
      mocks.telegram.logOut.mockResolvedValue();
      mocks.telegram.getMe.mockResolvedValue(bot);

      await sut.onConfigValidate({ oldConfig: oldConfig as any, newConfig: newConfig as any });

      expect(mocks.telegram.logOut).toHaveBeenCalledWith(oldConfig.telegram);
      expect(mocks.telegram.getMe).toHaveBeenCalledWith(newConfig.telegram);
    });

    it('should not log the bot out when only the token changes', async () => {
      const oldConfig = { telegram: { enabled: true, botToken: 'old', apiUrl: '' } };
      mocks.telegram.getMe.mockResolvedValue(bot);

      await sut.onConfigValidate({ oldConfig: oldConfig as any, newConfig: enabledConfig as any });

      expect(mocks.telegram.logOut).not.toHaveBeenCalled();
    });

    it('should reject a token refused by Telegram', async () => {
      mocks.telegram.getMe.mockRejectedValue(new TelegramApiError(401, 'Unauthorized'));

      await expect(
        sut.onConfigValidate({ oldConfig: { telegram: {} } as any, newConfig: enabledConfig as any }),
      ).rejects.toThrow('Invalid Telegram bot configuration');
    });
  });

  describe('/autosave', () => {
    it('should refuse a user whose Telegram account is not linked', async () => {
      await sut.handleMessage(
        message({ text: '/autosave', from: { id: STRANGER_TELEGRAM_ID, is_bot: false, first_name: 'X' } }),
      );

      expect(AlbumService.prototype.create).not.toHaveBeenCalled();
      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        GROUP_ID,
        TelegramMessages.accountNotLinked,
        10,
        undefined,
      );
    });

    it('should create an album named after the chat and enable autosave', async () => {
      await sut.handleMessage(message({ text: '/autosave' }));

      expect(AlbumService.prototype.create).toHaveBeenCalledWith(
        expect.objectContaining({ user: expect.objectContaining({ id: owner.id }) }),
        { albumName: 'Vacances' },
      );
      expect(chatState()).toEqual({ albumId: album.id, ownerId: owner.id, autosave: true, sharedUserIds: [] });
      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        GROUP_ID,
        TelegramMessages.autosaveEnabled('Vacances'),
        10,
        undefined,
      );
    });

    it('should keep the existing album and owner when enabled again by another member', async () => {
      store[SystemMetadataKey.TelegramChats] = {
        [String(GROUP_ID)]: { albumId: album.id, ownerId: owner.id, autosave: false, sharedUserIds: [member.id] },
      };

      await sut.handleMessage(
        message({ text: '/autosave', from: { id: MEMBER_TELEGRAM_ID, is_bot: false, first_name: 'M' } }),
      );

      expect(AlbumService.prototype.create).not.toHaveBeenCalled();
      expect(chatState()).toMatchObject({ ownerId: owner.id, autosave: true });
    });

    it('should disable autosave', async () => {
      store[SystemMetadataKey.TelegramChats] = {
        [String(GROUP_ID)]: { albumId: album.id, ownerId: owner.id, autosave: true, sharedUserIds: [] },
      };

      await sut.handleMessage(message({ text: '/autosave off' }));

      expect(chatState()).toMatchObject({ autosave: false });
      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        GROUP_ID,
        TelegramMessages.autosaveDisabled,
        10,
        undefined,
      );
    });

    it('should ignore commands addressed to another bot', async () => {
      store[SystemMetadataKey.SystemConfig] = { telegram: { enabled: true, botToken: 'token', apiUrl: '' } };
      mocks.telegram.getMe.mockResolvedValue({ id: 1, is_bot: true, first_name: 'Photon', username: 'photon_bot' });
      mocks.telegram.getUpdates.mockReturnValue(new Promise(() => {}));
      await sut.onBootstrap();

      await sut.handleMessage(message({ text: '/autosave@other_bot' }));
      sut.onShutdown();

      expect(AlbumService.prototype.create).not.toHaveBeenCalled();
    });

    it('should accept commands addressed to this bot', async () => {
      store[SystemMetadataKey.SystemConfig] = { telegram: { enabled: true, botToken: 'token', apiUrl: '' } };
      mocks.telegram.getMe.mockResolvedValue({ id: 1, is_bot: true, first_name: 'Photon', username: 'photon_bot' });
      mocks.telegram.getUpdates.mockReturnValue(new Promise(() => {}));
      await sut.onBootstrap();

      await sut.handleMessage(message({ text: '/autosave@Photon_bot' }));
      sut.onShutdown();

      expect(AlbumService.prototype.create).toHaveBeenCalled();
    });
  });

  describe('autosave', () => {
    beforeEach(() => {
      store[SystemMetadataKey.TelegramChats] = {
        [String(GROUP_ID)]: { albumId: album.id, ownerId: owner.id, autosave: true, sharedUserIds: [] },
      };
    });

    it('should upload the largest photo to the owner library and add it to the album', async () => {
      await sut.handleMessage(photoMessage());

      expect(mocks.telegram.getFile).toHaveBeenCalledWith(expect.anything(), 'large');
      expect(mocks.telegram.downloadFile).toHaveBeenCalledWith(
        expect.anything(),
        'photos/file_1.jpg',
        expect.stringMatching(new RegExp(String.raw`/upload/${owner.id}/.+\.jpg$`)),
      );
      expect(AssetMediaService.prototype.uploadAsset).toHaveBeenCalledWith(
        expect.objectContaining({ user: expect.objectContaining({ id: owner.id }) }),
        expect.objectContaining({ filename: 'telegram_100123_11.jpg', fileCreatedAt: new Date(1_797_500_000 * 1000) }),
        expect.objectContaining({ checksum: Buffer.from('checksum'), size: 1234 }),
      );
      expect(AlbumService.prototype.addAssets).toHaveBeenCalledWith(expect.anything(), album.id, { ids: ['asset-id'] });
      expect(mocks.telegram.sendMessage).not.toHaveBeenCalled();
    });

    it('should save image and video documents but not other files', async () => {
      await sut.handleMessage(
        message({
          document: { file_id: 'doc', file_unique_id: 'd', file_name: 'IMG_1234.HEIC', mime_type: 'image/heic' },
        }),
      );
      await sut.handleMessage(
        message({
          document: { file_id: 'pdf', file_unique_id: 'p', file_name: 'facture.pdf', mime_type: 'application/pdf' },
        }),
      );

      expect(mocks.telegram.getFile).toHaveBeenCalledTimes(1);
      expect(mocks.telegram.getFile).toHaveBeenCalledWith(expect.anything(), 'doc');
    });

    it('should move the file served by a local Bot API server', async () => {
      const localPath = '/var/lib/telegram-bot-api/token/photos/file_1.jpg';
      mocks.telegram.getFile.mockResolvedValue({ file_id: 'large', file_path: localPath });

      await sut.handleMessage(photoMessage());

      expect(mocks.telegram.downloadFile).not.toHaveBeenCalled();
      expect(mocks.storage.copyFile).toHaveBeenCalledWith(
        localPath,
        expect.stringMatching(new RegExp(String.raw`/upload/${owner.id}/.+\.jpg$`)),
      );
      expect(mocks.storage.unlink).toHaveBeenCalledWith(localPath);
      expect(AlbumService.prototype.addAssets).toHaveBeenCalled();
    });

    it('should refuse a local file outside of the Bot API folder', async () => {
      mocks.telegram.getFile.mockResolvedValue({ file_id: 'large', file_path: '/etc/passwd' });

      await sut.handleMessage(photoMessage());

      expect(mocks.storage.copyFile).not.toHaveBeenCalled();
      expect(AssetMediaService.prototype.uploadAsset).not.toHaveBeenCalled();
    });

    it('should not save media when autosave is disabled', async () => {
      store[SystemMetadataKey.TelegramChats] = {
        [String(GROUP_ID)]: { albumId: album.id, ownerId: owner.id, autosave: false, sharedUserIds: [] },
      };

      await sut.handleMessage(photoMessage());

      expect(mocks.telegram.getFile).not.toHaveBeenCalled();
    });

    it('should explain when a file is too big for the bot API', async () => {
      mocks.telegram.getFile.mockRejectedValue(new TelegramApiError(400, 'Bad Request: file is too big'));

      await sut.handleMessage(photoMessage());

      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        GROUP_ID,
        TelegramMessages.saveFailed(
          'fichier trop volumineux pour le bot (20 Mo maximum avec l’API officielle, 2 Go avec un serveur Bot API local)',
        ),
        11,
        undefined,
      );
    });

    it('should share the album with linked members who post in the chat', async () => {
      await sut.handleMessage(
        message({ text: 'salut', from: { id: MEMBER_TELEGRAM_ID, is_bot: false, first_name: 'M' } }),
      );
      await sut.handleMessage(
        message({ text: 're', from: { id: MEMBER_TELEGRAM_ID, is_bot: false, first_name: 'M' } }),
      );

      expect(AlbumService.prototype.addUsers).toHaveBeenCalledTimes(1);
      expect(AlbumService.prototype.addUsers).toHaveBeenCalledWith(
        expect.objectContaining({ user: expect.objectContaining({ id: owner.id }) }),
        album.id,
        { albumUsers: [{ userId: member.id, role: AlbumUserRole.Editor }] },
      );
      expect(chatState()).toMatchObject({ sharedUserIds: [member.id] });
    });

    it('should share the album with linked members who join the chat', async () => {
      await sut.handleMessage(
        message({ new_chat_members: [{ id: MEMBER_TELEGRAM_ID, is_bot: false, first_name: 'M' }] }),
      );

      expect(AlbumService.prototype.addUsers).toHaveBeenCalledWith(expect.anything(), album.id, {
        albumUsers: [{ userId: member.id, role: AlbumUserRole.Editor }],
      });
    });
  });

  describe('/save', () => {
    it('should explain usage when not replying to a media', async () => {
      await sut.handleMessage(message({ text: '/save' }));

      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        GROUP_ID,
        TelegramMessages.saveUsage,
        10,
        undefined,
      );
    });

    it('should create the album for the first user and save the replied media', async () => {
      await sut.handleMessage(
        message({
          text: '/save',
          reply_to_message: photoMessage({ from: { id: MEMBER_TELEGRAM_ID, is_bot: false, first_name: 'M' } }),
        }),
      );

      expect(AlbumService.prototype.create).toHaveBeenCalledWith(
        expect.objectContaining({ user: expect.objectContaining({ id: owner.id }) }),
        { albumName: 'Vacances' },
      );
      expect(chatState()).toMatchObject({ ownerId: owner.id, autosave: false, sharedUserIds: [member.id] });
      expect(AlbumService.prototype.addAssets).toHaveBeenCalledWith(expect.anything(), album.id, { ids: ['asset-id'] });
      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        GROUP_ID,
        TelegramMessages.saved('Vacances'),
        10,
        undefined,
      );
    });

    it('should report a media that is already in the album', async () => {
      vitest
        .spyOn(AlbumService.prototype, 'addAssets')
        .mockResolvedValue([{ id: 'asset-id', success: false, error: 'duplicate' as any }]);

      await sut.handleMessage(message({ text: '/save', reply_to_message: photoMessage() }));

      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        GROUP_ID,
        TelegramMessages.alreadySaved('Vacances'),
        10,
        undefined,
      );
    });
  });

  describe('invitations', () => {
    const BOT = { id: 999, is_bot: true, first_name: 'Photon', username: 'photon_bot' };
    const admin = UserFactory.create({ isAdmin: true });
    const ADMIN_TELEGRAM_ID = 444;

    const startBot = async () => {
      store[SystemMetadataKey.SystemConfig] = {
        telegram: { enabled: true, botToken: 'token', apiUrl: '' },
        server: { externalDomain: 'https://photos.example.com' },
      };
      mocks.telegram.getMe.mockResolvedValue(BOT);
      mocks.telegram.getUpdates.mockReturnValue(new Promise(() => {}));
      await sut.onBootstrap();
    };

    afterEach(() => {
      sut.onShutdown();
    });

    beforeEach(async () => {
      (store[SystemMetadataKey.TelegramUsers] as Record<string, string>)[String(ADMIN_TELEGRAM_ID)] = admin.id;
      mocks.user.get.mockImplementation((id) =>
        Promise.resolve(({ [owner.id]: owner, [member.id]: member, [admin.id]: admin } as Record<string, any>)[id]),
      );
      await startBot();
    });

    const fromAdmin = { id: ADMIN_TELEGRAM_ID, is_bot: false, first_name: 'Admin' };
    const stranger = { id: STRANGER_TELEGRAM_ID, is_bot: false, first_name: 'X' };
    const strangerStart = () =>
      privateMessage({
        text: '/start',
        chat: { id: STRANGER_TELEGRAM_ID, type: 'private', first_name: 'X' },
        from: stranger,
      });

    it('should enable invitations when an Immich admin adds the bot to a group', async () => {
      await sut.handleMessage(message({ from: fromAdmin, new_chat_members: [BOT] }));

      expect(invitedChats()).toEqual({ [String(GROUP_ID)]: { invitedBy: admin.id, title: 'Vacances' } });
      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        GROUP_ID,
        TelegramMessages.invitationsEnabled('photon_bot'),
        10,
        undefined,
      );
    });

    it('should not enable invitations when the bot is added by someone else', async () => {
      await sut.handleMessage(message({ new_chat_members: [BOT] }));

      expect(invitedChats()).toBeUndefined();
      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        GROUP_ID,
        TelegramMessages.botAdded,
        10,
        undefined,
      );
    });

    it('should let only an Immich admin use /invite', async () => {
      await sut.handleMessage(message({ text: '/invite' }));
      expect(invitedChats()).toBeUndefined();

      await sut.handleMessage(message({ text: '/invite', from: fromAdmin }));
      expect(invitedChats()).toHaveProperty(String(GROUP_ID));

      await sut.handleMessage(message({ text: '/invite off', from: fromAdmin }));
      expect(invitedChats()).toEqual({});
    });

    it('should stop invitations when the bot leaves the group', async () => {
      store[SystemMetadataKey.TelegramInvitedChats] = {
        [String(GROUP_ID)]: { invitedBy: admin.id, title: 'Vacances' },
      };

      await sut.handleMessage(message({ left_chat_member: BOT }));

      expect(invitedChats()).toEqual({});
    });

    it('should give an invitation link to a member of an invited group', async () => {
      store[SystemMetadataKey.TelegramInvitedChats] = {
        [String(GROUP_ID)]: { invitedBy: admin.id, title: 'Vacances' },
      };
      mocks.telegram.getChatMember.mockResolvedValue({ status: 'member', user: stranger });

      await sut.handleMessage(strangerStart());

      expect(mocks.telegram.getChatMember).toHaveBeenCalledWith(
        expect.anything(),
        String(GROUP_ID),
        STRANGER_TELEGRAM_ID,
      );
      expect(store[SystemMetadataKey.TelegramInvitations]).toEqual({
        [String(STRANGER_TELEGRAM_ID)]: { chatId: String(GROUP_ID), expiresAt: expect.any(String) },
      });
      const link = 'https://photos.example.com/auth/login?autoLaunch=1';
      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        STRANGER_TELEGRAM_ID,
        TelegramMessages.invitationReady(link),
        10,
        [[{ text: TelegramMessages.openImmichButton, url: link }]],
      );
    });

    it('should refuse an invitation to someone who left the group', async () => {
      store[SystemMetadataKey.TelegramInvitedChats] = {
        [String(GROUP_ID)]: { invitedBy: admin.id, title: 'Vacances' },
      };
      mocks.telegram.getChatMember.mockResolvedValue({ status: 'left', user: stranger });

      await sut.handleMessage(strangerStart());

      expect(store[SystemMetadataKey.TelegramInvitations]).toBeUndefined();
      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        STRANGER_TELEGRAM_ID,
        TelegramMessages.accountNotLinked,
        10,
        undefined,
      );
    });
  });

  describe('/help', () => {
    it('should explain the commands in a group', async () => {
      await sut.handleMessage(message({ text: '/help' }));

      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        GROUP_ID,
        TelegramMessages.help,
        10,
        undefined,
      );
    });

    it('should explain the commands in a private chat, even to an unlinked user', async () => {
      await sut.handleMessage(
        privateMessage({
          text: '/help',
          chat: { id: STRANGER_TELEGRAM_ID, type: 'private', first_name: 'X' },
          from: { id: STRANGER_TELEGRAM_ID, is_bot: false, first_name: 'X' },
        }),
      );

      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        STRANGER_TELEGRAM_ID,
        TelegramMessages.help,
        10,
        undefined,
      );
    });

    it('should explain the commands on /start', async () => {
      await sut.handleMessage(privateMessage({ text: '/start' }));

      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        OWNER_TELEGRAM_ID,
        TelegramMessages.help,
        10,
        undefined,
      );
    });
  });

  describe('notifications', () => {
    const enabledConfig = {
      telegram: { enabled: true, botToken: 'token', apiUrl: '' },
      server: { externalDomain: 'https://photo.example.com' },
    };
    beforeEach(() => {
      store[SystemMetadataKey.SystemConfig] = enabledConfig;
      mocks.telegram.editMessageText.mockResolvedValue();
    });

    it('should forward an album update with links to the app and the web', async () => {
      await sut.onNotificationCreate({
        userId: owner.id,
        notification: albumNotification(NotificationType.AlbumUpdate),
      });

      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        { botToken: 'token', apiUrl: '' },
        OWNER_TELEGRAM_ID,
        TelegramMessages.albumUpdateNotification('Vacances'),
        undefined,
        [
          [{ text: TelegramMessages.openInAppButton, url: `https://my.immich.app/albums/${album.id}` }],
          [{ text: TelegramMessages.openOnWebButton, url: `https://photo.example.com/albums/${album.id}` }],
        ],
      );
    });

    it('should forward a generic notification with its title and description', async () => {
      await sut.onNotificationCreate({
        userId: owner.id,
        notification: {
          ...albumNotification(NotificationType.Custom),
          title: 'Hello',
          description: 'World',
          data: undefined,
        },
      });

      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        OWNER_TELEGRAM_ID,
        TelegramMessages.genericNotification('Hello', 'World'),
        undefined,
        expect.anything(),
      );
    });

    it('should not send anything to a user without a linked Telegram account', async () => {
      await sut.onNotificationCreate({
        userId: newUuid(),
        notification: albumNotification(NotificationType.AlbumUpdate),
      });

      expect(mocks.telegram.sendMessage).not.toHaveBeenCalled();
    });

    it('should not send anything when the bot is disabled', async () => {
      store[SystemMetadataKey.SystemConfig] = { telegram: { enabled: false, botToken: '', apiUrl: '' } };

      await sut.onNotificationCreate({
        userId: owner.id,
        notification: albumNotification(NotificationType.AlbumUpdate),
      });

      expect(mocks.telegram.sendMessage).not.toHaveBeenCalled();
    });

    it('should not throw when Telegram refuses the message', async () => {
      mocks.telegram.sendMessage.mockRejectedValue(new TelegramApiError(403, 'Forbidden: bot was blocked by the user'));

      await expect(
        sut.onNotificationCreate({ userId: owner.id, notification: albumNotification(NotificationType.AlbumUpdate) }),
      ).resolves.toBeUndefined();
    });

    it('should turn all notifications off and back on with /notif off and /notif on', async () => {
      await sut.handleMessage(privateMessage({ text: '/notif off' }));
      expect(notificationSettings()).toEqual({ enabled: false, disabledChannels: [] });

      await sut.onNotificationCreate({
        userId: owner.id,
        notification: albumNotification(NotificationType.AlbumUpdate),
      });
      expect(mocks.telegram.sendMessage).toHaveBeenCalledTimes(1);

      await sut.handleMessage(privateMessage({ text: '/notif on' }));
      expect(notificationSettings()).toEqual({ enabled: true, disabledChannels: [] });
    });

    it('should list the channels without the admin-only ones for a regular user', async () => {
      await sut.handleMessage(privateMessage({ text: '/notif' }));

      const buttons = mocks.telegram.sendMessage.mock.calls[0][4]!;
      expect(buttons.flat().map(({ callback_data }) => callback_data)).toEqual([
        `notif:${TelegramNotificationChannel.AlbumInvite}`,
        `notif:${TelegramNotificationChannel.AlbumUpdate}`,
        `notif:${TelegramNotificationChannel.Messages}`,
        'notif:off',
      ]);
    });

    it('should toggle a channel from its button and skip notifications of that channel', async () => {
      await sut.handleCallbackQuery(callback(`notif:${TelegramNotificationChannel.AlbumUpdate}`));

      expect(notificationSettings()).toEqual({
        enabled: true,
        disabledChannels: [TelegramNotificationChannel.AlbumUpdate],
      });
      expect(mocks.telegram.editMessageText).toHaveBeenCalledWith(
        expect.anything(),
        OWNER_TELEGRAM_ID,
        99,
        TelegramMessages.notificationSettings(true),
        expect.arrayContaining([
          [
            {
              text: `❌ ${TelegramMessages.notificationChannels[TelegramNotificationChannel.AlbumUpdate]}`,
              callback_data: `notif:${TelegramNotificationChannel.AlbumUpdate}`,
            },
          ],
        ]),
      );

      await sut.onNotificationCreate({
        userId: owner.id,
        notification: albumNotification(NotificationType.AlbumUpdate),
      });
      expect(mocks.telegram.sendMessage).not.toHaveBeenCalled();

      await sut.onNotificationCreate({
        userId: owner.id,
        notification: albumNotification(NotificationType.AlbumInvite),
      });
      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        OWNER_TELEGRAM_ID,
        TelegramMessages.albumInviteNotification('Vacances'),
        undefined,
        expect.anything(),
      );
    });

    it('should not let a regular user toggle an admin-only channel', async () => {
      await sut.handleCallbackQuery(callback(`notif:${TelegramNotificationChannel.Jobs}`));

      expect(notificationSettings()).toBeUndefined();
    });

    it('should point to the private chat when /notif is sent in a group', async () => {
      await sut.handleMessage(message({ text: '/notif' }));

      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        GROUP_ID,
        TelegramMessages.notificationPrivateOnly,
        10,
        undefined,
      );
    });
  });

  describe('private chat', () => {
    const uuid = '0123abcd-0000-4000-8000-000000000000';
    const pendingId = '0123abcd';
    const vacances = { id: newUuid(), albumName: 'Vacances été 2025' };
    const noel = { id: newUuid(), albumName: 'Noël' };
    const viewerOnly = { id: newUuid(), albumName: 'Vacances des voisins' };

    beforeEach(() => {
      mocks.crypto.randomUUID.mockReturnValue(uuid);
      mocks.telegram.setMessageReaction.mockResolvedValue();
      mocks.telegram.answerCallbackQuery.mockResolvedValue();
      mocks.telegram.editMessageText.mockResolvedValue();
      mocks.album.getAll.mockResolvedValue([
        { ...vacances, albumUsers: [{ user: { id: owner.id }, role: AlbumUserRole.Owner }] },
        { ...noel, albumUsers: [{ user: { id: owner.id }, role: AlbumUserRole.Editor }] },
        { ...viewerOnly, albumUsers: [{ user: { id: owner.id }, role: AlbumUserRole.Viewer }] },
      ] as any);
    });

    it('should refuse a user whose Telegram account is not linked', async () => {
      await sut.handleMessage(privatePhoto({ from: { id: STRANGER_TELEGRAM_ID, is_bot: false, first_name: 'X' } }));

      expect(AssetMediaService.prototype.uploadAsset).not.toHaveBeenCalled();
      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        OWNER_TELEGRAM_ID,
        TelegramMessages.accountNotLinked,
        20,
        undefined,
      );
    });

    it('should add a media to the sender library and react', async () => {
      await sut.handleMessage(privatePhoto());

      expect(AssetMediaService.prototype.uploadAsset).toHaveBeenCalledWith(
        expect.objectContaining({ user: expect.objectContaining({ id: owner.id }) }),
        expect.anything(),
        expect.anything(),
      );
      expect(AlbumService.prototype.addAssets).not.toHaveBeenCalled();
      expect(mocks.telegram.setMessageReaction).toHaveBeenCalledWith(expect.anything(), OWNER_TELEGRAM_ID, 20, '👍');
    });

    it('should not add a media to a group autosave album', async () => {
      store[SystemMetadataKey.TelegramChats] = {
        [String(OWNER_TELEGRAM_ID)]: { albumId: album.id, ownerId: owner.id, autosave: true, sharedUserIds: [] },
      };

      await sut.handleMessage(privatePhoto());

      expect(AlbumService.prototype.addAssets).not.toHaveBeenCalled();
    });

    it('should add a media captioned with /in to the matching album, ignoring case and accents', async () => {
      await sut.handleMessage(privatePhoto({ caption: '/in vacances ETE 2025' }));

      expect(AlbumService.prototype.addAssets).toHaveBeenCalledWith(expect.anything(), vacances.id, {
        ids: ['asset-id'],
      });
    });

    it('should apply the caption of a media group to every media of the group', async () => {
      await sut.handleMessage(privatePhoto({ caption: '/in Noël', media_group_id: 'group-1' }));
      await sut.handleMessage(privatePhoto({ message_id: 21, media_group_id: 'group-1' }));
      await sut.handleMessage(privatePhoto({ message_id: 22 }));

      expect(AlbumService.prototype.addAssets).toHaveBeenCalledTimes(2);
      expect(AlbumService.prototype.addAssets).toHaveBeenNthCalledWith(2, expect.anything(), noel.id, {
        ids: ['asset-id'],
      });
    });

    it('should send the following media to the album given in a /in message', async () => {
      await sut.handleMessage(privateMessage({ text: '/in Noël' }));
      await sut.handleMessage(privatePhoto());

      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        OWNER_TELEGRAM_ID,
        TelegramMessages.targetAlbum('Noël'),
        10,
        undefined,
      );
      expect(AlbumService.prototype.addAssets).toHaveBeenCalledWith(expect.anything(), noel.id, { ids: ['asset-id'] });
    });

    it('should go back to the library only with /in alone', async () => {
      await sut.handleMessage(privateMessage({ text: '/in Noël' }));
      await sut.handleMessage(privateMessage({ text: '/in' }));
      await sut.handleMessage(privatePhoto());

      expect(AlbumService.prototype.addAssets).not.toHaveBeenCalled();
    });

    it('should add a replied media to the album', async () => {
      await sut.handleMessage(privateMessage({ text: '/in Noël', reply_to_message: privatePhoto() }));

      expect(AlbumService.prototype.addAssets).toHaveBeenCalledWith(expect.anything(), noel.id, { ids: ['asset-id'] });
    });

    it('should suggest similar writable albums and album creation when the album does not exist', async () => {
      await sut.handleMessage(privateMessage({ text: '/in Vacances' }));

      expect(mocks.telegram.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        OWNER_TELEGRAM_ID,
        TelegramMessages.albumNotFound('Vacances'),
        10,
        [
          [{ text: '📁 Vacances été 2025', callback_data: `in:${pendingId}:0` }],
          [{ text: TelegramMessages.createAlbumButton('Vacances'), callback_data: `in:${pendingId}:create` }],
          [{ text: TelegramMessages.libraryOnlyButton, callback_data: `in:${pendingId}:library` }],
        ],
      );
    });

    it('should add the kept picture when the media sent again was merged into it', async () => {
      const keeperId = newUuid();
      vitest
        .spyOn(AssetMediaService.prototype, 'uploadAsset')
        .mockResolvedValue({ id: 'asset-id', status: AssetMediaStatus.DUPLICATE });
      mocks.asset.getMetadataByKey.mockResolvedValue({ value: { mergedInto: keeperId } } as any);
      mocks.asset.getById.mockResolvedValue({ id: keeperId, ownerId: owner.id, deletedAt: null } as any);
      mocks.album.getAll.mockResolvedValue([
        { ...album, albumUsers: [{ user: owner, role: AlbumUserRole.Owner }] },
      ] as any);

      await sut.handleMessage(privatePhoto({ caption: '/in Vacances' }));

      expect(AlbumService.prototype.addAssets).toHaveBeenCalledWith(expect.anything(), album.id, { ids: [keeperId] });
      expect(mocks.trash.restoreAll).not.toHaveBeenCalled();
    });

    it('should restore the media sent again when the kept picture belongs to someone else', async () => {
      const keeperId = newUuid();
      vitest
        .spyOn(AssetMediaService.prototype, 'uploadAsset')
        .mockResolvedValue({ id: 'asset-id', status: AssetMediaStatus.DUPLICATE });
      mocks.asset.getMetadataByKey.mockResolvedValue({ value: { mergedInto: keeperId } } as any);
      mocks.asset.getById.mockResolvedValue({ id: keeperId, ownerId: member.id, deletedAt: null } as any);
      mocks.trash.restoreAll.mockResolvedValue(1);

      await sut.handleMessage(privatePhoto());

      expect(mocks.trash.restoreAll).toHaveBeenCalledWith(['asset-id']);
    });

    it('should add waiting media to the chosen album', async () => {
      await sut.handleMessage(privateMessage({ text: '/in Vacances' }));
      await sut.handleMessage(privatePhoto());
      expect(AlbumService.prototype.addAssets).not.toHaveBeenCalled();

      await sut.handleCallbackQuery(callback(`in:${pendingId}:0`));
      expect(AlbumService.prototype.addAssets).toHaveBeenCalledWith(expect.anything(), vacances.id, {
        ids: ['asset-id'],
      });
      expect(mocks.telegram.editMessageText).toHaveBeenCalledWith(
        expect.anything(),
        OWNER_TELEGRAM_ID,
        99,
        TelegramMessages.addedToAlbum('Vacances été 2025', 1),
      );

      await sut.handleMessage(privatePhoto({ message_id: 21 }));
      expect(AlbumService.prototype.addAssets).toHaveBeenCalledTimes(2);
    });

    it('should create the album with the waiting media', async () => {
      vitest
        .spyOn(AlbumService.prototype, 'create')
        .mockResolvedValue({ id: 'new-album', albumName: 'Vacances' } as any);

      await sut.handleMessage(privatePhoto({ caption: '/in Vacances' }));
      await sut.handleCallbackQuery(callback(`in:${pendingId}:create`));

      expect(AlbumService.prototype.create).toHaveBeenCalledWith(
        expect.objectContaining({ user: expect.objectContaining({ id: owner.id }) }),
        { albumName: 'Vacances', assetIds: ['asset-id'] },
      );
      expect(mocks.telegram.editMessageText).toHaveBeenCalledWith(
        expect.anything(),
        OWNER_TELEGRAM_ID,
        99,
        TelegramMessages.albumCreated('Vacances', 1),
      );
    });

    it('should keep the media in the library only', async () => {
      await sut.handleMessage(privatePhoto({ caption: '/in Vacances' }));
      await sut.handleCallbackQuery(callback(`in:${pendingId}:library`));

      expect(AlbumService.prototype.addAssets).not.toHaveBeenCalled();
      expect(AlbumService.prototype.create).not.toHaveBeenCalled();
    });

    it('should refuse an unknown or already used choice', async () => {
      await sut.handleCallbackQuery(callback('in:unknown:0'));

      expect(mocks.telegram.answerCallbackQuery).toHaveBeenCalledWith(
        expect.anything(),
        'callback-id',
        TelegramMessages.choiceExpired,
      );
    });
  });

  describe(albumNameSimilarity.name, () => {
    it('should rank close names above unrelated ones', () => {
      expect(albumNameSimilarity('vacances', 'Vacances été 2025')).toBeGreaterThan(0.8);
      expect(albumNameSimilarity('vacance', 'Vacances')).toBeGreaterThan(0.8);
      expect(albumNameSimilarity('noel 2024', 'Noël')).toBeGreaterThan(0.8);
      expect(albumNameSimilarity('anniversaire', 'Noël')).toBeLessThan(0.4);
    });
  });
});
