import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  Redirect,
  Req,
} from '@nestjs/common';
import { ApiBody, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { type Request } from 'express';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import {
  GoogleDriveAuthorizeDto,
  GoogleDriveAuthorizeResponseDto,
  GoogleDriveCallbackDto,
  GoogleDriveFileDto,
  GoogleDriveImportDto,
  GooglePhotosImportChunkDto,
  GooglePhotosImportFileCreateDto,
  GooglePhotosImportFileDto,
  GooglePhotosImportResponseDto,
} from 'src/dtos/google-photos-import.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { GooglePhotosImportService } from 'src/services/google-photos-import.service.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.GooglePhotosImport)
@Controller('google-photos-import')
export class GooglePhotosImportController {
  constructor(private service: GooglePhotosImportService) {}

  @Get()
  @Authenticated({ permission: Permission.AssetUpload })
  @Endpoint({
    summary: 'Retrieve the Google Photos import',
    description: 'Retrieve the uploaded Google Takeout archives and the progress of the import.',
    history: new HistoryBuilder().added('v4'),
  })
  getGooglePhotosImport(@Auth() auth: AuthDto): Promise<GooglePhotosImportResponseDto> {
    return this.service.getStatus(auth);
  }

  @Post('files')
  @Authenticated({ permission: Permission.AssetUpload })
  @Endpoint({
    summary: 'Add a Google Takeout archive',
    description: 'Declare a Google Takeout archive before uploading its content in chunks.',
    history: new HistoryBuilder().added('v4'),
  })
  addGooglePhotosImportFile(
    @Auth() auth: AuthDto,
    @Body() dto: GooglePhotosImportFileCreateDto,
  ): Promise<GooglePhotosImportFileDto> {
    return this.service.addFile(auth, dto);
  }

  @Put('files/:id')
  @Authenticated({ permission: Permission.AssetUpload })
  @Endpoint({
    summary: 'Upload a chunk of a Google Takeout archive',
    description:
      'Append the request body to the archive at the given offset, which must match the bytes received so far.',
    history: new HistoryBuilder().added('v4'),
  })
  @ApiConsumes('application/octet-stream')
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  uploadGooglePhotosImportChunk(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Query() { offset }: GooglePhotosImportChunkDto,
    @Req() req: Request,
  ): Promise<GooglePhotosImportFileDto> {
    return this.service.uploadChunk(auth, id, offset, req);
  }

  @Delete('files/:id')
  @Authenticated({ permission: Permission.AssetUpload })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Remove a Google Takeout archive',
    description: 'Remove an uploaded Google Takeout archive before the import starts.',
    history: new HistoryBuilder().added('v4'),
  })
  removeGooglePhotosImportFile(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.removeFile(auth, id);
  }

  @Post('start')
  @Authenticated({ permission: Permission.AssetUpload })
  @Endpoint({
    summary: 'Start the Google Photos import',
    description: 'Import the photos, videos and albums of the uploaded Google Takeout archives into the library.',
    history: new HistoryBuilder().added('v4'),
  })
  startGooglePhotosImport(@Auth() auth: AuthDto): Promise<GooglePhotosImportResponseDto> {
    return this.service.start(auth);
  }

  @Delete()
  @Authenticated({ permission: Permission.AssetUpload })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Reset the Google Photos import',
    description: 'Delete the uploaded Google Takeout archives and forget the last import.',
    history: new HistoryBuilder().added('v4'),
  })
  resetGooglePhotosImport(@Auth() auth: AuthDto): Promise<void> {
    return this.service.reset(auth);
  }

  @Post('drive/authorize')
  @Authenticated({ permission: Permission.AssetUpload })
  @Endpoint({
    summary: 'Connect Google Drive',
    description: 'Start the Google authorization that lets the server read the Google Takeout archives saved in Drive.',
    history: new HistoryBuilder().added('v4'),
  })
  authorizeGoogleDrive(
    @Auth() auth: AuthDto,
    @Body() dto: GoogleDriveAuthorizeDto,
  ): Promise<GoogleDriveAuthorizeResponseDto> {
    return this.service.authorizeDrive(auth, dto);
  }

  @Get('drive/callback')
  @Authenticated({ public: true })
  @Redirect()
  @Endpoint({
    summary: 'Finish the Google Drive connection',
    description: 'Google redirects here after the authorization, then the user is sent back to the account settings.',
    history: new HistoryBuilder().added('v4'),
  })
  async googleDriveCallback(@Query() dto: GoogleDriveCallbackDto) {
    return { url: await this.service.handleDriveCallback(dto), statusCode: HttpStatus.FOUND };
  }

  @Delete('drive')
  @Authenticated({ permission: Permission.AssetUpload })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Disconnect Google Drive',
    description: 'Revoke and forget the Google Drive authorization of the user.',
    history: new HistoryBuilder().added('v4'),
  })
  disconnectGoogleDrive(@Auth() auth: AuthDto): Promise<void> {
    return this.service.disconnectDrive(auth);
  }

  @Get('drive/files')
  @Authenticated({ permission: Permission.AssetUpload })
  @Endpoint({
    summary: 'List the Google Takeout archives in Google Drive',
    description: 'List the takeout-*.zip files of the connected Google Drive.',
    history: new HistoryBuilder().added('v4'),
  })
  getGoogleDriveFiles(@Auth() auth: AuthDto): Promise<GoogleDriveFileDto[]> {
    return this.service.getDriveFiles(auth);
  }

  @Post('drive/import')
  @Authenticated({ permission: Permission.AssetUpload })
  @Endpoint({
    summary: 'Import Google Takeout archives from Google Drive',
    description: 'Download the selected archives from Google Drive to the server, then import them.',
    history: new HistoryBuilder().added('v4'),
  })
  importGoogleDriveFiles(
    @Auth() auth: AuthDto,
    @Body() dto: GoogleDriveImportDto,
  ): Promise<GooglePhotosImportResponseDto> {
    return this.service.importDriveFiles(auth, dto);
  }
}
