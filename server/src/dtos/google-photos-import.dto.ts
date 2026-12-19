import { createZodDto } from '@immich/nestjs-standard-schema/zod';
import z from 'zod';
import { GooglePhotosImportStatusSchema } from 'src/enum.js';

const GooglePhotosImportFileSchema = z
  .object({
    id: z.uuidv4().describe('File ID'),
    name: z.string().describe('Original file name'),
    size: z.int().min(0).describe('File size in bytes'),
    uploaded: z.int().min(0).describe('Number of bytes already received by the server'),
    fromDrive: z.boolean().describe('Whether the server downloads this archive from Google Drive'),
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

const GooglePhotosImportDriveSchema = z
  .object({
    available: z.boolean().describe('Whether the administrator configured the Google Drive import'),
    connected: z.boolean().describe('Whether the user connected a Google Drive account'),
    email: z.string().optional().describe('Email address of the connected Google account'),
  })
  .meta({ id: 'GooglePhotosImportDriveDto' });

export class GooglePhotosImportFileDto extends createZodDto(GooglePhotosImportFileSchema) {}

export class GooglePhotosImportResponseDto extends createZodDto({
  status: GooglePhotosImportStatusSchema,
  files: z.array(GooglePhotosImportFileSchema).describe('Uploaded Google Takeout archives'),
  imported: z.array(GooglePhotosImportedFileSchema).describe('Google Takeout archives already imported'),
  drive: GooglePhotosImportDriveSchema.describe('Google Drive connection'),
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

export class GoogleDriveAuthorizeDto extends createZodDto({
  redirectUri: z.url().describe('Callback URL registered in the Google OAuth client'),
}) {}

export class GoogleDriveAuthorizeResponseDto extends createZodDto({
  url: z.string().describe('Google consent page to open'),
}) {}

export class GoogleDriveCallbackDto extends createZodDto({
  code: z.string().optional().describe('Authorization code returned by Google'),
  state: z.string().optional().describe('State given when the authorization started'),
  error: z.string().optional().describe('Error returned by Google'),
}) {}

export class GoogleDriveFileDto extends createZodDto(
  z
    .object({
      id: z.string().describe('Google Drive file ID'),
      name: z.string().describe('File name'),
      size: z.int().min(0).describe('File size in bytes'),
      createdTime: z.string().describe('When the file was added to Google Drive'),
    })
    .meta({ id: 'GoogleDriveFileDto' }),
) {}

export class GoogleDriveImportDto extends createZodDto({
  fileIds: z.array(z.string().min(1)).min(1).describe('Google Drive IDs of the Google Takeout archives to import'),
}) {}
