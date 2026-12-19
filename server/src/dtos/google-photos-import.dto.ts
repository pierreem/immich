import { createZodDto } from '@immich/nestjs-standard-schema/zod';
import z from 'zod';
import { GooglePhotosImportStatusSchema } from 'src/enum.js';

const GooglePhotosImportFileSchema = z
  .object({
    id: z.uuidv4().describe('File ID'),
    name: z.string().describe('Original file name'),
    size: z.int().min(0).describe('File size in bytes'),
    uploaded: z.int().min(0).describe('Number of bytes already received by the server'),
  })
  .meta({ id: 'GooglePhotosImportFileDto' });

const GooglePhotosImportedFileSchema = z
  .object({
    name: z.string().describe('Original file name'),
    size: z.int().min(0).describe('File size in bytes'),
    importedAt: z.string().describe('When the archive was imported'),
  })
  .meta({ id: 'GooglePhotosImportedFileDto' });

const GooglePhotosImportCountsSchema = z
  .object({
    found: z.int().min(0).describe('Photos and videos found in the archives'),
    uploaded: z.int().min(0).describe('Photos and videos added to the library'),
    duplicates: z.int().min(0).describe('Photos and videos skipped because they are already in the library'),
    errors: z.int().min(0).describe('Photos and videos that could not be imported'),
  })
  .meta({ id: 'GooglePhotosImportCountsDto' });

export class GooglePhotosImportFileDto extends createZodDto(GooglePhotosImportFileSchema) {}

export class GooglePhotosImportResponseDto extends createZodDto({
  status: GooglePhotosImportStatusSchema,
  files: z.array(GooglePhotosImportFileSchema).describe('Uploaded Google Takeout archives'),
  imported: z.array(GooglePhotosImportedFileSchema).describe('Google Takeout archives already imported'),
  progress: GooglePhotosImportCountsSchema.optional().describe('Import progress'),
  error: z.string().optional().describe('Error message of a failed import'),
  startedAt: z.string().optional().describe('When the import started'),
  finishedAt: z.string().optional().describe('When the import finished'),
}) {}

export class GooglePhotosImportFileCreateDto extends createZodDto({
  name: z
    .string()
    .min(1)
    .regex(/\.zip$/i, 'Only .zip Google Takeout archives are supported')
    .describe('Original file name of the Google Takeout archive'),
  size: z.int().min(1).describe('File size in bytes'),
}) {}

export class GooglePhotosImportChunkDto extends createZodDto({
  offset: z.coerce.number().int().min(0).describe('Byte offset of this chunk in the file'),
}) {}
