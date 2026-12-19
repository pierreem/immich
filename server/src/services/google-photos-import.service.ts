import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import {
  GoogleDriveAuthorizeDto,
  GoogleDriveAuthorizeResponseDto,
  GoogleDriveCallbackDto,
  GoogleDriveFileDto,
  GoogleDriveImportDto,
  GooglePhotosImportFileCreateDto,
  GooglePhotosImportFileDto,
  GooglePhotosImportResponseDto,
} from 'src/dtos/google-photos-import.dto.js';
import { mapNotification } from 'src/dtos/notification.dto.js';
import {
  GooglePhotosImportStatus,
  ImmichWorker,
  JobName,
  JobStatus,
  NotificationLevel,
  NotificationType,
  Permission,
  QueueName,
  SystemMetadataKey,
} from 'src/enum.js';
import { GoogleDriveApiError, GoogleDriveClient } from 'src/repositories/google-drive.repository.js';
import { BaseService } from 'src/services/base.service.js';
import type {
  GoogleDriveAccount,
  GooglePhotosImportCounts,
  GooglePhotosImportFile,
  GooglePhotosImportState,
  GooglePhotosImportedFile,
  JobOf,
} from 'src/types.js';

export const IMMICH_GO_COMMAND = 'immich-go';
const IMPORT_FOLDER = 'google-photos-import';
const PROGRESS_SAVE_INTERVAL_MS = 5000;
const ERROR_MESSAGE_LIMIT = 2000;
const EDITABLE_STATUSES = new Set([
  GooglePhotosImportStatus.Pending,
  GooglePhotosImportStatus.Completed,
  GooglePhotosImportStatus.Failed,
]);
const ACTIVE_STATUSES = new Set([GooglePhotosImportStatus.Queued, GooglePhotosImportStatus.Running]);
export const GOOGLE_DRIVE_CALLBACK_PATH = '/api/google-photos-import/drive/callback';
const SETTINGS_PATH = '/user-settings?isOpen=google-photos-import';
const DRIVE_STATE_TTL_MS = 15 * 60 * 1000;
const DRIVE_DOWNLOAD_ATTEMPTS = 5;
const DRIVE_RETRY_DELAY_MS = 10_000;
const DRIVE_CANCEL_CHECK_MS = 10_000;
const TAKEOUT_ARCHIVE_NAME = /^takeout-.*\.zip$/i;

class DownloadCancelledError extends Error {}

const emptyState = (imported: GooglePhotosImportedFile[] = []): GooglePhotosImportState => ({
  status: GooglePhotosImportStatus.Pending,
  files: [],
  imported,
});

type NamedFile = { name: string; size: number };

const isSameFile = (a: NamedFile, b: NamedFile) => a.name === b.name && a.size === b.size;

const addImportedFiles = (
  imported: GooglePhotosImportedFile[] = [],
  files: GooglePhotosImportFile[],
  importedAt: string,
): GooglePhotosImportedFile[] => [
  ...imported.filter((item) => files.every((file) => !isSameFile(item, file))),
  ...files.map(({ name, size }) => ({ name, size, importedAt })),
];

const lastMatch = (text: string, pattern: RegExp) => text.matchAll(pattern).toArray().at(-1);

export const parseImmichGoProgress = (text: string): Partial<GooglePhotosImportCounts> | undefined => {
  const match = lastMatch(text, /Assets found: (\d+), Upload errors: (\d+), Uploaded (\d+)/g);
  if (!match) {
    return;
  }

  return { found: Number(match[1]), errors: Number(match[2]), uploaded: Number(match[3]) };
};

export const parseImmichGoReport = (output: string): GooglePhotosImportCounts => {
  const count = (label: string) =>
    output
      .matchAll(new RegExp(String.raw`${label}\s*:\s*(\d+)`, 'g'))
      .reduce((total, match) => total + Number(match[1]), 0);
  const total = lastMatch(output, /Total Assets:\s+(\d+)/g);
  const errors = lastMatch(output, /^\s*Errors:\s+(\d+)/gm);

  return {
    found: (total ? Number(total[1]) : 0) - count('discarded local duplicate'),
    uploaded: count('uploaded successfully'),
    duplicates: count('server has duplicate') + count('discarded server better'),
    errors: errors ? Number(errors[1]) : 0,
  };
};

@Injectable()
export class GooglePhotosImportService extends BaseService {
  async getStatus(auth: AuthDto): Promise<GooglePhotosImportResponseDto> {
    return this.mapState(auth.user.id, await this.getState(auth.user.id));
  }

