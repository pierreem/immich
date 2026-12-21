import { BadRequestException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash, randomInt } from 'node:crypto';
import { AuthDto } from 'src/dtos/auth.dto.js';
import {
  TvDeviceCreateDto,
  TvDeviceResponseDto,
  TvDeviceUpdateDto,
  TvPairingCreateDto,
  TvPairingResponseDto,
  TvPairingStatusResponseDto,
  TvPhotosResponseDto,
  mapTvDevice,
} from 'src/dtos/tv.dto.js';
import { AssetFileType, AssetType, CacheControl, Permission, SystemMetadataKey, TvPairingStatus } from 'src/enum.js';
import { Resource } from 'src/resource-paths.js';
import { BaseService } from 'src/services/base.service.js';
import type { TvDevice } from 'src/types.js';
import { isGranted } from 'src/utils/access.js';
import { ImmichFileResponse } from 'src/utils/file.js';
import { mimeTypes } from 'src/utils/mime-types.js';

export const TV_PHOTO_LIMIT = 100;
const TV_ALBUM_SCAN_LIMIT = 20_000;
const PAIRING_LIFETIME_MS = 15 * 60 * 1000;
const MAX_PENDING_PAIRINGS = 200;
export const TV_PERMISSIONS = [
  Permission.AlbumRead,
  Permission.AssetRead,
  Permission.AssetView,
  Permission.AssetDownload,
  Permission.FolderRead,
  Permission.MapRead,
  Permission.MemoryRead,
  Permission.PartnerRead,
  Permission.PersonRead,
  Permission.PersonStatistics,
];
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;

type PendingPairing = { code: string; name: string; expiresAt: number };

const generateCode = () =>
  Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');

const normalizeCode = (code: string) => code.toUpperCase().replaceAll(/[^A-Z0-9]/g, '');

const dailyRank = (id: string, day: string) => createHash('sha256').update(`${day}:${id}`).digest('hex');

@Injectable()
export class TvService extends BaseService {
  private pendingPairings = new Map<string, PendingPairing>();

  startPairing({ name }: TvPairingCreateDto): TvPairingResponseDto {
    this.removeExpiredPairings();
    if (this.pendingPairings.size >= MAX_PENDING_PAIRINGS) {
      throw new BadRequestException('Too many TVs are waiting to be connected, try again later');
    }

    const token = this.cryptoRepository.randomBytesAsText(32);
    const code = generateCode();
    const expiresAt = Date.now() + PAIRING_LIFETIME_MS;
    this.pendingPairings.set(this.hashToken(token), { code, name, expiresAt });
    return { code, token, expiresAt: new Date(expiresAt).toISOString() };
  }

  async getPairingStatus(token: string | undefined): Promise<TvPairingStatusResponseDto> {
    if (await this.findDevice(token)) {
      return { status: TvPairingStatus.Connected };
    }

    this.removeExpiredPairings();
    const isWaiting = !!token && this.pendingPairings.has(this.hashToken(token));
    return { status: isWaiting ? TvPairingStatus.Waiting : TvPairingStatus.Expired };
  }

  async getDevices(auth: AuthDto): Promise<TvDeviceResponseDto[]> {
    const devices = await this.getAllDevices();
    return Object.entries(devices)
      .filter(([, device]) => device.userId === auth.user.id)
      .map(([id, device]) => mapTvDevice(id, device));
  }

