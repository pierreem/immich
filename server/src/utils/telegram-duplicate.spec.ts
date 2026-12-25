import { describe, expect, it } from 'vitest';
import { AssetVisibility } from 'src/enum.js';
import { TelegramMergeAsset, chooseTelegramMerge, isSamePicture } from 'src/utils/telegram-duplicate.js';

const picture = (offset = 0, change?: (values: Float32Array) => void) => {
  const values = Float32Array.from({ length: 128 * 96 }, (_, i) => ((i * 7) % 200) + offset);
  change?.(values);
  return { values, width: 128, height: 96 };
};

const asset = (overrides: Partial<TelegramMergeAsset> = {}): TelegramMergeAsset => ({
  id: 'id',
  ownerId: 'owner',
  duration: null,
  width: 4000,
  height: 3000,
  visibility: AssetVisibility.Timeline,
  isEdited: false,
  isExternal: false,
  livePhotoVideoId: null,
  isInSharedLink: false,
  albums: [],
  ...overrides,
});
const telegram = (overrides: Partial<TelegramMergeAsset> = {}) =>
  asset({ id: 'telegram', width: 1280, height: 960, ...overrides });
const shared = [{ id: 'album', members: [{ userId: 'owner' }, { userId: 'member' }] }];

describe('isSamePicture', () => {
  it('should accept a recompressed copy', () => {
    expect(isSamePicture(picture(), picture(1.5))).toBe(true);
  });

  it('should refuse a picture where only a small area changed', () => {
    const moved = picture(0, (values) => {
      for (let y = 0; y < 12; y++) {
        for (let x = 0; x < 16; x++) {
          values[y * 128 + x] += 20;
        }
      }
    });
    expect(isSamePicture(picture(), moved)).toBe(false);
  });

  it('should refuse another aspect ratio', () => {
    expect(isSamePicture(picture(), { ...picture(), height: 72 })).toBe(false);
  });
});

describe('chooseTelegramMerge', () => {
  it('should keep the larger picture of the same user', () => {
    expect(chooseTelegramMerge(telegram(), asset())).toMatchObject({ keep: { id: 'id' }, remove: { id: 'telegram' } });
    expect(chooseTelegramMerge(telegram(), asset({ width: 640, height: 480 }))).toMatchObject({
      keep: { id: 'telegram' },
      remove: { id: 'id' },
    });
  });

  it('should prefer the personal picture at equal size', () => {
    expect(chooseTelegramMerge(telegram({ width: 4000, height: 3000 }), asset())).toMatchObject({ keep: { id: 'id' } });
  });

  it('should keep the better picture of an album member', () => {
    expect(chooseTelegramMerge(telegram({ albums: shared }), asset({ ownerId: 'member' }))).toMatchObject({
      keep: { id: 'id' },
      remove: { id: 'telegram' },
    });
  });

  it.each([
    ['the owner is not in the album', telegram({ albums: shared }), asset({ ownerId: 'stranger' })],
    ['the Telegram picture is in no album', telegram(), asset({ ownerId: 'member' })],
    [
      'the Telegram picture is in a shared link',
      telegram({ albums: shared, isInSharedLink: true }),
      asset({ ownerId: 'member' }),
    ],
    [
      'the picture is archived',
      telegram({ albums: shared }),
      asset({ ownerId: 'member', visibility: AssetVisibility.Archive }),
    ],
    [
      'the picture of the other user is smaller',
      telegram({ albums: shared }),
      asset({ ownerId: 'member', width: 640, height: 480 }),
    ],
    ['a live photo would be removed', telegram(), asset({ width: 640, height: 480, livePhotoVideoId: 'video' })],
  ])('should not merge when %s', (_, telegramAsset, personalAsset) => {
    expect(chooseTelegramMerge(telegramAsset, personalAsset)).toBeUndefined();
  });
});
