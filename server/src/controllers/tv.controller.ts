import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Next,
  Param,
  Post,
  Put,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { NextFunction, Response } from 'express';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import {
  TvDeviceCreateDto,
  TvDeviceResponseDto,
  TvDeviceUpdateDto,
  TvPairingCreateDto,
  TvPairingResponseDto,
  TvPairingStatusResponseDto,
  TvPhotosResponseDto,
} from 'src/dtos/tv.dto.js';
import { ApiTag, ImmichHeader, Permission } from 'src/enum.js';
import { Auth, Authenticated, FileResponse } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { TvService } from 'src/services/tv.service.js';
import { sendFile } from 'src/utils/file.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.Tv)
@Controller('tv')
export class TvController {
  constructor(
    private logger: LoggingRepository,
    private service: TvService,
  ) {}

  @Post('pairing')
  @Authenticated({ public: true })
  @Endpoint({
    summary: 'Start connecting a TV',
    description: 'Called by the TV app to get the code that a user enters in the account settings.',
    history: new HistoryBuilder().added('v4'),
  })
  startTvPairing(@Body() dto: TvPairingCreateDto): TvPairingResponseDto {
    return this.service.startPairing(dto);
  }

  @Get('pairing')
  @Authenticated({ public: true })
  @Endpoint({
    summary: 'Check whether a TV is connected',
    description: 'Called by the TV app, with its token, while it waits for a user to enter the code.',
    history: new HistoryBuilder().added('v4'),
  })
  getTvPairingStatus(@Headers(ImmichHeader.TvToken) token: string | undefined): Promise<TvPairingStatusResponseDto> {
    return this.service.getPairingStatus(token);
  }

  @Get('devices')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'List the connected TVs',
    description: 'List the TVs of the user and the album each one shows.',
    history: new HistoryBuilder().added('v4'),
  })
  getTvDevices(@Auth() auth: AuthDto): Promise<TvDeviceResponseDto[]> {
    return this.service.getDevices(auth);
  }

  @Post('devices')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'Connect a TV',
    description: 'Connect the TV that shows the given code and choose its album.',
    history: new HistoryBuilder().added('v4'),
  })
  connectTvDevice(@Auth() auth: AuthDto, @Body() dto: TvDeviceCreateDto): Promise<TvDeviceResponseDto> {
    return this.service.connectDevice(auth, dto);
  }

  @Put('devices/:id')
  @Authenticated({ permission: Permission.AlbumRead })
  @Endpoint({
    summary: 'Update a TV',
    description: 'Rename a TV or change the album it shows.',
    history: new HistoryBuilder().added('v4'),
  })
  updateTvDevice(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: TvDeviceUpdateDto,
  ): Promise<TvDeviceResponseDto> {
    return this.service.updateDevice(auth, id, dto);
  }

  @Delete('devices/:id')
  @Authenticated({ permission: Permission.AlbumRead })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Disconnect a TV',
    description: 'Disconnect a TV, which then removes the photos it downloaded.',
    history: new HistoryBuilder().added('v4'),
  })
  disconnectTvDevice(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.disconnectDevice(auth, id);
  }

  @Get('photos')
  @Authenticated({ public: true })
  @Endpoint({
    summary: 'List the photos of a TV',
    description: 'Called by the TV app, with its token. Large albums are sampled, with a new selection every day.',
    history: new HistoryBuilder().added('v4'),
  })
  getTvPhotos(@Headers(ImmichHeader.TvToken) token: string | undefined): Promise<TvPhotosResponseDto> {
    return this.service.getPhotos(token);
  }

  @Get('photos/:id')
  @FileResponse()
  @Authenticated({ public: true })
  @Endpoint({
    summary: 'Download a photo of a TV',
    description: 'Called by the TV app, with its token, for a photo of the album it shows.',
    history: new HistoryBuilder().added('v4'),
  })
  async getTvPhoto(
    @Headers(ImmichHeader.TvToken) token: string | undefined,
    @Param() { id }: UUIDParamDto,
    @Res() res: Response,
    @Next() next: NextFunction,
  ) {
    const file = await this.service.getPhoto(token, id);
    await sendFile(res, next, () => file, this.logger);
  }
}