  async addFile(auth: AuthDto, dto: GooglePhotosImportFileCreateDto): Promise<GooglePhotosImportFileDto> {
    let state = await this.getState(auth.user.id);
    this.assertEditable(state);
    if (state.status !== GooglePhotosImportStatus.Pending) {
      await this.removeFolder(auth.user.id);
      state = emptyState(state.imported);
    }

    const file = { id: this.cryptoRepository.randomUUID(), name: dto.name, size: dto.size };
    this.storageRepository.mkdirSync(this.getFolder(auth.user.id));
    await this.storageRepository.createOrOverwriteFile(this.getFilePath(auth.user.id, file.id), Buffer.alloc(0));
    await this.setState(auth.user.id, { ...state, files: [...state.files, file] });

    return this.mapFile(file, 0);
  }

  async uploadChunk(
    auth: AuthDto,
    id: string,
    offset: number,
    req: IncomingMessage,
  ): Promise<GooglePhotosImportFileDto> {
    const state = await this.getState(auth.user.id);
    this.assertEditable(state);
    const file = state.files.find((item) => item.id === id);
    if (!file) {
      throw new NotFoundException('File not found');
    }

    const path = this.getFilePath(auth.user.id, id);
    const uploaded = await this.getUploadedSize(path);
    if (offset !== uploaded) {
      throw new ConflictException(`Expected offset ${uploaded}`);
    }

    await pipeline(req, this.storageRepository.createWriteStream(path, { flags: 'a' }));

    const size = await this.getUploadedSize(path);
    if (size > file.size) {
      await this.storageRepository.createOrOverwriteFile(path, Buffer.alloc(0));
      throw new BadRequestException('More data than the declared file size was received');
    }

    return this.mapFile(file, size);
  }

  async removeFile(auth: AuthDto, id: string): Promise<void> {
    const state = await this.getState(auth.user.id);
    this.assertEditable(state);
    if (state.files.every((file) => file.id !== id)) {
      throw new NotFoundException('File not found');
    }

    await this.storageRepository.unlink(this.getFilePath(auth.user.id, id));
    await this.setState(auth.user.id, { ...state, files: state.files.filter((file) => file.id !== id) });
  }

  async start(auth: AuthDto): Promise<GooglePhotosImportResponseDto> {
    const state = await this.getState(auth.user.id);
    if (state.status !== GooglePhotosImportStatus.Pending && state.status !== GooglePhotosImportStatus.Failed) {
      throw new BadRequestException('There is no import to start');
    }

    if (state.files.length === 0) {
      throw new BadRequestException('Upload at least one Google Takeout archive first');
    }

    let hasMissingDriveData = false;
    for (const file of state.files) {
      const uploaded = await this.getUploadedSize(this.getFilePath(auth.user.id, file.id));
      if (uploaded === file.size) {
        continue;
      }

      if (!file.driveFileId) {
        throw new BadRequestException(`${file.name} is not fully uploaded yet`);
      }
      hasMissingDriveData = true;
    }

    if (hasMissingDriveData) {
      const downloading = { ...state, status: GooglePhotosImportStatus.Downloading, error: undefined };
      await this.setState(auth.user.id, downloading);
      await this.jobRepository.queue({ name: JobName.GooglePhotosDriveDownload, data: { userId: auth.user.id } });
      return this.mapState(auth.user.id, downloading);
    }

    const queued: GooglePhotosImportState = {
      status: GooglePhotosImportStatus.Queued,
      files: state.files,
      imported: state.imported,
      startedAt: new Date().toISOString(),
    };
    await this.setState(auth.user.id, queued);
    await this.jobRepository.queue({ name: JobName.GooglePhotosImport, data: { userId: auth.user.id } });

    return this.mapState(auth.user.id, queued);
  }

  async reset(auth: AuthDto): Promise<void> {
    const state = await this.getState(auth.user.id);
    if (ACTIVE_STATUSES.has(state.status)) {
      throw new BadRequestException('The import is in progress');
    }

    await this.removeFolder(auth.user.id);
    if (state.imported?.length) {
      await this.setState(auth.user.id, emptyState(state.imported));
      return;
    }

    const all = (await this.systemMetadataRepository.get(SystemMetadataKey.GooglePhotosImports)) ?? {};
    delete all[auth.user.id];
    await this.systemMetadataRepository.set(SystemMetadataKey.GooglePhotosImports, all);
  }

