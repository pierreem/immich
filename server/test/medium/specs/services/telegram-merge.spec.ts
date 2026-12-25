import { Kysely } from 'kysely';
import { AlbumUserRole, AssetFileType, AssetMetadataKey, AssetStatus, JobStatus } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { ActivityRepository } from 'src/repositories/activity.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { DuplicateRepository } from 'src/repositories/duplicate.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { ResourceRepository } from 'src/repositories/resource.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SharedLinkAssetRepository } from 'src/repositories/shared-link-asset.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { DuplicateService } from 'src/services/duplicate.service.js';
import { clearConfigCache } from 'src/utils/config.js';
import { MediumTestContext, newMediumService } from 'test/medium.factory.js';
import { newEmbedding } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let database: Kysely<DB>;

const setup = () => {
  const { sut, ctx } = newMediumService(DuplicateService, {
    database,
    real: [
      AccessRepository,
      ActivityRepository,
      AlbumRepository,
      AssetJobRepository,
      AssetRepository,
      ConfigRepository,
      CryptoRepository,
      DatabaseRepository,
      DuplicateRepository,
      SearchRepository,
      SharedLinkAssetRepository,
      SystemMetadataRepository,
      UserRepository,
    ],
    mock: [ResourceRepository, EventRepository, JobRepository, LoggingRepository, MediaRepository, WebsocketRepository],
  });
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  ctx.getMock(JobRepository).queueAll.mockResolvedValue();
  ctx.getMock(WebsocketRepository).clientSend.mockReturnValue();
  ctx.getMock(MediaRepository).getLuminance.mockResolvedValue({
    values: new Float32Array(128 * 96),
    width: 128,
    height: 96,
  });
  return { sut, ctx };
};

const newPicture = async (
  ctx: MediumTestContext,
  dto: { ownerId: string; width: number; height: number; embedding: string; telegram?: boolean },
) => {
  const { ownerId, width, height, embedding, telegram } = dto;
  const { asset } = await ctx.newAsset({ ownerId, width, height });
  await ctx.newExif({ assetId: asset.id, fileSizeInByte: 1000 });
  await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: `/preview/${asset.id}.jpg` });
  await ctx.get(SearchRepository).upsert(asset.id, embedding);
  if (telegram) {
    await ctx.get(AssetRepository).upsertMetadata(asset.id, [{ key: AssetMetadataKey.Telegram, value: {} }]);
  }
  return asset;
};

const getAlbumAssetIds = async (ctx: MediumTestContext, albumId: string) => {
  const rows = await ctx.database
    .selectFrom('album_asset')
    .innerJoin('asset', 'asset.id', 'album_asset.assetId')
    .select('asset.id')
    .where('albumId', '=', albumId)
    .where('asset.deletedAt', 'is', null)
    .execute();
  return rows.map(({ id }) => id);
};

const getStatus = async (ctx: MediumTestContext, id: string) => {
  const { status } = await ctx.database
    .selectFrom('asset')
    .select('status')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  return status;
};

const small = { width: 1280, height: 960 };
const large = { width: 4000, height: 3000 };

beforeAll(async () => {
  database = await getKyselyDB();
});

beforeEach(() => clearConfigCache());

const newGroup = async (ctx: MediumTestContext, embedding: string) => {
  const { user: owner } = await ctx.newUser();
  const { user: member } = await ctx.newUser();
  const telegram = await newPicture(ctx, { ownerId: owner.id, ...small, embedding, telegram: true });
  const { album } = await ctx.newAlbum({ ownerId: owner.id, albumThumbnailAssetId: telegram.id }, [telegram.id]);
  await ctx.newAlbumUser({ albumId: album.id, userId: member.id, role: AlbumUserRole.Editor });
  return { owner, member, telegram, album };
};

describe('merging Telegram copies', () => {
  it.each(['telegram', 'personal'])('should keep the original of a member in the album (%s job)', async (job) => {
    const { sut, ctx } = setup();
    const embedding = newEmbedding();
    const { member, telegram, album } = await newGroup(ctx, embedding);
    const personal = await newPicture(ctx, { ownerId: member.id, ...large, embedding });
    await ctx.get(ActivityRepository).create({
      albumId: album.id,
      assetId: telegram.id,
      userId: member.id,
      comment: 'Belle photo',
    });

    await expect(sut.handleSearchDuplicates({ id: job === 'telegram' ? telegram.id : personal.id })).resolves.toBe(
      JobStatus.Success,
    );

    await expect(getAlbumAssetIds(ctx, album.id)).resolves.toEqual([personal.id]);
    await expect(getStatus(ctx, telegram.id)).resolves.toBe(AssetStatus.Trashed);
    await expect(getStatus(ctx, personal.id)).resolves.toBe(AssetStatus.Active);
    await expect(ctx.get(ActivityRepository).search({ albumId: album.id, assetId: personal.id })).resolves.toHaveLength(
      1,
    );
    await expect(
      ctx.get(AssetRepository).getMetadataByKey(telegram.id, AssetMetadataKey.Telegram),
    ).resolves.toMatchObject({ value: { mergedInto: personal.id } });
    const { albumThumbnailAssetId } = await ctx.database
      .selectFrom('album')
      .select('albumThumbnailAssetId')
      .where('id', '=', album.id)
      .executeTakeFirstOrThrow();
    expect(albumThumbnailAssetId).toBe(personal.id);
  });

  it('should not touch the picture of someone outside the album', async () => {
    const { sut, ctx } = setup();
    const embedding = newEmbedding();
    const { telegram, album } = await newGroup(ctx, embedding);
    const { user: stranger } = await ctx.newUser();
    const personal = await newPicture(ctx, { ownerId: stranger.id, ...large, embedding });

    await sut.handleSearchDuplicates({ id: personal.id });
    await sut.handleSearchDuplicates({ id: telegram.id });

    await expect(getAlbumAssetIds(ctx, album.id)).resolves.toEqual([telegram.id]);
    await expect(getStatus(ctx, personal.id)).resolves.toBe(AssetStatus.Active);
  });

  it('should keep both when the pictures differ', async () => {
    const { sut, ctx } = setup();
    const embedding = newEmbedding();
    const { owner, telegram, album } = await newGroup(ctx, embedding);
    const personal = await newPicture(ctx, { ownerId: owner.id, ...large, embedding });
    ctx.getMock(MediaRepository).getLuminance.mockImplementation((path) =>
      Promise.resolve({
        values: new Float32Array(128 * 96).fill(path.includes(telegram.id) ? 0 : 30),
        width: 128,
        height: 96,
      }),
    );

    await sut.handleSearchDuplicates({ id: personal.id });

    await expect(getAlbumAssetIds(ctx, album.id)).resolves.toEqual([telegram.id]);
    await expect(getStatus(ctx, personal.id)).resolves.toBe(AssetStatus.Active);
  });

  it('should keep the Telegram file when it is better than the own copy', async () => {
    const { sut, ctx } = setup();
    const embedding = newEmbedding();
    const { user } = await ctx.newUser();
    const telegram = await newPicture(ctx, { ownerId: user.id, ...large, embedding, telegram: true });
    const personal = await newPicture(ctx, { ownerId: user.id, ...small, embedding });
    const { album } = await ctx.newAlbum({ ownerId: user.id }, [personal.id]);

    await sut.handleSearchDuplicates({ id: personal.id });

    await expect(getAlbumAssetIds(ctx, album.id)).resolves.toEqual([telegram.id]);
    await expect(getStatus(ctx, personal.id)).resolves.toBe(AssetStatus.Trashed);
  });
});