  async connectDevice(auth: AuthDto, { code, albumId }: TvDeviceCreateDto): Promise<TvDeviceResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [albumId] });

    if (auth.apiKey && !isGranted({ requested: TV_PERMISSIONS, current: auth.apiKey.permissions })) {
      throw new BadRequestException('Cannot grant permissions you do not have');
    }

    this.removeExpiredPairings();
    const normalizedCode = normalizeCode(code);
    const pairing = [...this.pendingPairings].find(([, pairing]) => pairing.code === normalizedCode);
    if (!pairing) {
      throw new BadRequestException('This code is unknown or has expired');
    }

    const [tokenHash, { name }] = pairing;
    this.pendingPairings.delete(tokenHash);

    const id = this.cryptoRepository.randomUUID();
    const { id: apiKeyId } = await this.apiKeyRepository.create({
      key: Buffer.from(tokenHash, 'hex'),
      name: `TV: ${name}`,
      userId: auth.user.id,
      permissions: TV_PERMISSIONS,
    });
    const device: TvDevice = {
      userId: auth.user.id,
      albumId,
      name,
      tokenHash,
      apiKeyId,
      createdAt: new Date().toISOString(),
    };
    await this.saveDevices({ ...(await this.getAllDevices()), [id]: device });
    this.notifyDevicesChanged(auth);
    this.resourceRepository.send({ userIds: [auth.user.id], changed: [Resource.apiKeys()] });
    return mapTvDevice(id, device);
  }

  async updateDevice(auth: AuthDto, id: string, dto: TvDeviceUpdateDto): Promise<TvDeviceResponseDto> {
    if (dto.albumId) {
      await this.requireAccess({ auth, permission: Permission.AlbumRead, ids: [dto.albumId] });
    }

    const devices = await this.getAllDevices();
    const device = this.requireOwnDevice(auth, devices, id);
    const updated = { ...device, name: dto.name ?? device.name, albumId: dto.albumId ?? device.albumId };
    await this.saveDevices({ ...devices, [id]: updated });
    this.notifyDevicesChanged(auth);
    return mapTvDevice(id, updated);
  }

  async disconnectDevice(auth: AuthDto, id: string): Promise<void> {
    const devices = await this.getAllDevices();
    const { apiKeyId } = this.requireOwnDevice(auth, devices, id);
    if (apiKeyId) {
      await this.apiKeyRepository.delete(auth.user.id, apiKeyId);
      this.resourceRepository.send({ userIds: [auth.user.id], deleted: [Resource.apiKey({ id: apiKeyId })] });
    }

    delete devices[id];
    await this.saveDevices(devices);
    this.notifyDevicesChanged(auth);
  }

  async getPhotos(token: string | undefined): Promise<TvPhotosResponseDto> {
    const { id, device, auth } = await this.requireDevice(token);
    const devices = await this.getAllDevices();
    if (devices[id]) {
      await this.saveDevices({ ...devices, [id]: { ...devices[id], lastSeenAt: new Date().toISOString() } });
    }

    if (!(await this.canReadAlbum(auth, device.albumId))) {
      return { photos: [] };
    }

    const { items } = await this.searchRepository.searchMetadata(
      { page: 1, size: TV_ALBUM_SCAN_LIMIT },
      { albumIds: [device.albumId], type: AssetType.Image, visibility: 'not-locked' },
    );
    const today = new Date().toISOString().slice(0, 10);
    const photos = items
      .map(({ id, updatedAt }) => ({ id, version: String(updatedAt.getTime()), rank: dailyRank(id, today) }))
      .toSorted((a, b) => a.rank.localeCompare(b.rank))
      .slice(0, TV_PHOTO_LIMIT)
      .map(({ id, version }) => ({ id, version }));
    return { photos };
  }

  async getPhoto(token: string | undefined, assetId: string): Promise<ImmichFileResponse> {
    const { device, auth } = await this.requireDevice(token);
    const albumAssetIds = await this.albumRepository.getAssetIds(device.albumId, [assetId]);
    if (!albumAssetIds.has(assetId) || !(await this.canReadAlbum(auth, device.albumId))) {
      throw new NotFoundException('Photo not found');
    }

    await this.requireAccess({ auth, permission: Permission.AssetView, ids: [assetId] });
    const { path } = await this.assetRepository.getForThumbnail(assetId, AssetFileType.Preview, true);
    if (!path) {
      throw new NotFoundException('Photo not found');
    }

    return new ImmichFileResponse({
      path,
      contentType: mimeTypes.lookup(path),
      cacheControl: CacheControl.PrivateWithCache,
    });
  }

  private hashToken(token: string) {
    return this.cryptoRepository.hashSha256(token).toString('hex');
  }

  private removeExpiredPairings() {
    for (const [tokenHash, { expiresAt }] of this.pendingPairings) {
      if (expiresAt <= Date.now()) {
        this.pendingPairings.delete(tokenHash);
      }
    }
  }

  private async getAllDevices(): Promise<Record<string, TvDevice>> {
    return (await this.systemMetadataRepository.get(SystemMetadataKey.TvDevices)) ?? {};
  }

  private saveDevices(devices: Record<string, TvDevice>) {
    return this.systemMetadataRepository.set(SystemMetadataKey.TvDevices, devices);
  }

  private async findDevice(token: string | undefined) {
    if (!token) {
      return;
    }

    const tokenHash = this.hashToken(token);
    return Object.entries(await this.getAllDevices()).find(([, device]) => device.tokenHash === tokenHash);
  }

  private async requireDevice(token: string | undefined) {
    const entry = await this.findDevice(token);
    const user = entry && (await this.userRepository.get(entry[1].userId, { withDeleted: false }));
    if (!entry || !user) {
      throw new UnauthorizedException('This TV is not connected');
    }

    const auth: AuthDto = { user };
    return { id: entry[0], device: entry[1], auth };
  }

  private requireOwnDevice(auth: AuthDto, devices: Record<string, TvDevice>, id: string) {
    const device = devices[id];
    if (device?.userId !== auth.user.id) {
      throw new NotFoundException('TV not found');
    }

    return device;
  }

  private async canReadAlbum(auth: AuthDto, albumId: string) {
    const allowedIds = await this.checkAccess({ auth, permission: Permission.AlbumRead, ids: [albumId] });
    return allowedIds.has(albumId);
  }

  private notifyDevicesChanged(auth: AuthDto) {
    this.resourceRepository.send({ userIds: [auth.user.id], changed: [Resource.tvDevices()] });
  }
}