  async authorizeDrive(
    auth: AuthDto,
    { redirectUri }: GoogleDriveAuthorizeDto,
  ): Promise<GoogleDriveAuthorizeResponseDto> {
    const client = await this.getDriveClient();
    const url = new URL(redirectUri);
    if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== GOOGLE_DRIVE_CALLBACK_PATH) {
      throw new BadRequestException(`The redirect URI must end with ${GOOGLE_DRIVE_CALLBACK_PATH}`);
    }

    const state = this.cryptoRepository.randomBytesAsText(32);
    await this.updateDriveAccount(auth.user.id, (account) => ({
      ...account,
      pendingState: state,
      pendingRedirectUri: url.href,
      pendingExpiresAt: new Date(Date.now() + DRIVE_STATE_TTL_MS).toISOString(),
    }));

    return { url: this.googleDriveRepository.getAuthorizeUrl(client, url.href, state) };
  }

  async handleDriveCallback({ code, state, error }: GoogleDriveCallbackDto): Promise<string> {
    const accounts = await this.getDriveAccounts();
    const entry = state ? Object.entries(accounts).find(([, account]) => account.pendingState === state) : undefined;
    if (!entry) {
      return `${SETTINGS_PATH}&googleDrive=error`;
    }

    const [userId, account] = entry;
    const redirectUri = account.pendingRedirectUri!;
    const settingsUrl = `${new URL(redirectUri).origin}${SETTINGS_PATH}`;
    const cleared: GoogleDriveAccount = { refreshToken: account.refreshToken, email: account.email };
    const isExpired = !account.pendingExpiresAt || new Date(account.pendingExpiresAt).getTime() < Date.now();
    if (error || !code || isExpired) {
      await this.updateDriveAccount(userId, () => cleared);
      return `${settingsUrl}&googleDrive=error`;
    }

    try {
      const client = await this.getDriveClient();
      const tokens = await this.googleDriveRepository.exchangeCode(client, redirectUri, code);
      if (!tokens.refreshToken) {
        throw new Error('Google did not return a refresh token');
      }

      const email = await this.googleDriveRepository.getEmail(tokens.accessToken);
      await this.updateDriveAccount(userId, () => ({ refreshToken: tokens.refreshToken, email }));
      return `${settingsUrl}&googleDrive=connected`;
    } catch (error_: Error | any) {
      this.logger.error(`Unable to connect Google Drive for user ${userId}: ${error_}`, error_?.stack);
      await this.updateDriveAccount(userId, () => cleared);
      return `${settingsUrl}&googleDrive=error`;
    }
  }

  async disconnectDrive(auth: AuthDto): Promise<void> {
    const account = await this.getDriveAccount(auth.user.id);
    if (account?.refreshToken) {
      await this.googleDriveRepository.revoke(account.refreshToken);
    }

    await this.removeDriveAccount(auth.user.id);
  }

  async getDriveFiles(auth: AuthDto): Promise<GoogleDriveFileDto[]> {
    const accessToken = await this.getDriveAccessToken(auth.user.id);
    return this.googleDriveRepository.listTakeoutFiles(accessToken);
  }

  async importDriveFiles(auth: AuthDto, { fileIds }: GoogleDriveImportDto): Promise<GooglePhotosImportResponseDto> {
    let state = await this.getState(auth.user.id);
    this.assertEditable(state);
    if (state.status !== GooglePhotosImportStatus.Pending && state.status !== GooglePhotosImportStatus.Failed) {
      await this.removeFolder(auth.user.id);
      state = emptyState(state.imported);
    }

    const accessToken = await this.getDriveAccessToken(auth.user.id);
    this.storageRepository.mkdirSync(this.getFolder(auth.user.id));
    const files = [...state.files];
    for (const driveFileId of new Set(fileIds)) {
      if (files.some((file) => file.driveFileId === driveFileId)) {
        continue;
      }

      const driveFile = await this.googleDriveRepository.getFile(accessToken, driveFileId);
      if (!TAKEOUT_ARCHIVE_NAME.test(driveFile.name)) {
        throw new BadRequestException(`${driveFile.name} is not a Google Takeout archive`);
      }

      const file = { id: this.cryptoRepository.randomUUID(), name: driveFile.name, size: driveFile.size, driveFileId };
      await this.storageRepository.createOrOverwriteFile(this.getFilePath(auth.user.id, file.id), Buffer.alloc(0));
      files.push(file);
    }

    const downloading: GooglePhotosImportState = {
      ...state,
      status: GooglePhotosImportStatus.Downloading,
      files,
      error: undefined,
    };
    await this.setState(auth.user.id, downloading);
    await this.jobRepository.queue({ name: JobName.GooglePhotosDriveDownload, data: { userId: auth.user.id } });

    return this.mapState(auth.user.id, downloading);
  }

  @OnEvent({ name: 'AppBootstrap', workers: [ImmichWorker.Microservices] })
  async onBootstrap() {
    const all = (await this.systemMetadataRepository.get(SystemMetadataKey.GooglePhotosImports)) ?? {};
    for (const [userId, state] of Object.entries(all)) {
      if (state.status === GooglePhotosImportStatus.Downloading) {
        await this.jobRepository.queue({ name: JobName.GooglePhotosDriveDownload, data: { userId } });
      }

      if (ACTIVE_STATUSES.has(state.status)) {
        await this.jobRepository.queue({ name: JobName.GooglePhotosImport, data: { userId } });
      }
    }
  }

  @OnJob({ name: JobName.GooglePhotosDriveDownload, queue: QueueName.BackgroundTask })
  async handleDriveDownload({ userId }: JobOf<JobName.GooglePhotosDriveDownload>): Promise<JobStatus> {
    const state = await this.getState(userId);
    if (state.status !== GooglePhotosImportStatus.Downloading) {
      return JobStatus.Skipped;
    }

    try {
      for (const file of state.files) {
        if (file.driveFileId) {
          await this.downloadDriveFile(userId, file);
        }
      }
    } catch (error: Error | any) {
      if (error instanceof DownloadCancelledError) {
        return JobStatus.Skipped;
      }

      this.logger.error(`Google Drive download failed for user ${userId}: ${error}`, error?.stack);
      await this.setState(userId, {
        ...(await this.getState(userId)),
        status: GooglePhotosImportStatus.Failed,
        error: String(error?.message ?? error).slice(-ERROR_MESSAGE_LIMIT),
        finishedAt: new Date().toISOString(),
      });
      await this.notify(
        userId,
        NotificationLevel.Error,
        'Téléchargement depuis Google Drive échoué',
        'Le téléchargement des archives Takeout s’est arrêté sur une erreur. Relance-le depuis les paramètres : il reprendra là où il s’est arrêté.',
      );
      return JobStatus.Failed;
    }

    const current = await this.getState(userId);
    if (current.status !== GooglePhotosImportStatus.Downloading) {
      return JobStatus.Skipped;
    }

    const sizes = await Promise.all(
      current.files.map((file) => this.getUploadedSize(this.getFilePath(userId, file.id))),
    );
    if (current.files.some((file, index) => sizes[index] !== file.size)) {
      await this.setState(userId, { ...current, status: GooglePhotosImportStatus.Pending });
      return JobStatus.Success;
    }

    await this.setState(userId, {
      ...current,
      status: GooglePhotosImportStatus.Queued,
      startedAt: new Date().toISOString(),
      finishedAt: undefined,
    });
    await this.jobRepository.queue({ name: JobName.GooglePhotosImport, data: { userId } });
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.GooglePhotosImport, queue: QueueName.BackgroundTask })
  async handleImport({ userId }: JobOf<JobName.GooglePhotosImport>): Promise<JobStatus> {
    const state = await this.getState(userId);
    if (!ACTIVE_STATUSES.has(state.status) || state.files.length === 0) {
      return JobStatus.Skipped;
    }

    const user = await this.userRepository.get(userId, { withDeleted: false });
    if (!user) {
      return JobStatus.Skipped;
    }

    let progress: GooglePhotosImportCounts = { found: 0, uploaded: 0, duplicates: 0, errors: 0 };
    await this.setState(userId, { ...state, status: GooglePhotosImportStatus.Running, progress });

    const secret = this.cryptoRepository.randomBytesAsText(32);
    const apiKey = await this.apiKeyRepository.create({
      key: this.cryptoRepository.hashSha256(secret),
      name: 'Google Photos import',
      userId,
      permissions: [Permission.All],
    });

    let lastSave = Date.now();
    let recentOutput = '';
    try {
      const { exitCode, output } = await this.processRepository.runCommand(
        IMMICH_GO_COMMAND,
        this.getImmichGoArgs(userId, secret, state),
        (text) => {
          recentOutput = (recentOutput + text).slice(-1000);
          const update = parseImmichGoProgress(recentOutput);
          if (!update) {
            return;
          }

          progress = { ...progress, ...update };
          if (Date.now() - lastSave < PROGRESS_SAVE_INTERVAL_MS) {
            return;
          }

          lastSave = Date.now();
          void this.setState(userId, { ...state, status: GooglePhotosImportStatus.Running, progress });
        },
      );

      if (exitCode !== 0) {
        throw new Error(output.trim().slice(-ERROR_MESSAGE_LIMIT) || `immich-go exited with code ${exitCode}`);
      }

      const result = parseImmichGoReport(output);
      const finishedAt = new Date().toISOString();
      await this.removeFolder(userId);
      await this.setState(userId, {
        status: GooglePhotosImportStatus.Completed,
        files: [],
        imported: addImportedFiles(state.imported, state.files, finishedAt),
        progress: result,
        startedAt: state.startedAt,
        finishedAt,
      });
      await this.notify(userId, NotificationLevel.Success, 'Import Google Photos terminé', this.describeResult(result));
      return JobStatus.Success;
    } catch (error: Error | any) {
      this.logger.error(`Google Photos import failed for user ${userId}: ${error}`, error?.stack);
      await this.setState(userId, {
        ...state,
        status: GooglePhotosImportStatus.Failed,
        progress,
        error: String(error?.message ?? error).slice(-ERROR_MESSAGE_LIMIT),
        finishedAt: new Date().toISOString(),
      });
      await this.notify(
        userId,
        NotificationLevel.Error,
        'Import Google Photos échoué',
        'L’import s’est arrêté sur une erreur. Les archives sont conservées : tu peux le relancer depuis les paramètres.',
      );
      return JobStatus.Failed;
    } finally {
      await this.apiKeyRepository.delete(userId, apiKey.id);
    }
  }

  private getImmichGoArgs(userId: string, secret: string, state: GooglePhotosImportState) {
    const { port } = this.configRepository.getEnv();
    return [
      'upload',
      'from-google-photos',
      `--server=http://localhost:${port}`,
      `--api-key=${secret}`,
      '--no-ui',
      '--on-errors=continue',
      '--takeout-tag=false',
      '--log-file=' + join(this.getFolder(userId), 'immich-go.log'),
      ...state.files.map((file) => this.getFilePath(userId, file.id)),
    ];
  }

  private describeResult({ uploaded, duplicates, errors }: GooglePhotosImportCounts) {
    const parts = [`${uploaded} photo(s) et vidéo(s) importée(s)`];
    if (duplicates > 0) {
      parts.push(`${duplicates} déjà présente(s)`);
    }
    if (errors > 0) {
      parts.push(`${errors} en erreur`);
    }
    return parts.join(', ') + '.';
  }

  private async notify(userId: string, level: NotificationLevel, title: string, description: string) {
    const item = await this.notificationRepository.create({
      userId,
      type: NotificationType.Custom,
      level,
      title,
      description,
      data: { path: SETTINGS_PATH },
    });
    const notification = mapNotification(item);
    this.websocketRepository.clientSend('on_notification', userId, notification);
    await this.eventRepository.emit('NotificationCreate', { userId, notification });
  }

  private async downloadDriveFile(userId: string, file: GooglePhotosImportFile) {
    const path = this.getFilePath(userId, file.id);
    let attempts = 0;
    while (true) {
      const offset = await this.getUploadedSize(path);
      if (offset === file.size) {
        return;
      }

      if (offset > file.size) {
        await this.storageRepository.createOrOverwriteFile(path, Buffer.alloc(0));
        continue;
      }

      const controller = new AbortController();
      let isCancelled = false;
      const cancelCheck = setInterval(() => {
        void this.getState(userId)
          .then((state) => {
            if (state.status === GooglePhotosImportStatus.Downloading) {
              return;
            }

            isCancelled = true;
            controller.abort();
          })
          .catch(() => {});
      }, DRIVE_CANCEL_CHECK_MS);

      try {
        const accessToken = await this.getDriveAccessToken(userId);
        const stream = await this.googleDriveRepository.download(
          accessToken,
          file.driveFileId!,
          offset,
          controller.signal,
        );
        await pipeline(stream, this.storageRepository.createWriteStream(path, { flags: 'a' }), {
          signal: controller.signal,
        });
      } catch (error: Error | any) {
        if (isCancelled) {
          throw new DownloadCancelledError();
        }

        const received = await this.getUploadedSize(path);
        attempts = received > offset ? 1 : attempts + 1;
        if (attempts >= DRIVE_DOWNLOAD_ATTEMPTS || error instanceof BadRequestException) {
          throw error;
        }

        this.logger.warn(`Google Drive download of ${file.name} interrupted, retrying: ${error}`);
        await sleep(DRIVE_RETRY_DELAY_MS * attempts);
      } finally {
        clearInterval(cancelCheck);
      }
    }
  }

  private async getDriveClient(): Promise<GoogleDriveClient> {
    const { googleDrive } = await this.getConfig({ withCache: true });
    if (!googleDrive.enabled || !googleDrive.clientId || !googleDrive.clientSecret) {
      throw new BadRequestException('The Google Drive import is not configured');
    }

    return { clientId: googleDrive.clientId, clientSecret: googleDrive.clientSecret };
  }

  private async getDriveAccessToken(userId: string) {
    const client = await this.getDriveClient();
    const account = await this.getDriveAccount(userId);
    if (!account?.refreshToken) {
      throw new BadRequestException('Google Drive is not connected');
    }

    try {
      return await this.googleDriveRepository.refreshAccessToken(client, account.refreshToken);
    } catch (error) {
      if (error instanceof GoogleDriveApiError && error.isInvalidGrant) {
        await this.removeDriveAccount(userId);
        throw new BadRequestException('The Google Drive connection expired, connect Google Drive again');
      }
      throw error;
    }
  }

  private async getDriveAccounts() {
    return (await this.systemMetadataRepository.get(SystemMetadataKey.GoogleDriveAccounts)) ?? {};
  }

  private async getDriveAccount(userId: string): Promise<GoogleDriveAccount | undefined> {
    const accounts = await this.getDriveAccounts();
    return accounts[userId];
  }

  private async updateDriveAccount(userId: string, update: (account?: GoogleDriveAccount) => GoogleDriveAccount) {
    const accounts = await this.getDriveAccounts();
    await this.systemMetadataRepository.set(SystemMetadataKey.GoogleDriveAccounts, {
      ...accounts,
      [userId]: update(accounts[userId]),
    });
  }

  private async removeDriveAccount(userId: string) {
    const accounts = await this.getDriveAccounts();
    delete accounts[userId];
    await this.systemMetadataRepository.set(SystemMetadataKey.GoogleDriveAccounts, accounts);
  }

  private mapFile(file: GooglePhotosImportFile, uploaded: number): GooglePhotosImportFileDto {
    return { id: file.id, name: file.name, size: file.size, uploaded, fromDrive: !!file.driveFileId };
  }

  private assertEditable(state: GooglePhotosImportState) {
    if (!EDITABLE_STATUSES.has(state.status)) {
      throw new BadRequestException('The import is in progress');
    }
  }

  private async mapState(userId: string, state: GooglePhotosImportState): Promise<GooglePhotosImportResponseDto> {
    const files = await Promise.all(
      state.files.map(async (file) =>
        this.mapFile(file, await this.getUploadedSize(this.getFilePath(userId, file.id))),
      ),
    );
    const { googleDrive } = await this.getConfig({ withCache: true });
    const account = await this.getDriveAccount(userId);
    return {
      status: state.status,
      files,
      imported: state.imported ?? [],
      progress: state.progress,
      error: state.error,
      startedAt: state.startedAt,
      finishedAt: state.finishedAt,
      drive: {
        available: googleDrive.enabled && !!googleDrive.clientId && !!googleDrive.clientSecret,
        connected: !!account?.refreshToken,
        email: account?.refreshToken ? account.email : undefined,
      },
    };
  }

  private async getUploadedSize(path: string) {
    try {
      const { size } = await this.storageRepository.stat(path);
      return size;
    } catch {
      return 0;
    }
  }

  private getFolder(userId: string) {
    return join(StorageCore.getMediaLocation(), IMPORT_FOLDER, userId);
  }

  private getFilePath(userId: string, fileId: string) {
    return join(this.getFolder(userId), `${fileId}.zip`);
  }

  private async removeFolder(userId: string) {
    await this.storageRepository.unlinkDir(this.getFolder(userId), { recursive: true, force: true });
  }

  private async getState(userId: string): Promise<GooglePhotosImportState> {
    const all = await this.systemMetadataRepository.get(SystemMetadataKey.GooglePhotosImports);
    return all?.[userId] ?? emptyState();
  }

  private async setState(userId: string, state: GooglePhotosImportState) {
    const all = (await this.systemMetadataRepository.get(SystemMetadataKey.GooglePhotosImports)) ?? {};
    await this.systemMetadataRepository.set(SystemMetadataKey.GooglePhotosImports, { ...all, [userId]: state });
  }
}
