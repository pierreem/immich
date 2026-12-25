import { AssetVisibility } from 'src/enum.js';
import type { Luminance } from 'src/repositories/media.repository.js';

export const LUMINANCE_SIZE = 128;
const BLOCKS_PER_SIDE = 8;
const MAX_MEAN_DIFFERENCE = 2.5;
const MAX_BLOCK_DIFFERENCE = 4;
const MAX_DURATION_DIFFERENCE_MS = 1000;
const MIN_PIXEL_GAIN = 1.05;

export type TelegramMergeAsset = {
  id: string;
  ownerId: string;
  duration: number | null;
  width: number | null;
  height: number | null;
  visibility: AssetVisibility;
  isEdited: boolean;
  isExternal: boolean;
  livePhotoVideoId: string | null;
  isInSharedLink: boolean;
  albums: Array<{ id: string; members: Array<{ userId: string }> }>;
};

export const isSamePicture = (a: Luminance, b: Luminance): boolean => {
  if (Math.abs(a.width - b.width) > 1 || Math.abs(a.height - b.height) > 1) {
    return false;
  }

  const width = Math.min(a.width, b.width);
  const height = Math.min(a.height, b.height);
  const sums = Array.from({ length: BLOCKS_PER_SIDE ** 2 }, () => 0);
  const counts = Array.from({ length: BLOCKS_PER_SIDE ** 2 }, () => 0);
  let total = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const difference = Math.abs(a.values[y * a.width + x] - b.values[y * b.width + x]);
      const block =
        Math.floor((y * BLOCKS_PER_SIDE) / height) * BLOCKS_PER_SIDE + Math.floor((x * BLOCKS_PER_SIDE) / width);
      total += difference;
      sums[block] += difference;
      counts[block]++;
    }
  }

  return (
    total / (width * height) <= MAX_MEAN_DIFFERENCE &&
    sums.every((sum, i) => counts[i] === 0 || sum / counts[i] <= MAX_BLOCK_DIFFERENCE)
  );
};

export const hasSameDuration = (a: TelegramMergeAsset, b: TelegramMergeAsset) =>
  Math.abs((a.duration ?? 0) - (b.duration ?? 0)) <= MAX_DURATION_DIFFERENCE_MS;

export const getPixelCount = ({ width, height }: { width: number | null; height: number | null }) =>
  (width ?? 0) * (height ?? 0);

export const chooseTelegramMerge = <T extends TelegramMergeAsset>(
  telegram: T,
  personal: T,
): { keep: T; remove: T } | undefined => {
  if (!getPixelCount(telegram) || !getPixelCount(personal)) {
    return;
  }

  const isTelegramBetter = getPixelCount(telegram) > getPixelCount(personal) * MIN_PIXEL_GAIN;
  if (telegram.ownerId !== personal.ownerId) {
    const isSharedWithOwner =
      telegram.albums.length > 0 &&
      telegram.albums.every(({ members }) => members.some(({ userId }) => userId === personal.ownerId));
    if (
      isTelegramBetter ||
      !isSharedWithOwner ||
      telegram.isInSharedLink ||
      personal.visibility !== AssetVisibility.Timeline
    ) {
      return;
    }
  }

  const [keep, remove] = isTelegramBetter ? [telegram, personal] : [personal, telegram];
  if (remove.isExternal || remove.isEdited || remove.livePhotoVideoId) {
    return;
  }

  return { keep, remove };
};
