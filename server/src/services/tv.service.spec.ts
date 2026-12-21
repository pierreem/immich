import { BadRequestException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { AssetFileType, CacheControl, Permission, SystemMetadataKey, TvPairingStatus } from 'src/enum.js';
import { TV_PERMISSIONS, TV_PHOTO_LIMIT, TvService } from 'src/services/tv.service.js';
import type { TvDevice } from 'src/types.js';
import { ImmichFileResponse } from 'src/utils/file.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, expectResourceEvents, newTestService } from 'test/utils.js';

const TOKEN = 'tv-token';
const DEVICE_ID = newUuid();
const ALBUM_ID = newUuid();
const API_KEY_ID = newUuid();
const hash = (value: string) => createHash('sha256').update(value).digest();

describe(TvService.name, () => {
  let sut: TvService;
  let mocks: ServiceMocks;
  let devices: Record<string, TvDevice>;

  const auth = AuthFactory.create();
  const device: TvDevice = {
    userId: auth.user.id,
    albumId: ALBUM_ID,
    name: 'Salon',
    tokenHash: hash(TOKEN).toString('hex'),
    apiKeyId: API_KEY_ID,
    createdAt: '2026-12-21T10:00:00.000Z',
  };

  const allowAlbum = (...ids: string[]) => mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(ids));
  const connectTv = () => {
    devices = { [DEVICE_ID]: device };
    mocks.user.get.mockResolvedValue(UserFactory.create({ id: auth.user.id }) as any);
  };

  beforeEach(() => {
    ({ sut, mocks } = newTestService(TvService));
    devices = {};
    mocks.crypto.hashSha256.mockImplementation((value) => hash(value));
    mocks.crypto.randomBytesAsText.mockReturnValue(TOKEN);
    mocks.crypto.randomUUID.mockReturnValue(DEVICE_ID);
    mocks.systemMetadata.get.mockImplementation(() => Promise.resolve({ ...devices } as any));
    mocks.systemMetadata.set.mockImplementation((_, value) => {
      devices = value as Record<string, TvDevice>;
      return Promise.resolve();
    });
    mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
    mocks.apiKey.create.mockResolvedValue({ id: API_KEY_ID } as any);
    mocks.apiKey.delete.mockResolvedValue();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('pairing', () => {
    it('should connect the TV that shows the code to the album', async () => {
      allowAlbum(ALBUM_ID);
      const { code, token } = sut.startPairing({ name: 'Salon' });
      expect(code).toMatch(/^[A-HJKMNP-Z2-9]{6}$/);
      await expect(sut.getPairingStatus(token)).resolves.toEqual({ status: TvPairingStatus.Waiting });

      const spacedCode = `${code.slice(0, 3)} ${code.slice(3)}`.toLowerCase();
      await expect(sut.connectDevice(auth, { code: spacedCode, albumId: ALBUM_ID })).resolves.toMatchObject({
        id: DEVICE_ID,
        name: 'Salon',
        albumId: ALBUM_ID,
      });

      await expect(sut.getPairingStatus(token)).resolves.toEqual({ status: TvPairingStatus.Connected });
      expect(JSON.stringify(devices)).not.toContain(TOKEN);
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.TvDevices, expect.anything());
      expectResourceEvents(
        mocks,
        { userIds: [auth.user.id], changed: ['/tv/devices'] },
        { userIds: [auth.user.id], changed: ['/api-keys'] },
      );
    });

    it('should turn the token of the TV into a read-only API key', async () => {
      allowAlbum(ALBUM_ID);
      const { code } = sut.startPairing({ name: 'Salon' });
      expect(mocks.apiKey.create).not.toHaveBeenCalled();

      await sut.connectDevice(auth, { code, albumId: ALBUM_ID });

      expect(mocks.apiKey.create).toHaveBeenCalledWith({
        key: hash(TOKEN),
        name: 'TV: Salon',
        userId: auth.user.id,
        permissions: TV_PERMISSIONS,
      });
      expect(TV_PERMISSIONS.filter((permission) => /create|update|delete|all/i.test(permission))).toEqual([]);
    });

    it('should not give the TV more than the API key that connects it', async () => {
      allowAlbum(ALBUM_ID);
      const { code } = sut.startPairing({ name: 'Salon' });
      const limited = AuthFactory.from()
        .apiKey({ permissions: [Permission.AlbumRead] })
        .build();
      await expect(sut.connectDevice(limited, { code, albumId: ALBUM_ID })).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.apiKey.create).not.toHaveBeenCalled();
    });

    it('should refuse a code twice', async () => {
      allowAlbum(ALBUM_ID);
      const { code } = sut.startPairing({ name: 'Salon' });
      await sut.connectDevice(auth, { code, albumId: ALBUM_ID });
      await expect(sut.connectDevice(auth, { code, albumId: ALBUM_ID })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('should refuse an expired code', async () => {
      allowAlbum(ALBUM_ID);
      vi.useFakeTimers();
      const { code, token } = sut.startPairing({ name: 'Salon' });
      vi.advanceTimersByTime(16 * 60 * 1000);
      await expect(sut.connectDevice(auth, { code, albumId: ALBUM_ID })).rejects.toBeInstanceOf(BadRequestException);
      await expect(sut.getPairingStatus(token)).resolves.toEqual({ status: TvPairingStatus.Expired });
    });

    it('should refuse an album the user cannot see', async () => {
      allowAlbum();
      const { code } = sut.startPairing({ name: 'Salon' });
      await expect(sut.connectDevice(auth, { code, albumId: ALBUM_ID })).rejects.toBeInstanceOf(BadRequestException);
      expect(devices).toEqual({});
    });
  });

  describe('devices', () => {
    beforeEach(connectTv);

    it('should only list the TVs of the user', async () => {
      devices[newUuid()] = { ...device, userId: newUuid() };
      await expect(sut.getDevices(auth)).resolves.toEqual([expect.objectContaining({ id: DEVICE_ID, name: 'Salon' })]);
    });

    it('should never return the token hash', async () => {
      const [result] = await sut.getDevices(auth);
      expect(result).not.toHaveProperty('tokenHash');
    });

    it('should change the album', async () => {
      const albumId = newUuid();
      allowAlbum(albumId);
      await expect(sut.updateDevice(auth, DEVICE_ID, { albumId })).resolves.toMatchObject({ albumId, name: 'Salon' });
    });

    it("should not touch another user's TV", async () => {
      const other = AuthFactory.create();
      await expect(sut.updateDevice(other, DEVICE_ID, { name: 'Mine' })).rejects.toBeInstanceOf(NotFoundException);
      await expect(sut.disconnectDevice(other, DEVICE_ID)).rejects.toBeInstanceOf(NotFoundException);
      expect(devices).toEqual({ [DEVICE_ID]: device });
    });

    it('should lock out a disconnected TV', async () => {
      await sut.disconnectDevice(auth, DEVICE_ID);
      expect(mocks.apiKey.delete).toHaveBeenCalledWith(auth.user.id, API_KEY_ID);
      await expect(sut.getPhotos(TOKEN)).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('photos', () => {
    beforeEach(connectTv);

    it.each([undefined, '', 'wrong'])('should refuse the token %s', async (token) => {
      await expect(sut.getPhotos(token)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(sut.getPhoto(token, newUuid())).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('should refuse the TV of a deleted user', async () => {
      mocks.user.get.mockResolvedValue(undefined);
      await expect(sut.getPhotos(TOKEN)).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('should return a stable selection of a large album', async () => {
      allowAlbum(ALBUM_ID);
      const items = Array.from({ length: TV_PHOTO_LIMIT + 50 }, () => AssetFactory.create());
      mocks.search.searchMetadata.mockResolvedValue({ items, hasNextPage: false } as any);

      const first = await sut.getPhotos(TOKEN);
      const second = await sut.getPhotos(TOKEN);
      expect(first.photos).toHaveLength(TV_PHOTO_LIMIT);
      expect(second).toEqual(first);
      expect(devices[DEVICE_ID].lastSeenAt).toBeDefined();
    });

    it('should return no photos once the user lost access to the album', async () => {
      allowAlbum();
      await expect(sut.getPhotos(TOKEN)).resolves.toEqual({ photos: [] });
    });

    it('should serve the preview of a photo of the album', async () => {
      const asset = AssetFactory.create();
      allowAlbum(ALBUM_ID);
      mocks.album.getAssetIds.mockResolvedValue(new Set([asset.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForThumbnail.mockResolvedValue({ ...asset, path: '/data/thumbs/preview.jpeg' });

      await expect(sut.getPhoto(TOKEN, asset.id)).resolves.toEqual(
        new ImmichFileResponse({
          path: '/data/thumbs/preview.jpeg',
          contentType: 'image/jpeg',
          cacheControl: CacheControl.PrivateWithCache,
        }),
      );
      expect(mocks.asset.getForThumbnail).toHaveBeenCalledWith(asset.id, AssetFileType.Preview, true);
    });

    it('should refuse a photo outside the album', async () => {
      allowAlbum(ALBUM_ID);
      mocks.album.getAssetIds.mockResolvedValue(new Set());
      await expect(sut.getPhoto(TOKEN, newUuid())).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
