import { createZodDto } from '@immich/nestjs-standard-schema/zod';
import z from 'zod';
import { TvPairingStatusSchema } from 'src/enum.js';
import type { TvDevice } from 'src/types.js';

const TvNameSchema = z.string().trim().min(1).max(60).describe('Name of the TV');

export class TvPairingCreateDto extends createZodDto({ name: TvNameSchema }) {}

export class TvPairingResponseDto extends createZodDto({
  code: z.string().describe('Code to enter in the account settings to connect the TV'),
  token: z
    .string()
    .describe('Secret of the TV, to send in the x-immich-tv-token header, and its read-only API key once connected'),
  expiresAt: z.string().describe('When the code expires'),
}) {}

export class TvPairingStatusResponseDto extends createZodDto({
  status: TvPairingStatusSchema,
}) {}

export class TvDeviceCreateDto extends createZodDto({
  code: z.string().trim().min(1).max(20).describe('Code shown by the TV'),
  albumId: z.uuidv4().describe('Album to show on the TV'),
}) {}

export class TvDeviceUpdateDto extends createZodDto({
  name: TvNameSchema.optional(),
  albumId: z.uuidv4().optional().describe('Album to show on the TV'),
}) {}

export class TvDeviceResponseDto extends createZodDto({
  id: z.uuidv4().describe('TV ID'),
  name: z.string().describe('Name of the TV'),
  albumId: z.uuidv4().describe('Album shown on the TV'),
  createdAt: z.string().describe('When the TV was connected'),
  lastSeenAt: z.string().optional().describe('When the TV last fetched its photos'),
}) {}

const TvPhotoSchema = z
  .object({
    id: z.uuidv4().describe('Asset ID'),
    version: z.string().describe('Changes when the photo has to be downloaded again'),
  })
  .meta({ id: 'TvPhotoDto' });

export class TvPhotosResponseDto extends createZodDto({
  photos: z.array(TvPhotoSchema).describe('Photos to show today'),
}) {}

export const mapTvDevice = (id: string, device: TvDevice): TvDeviceResponseDto => ({
  id,
  name: device.name,
  albumId: device.albumId,
  createdAt: device.createdAt,
  lastSeenAt: device.lastSeenAt,
});
