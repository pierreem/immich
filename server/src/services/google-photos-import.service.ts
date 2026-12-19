import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnJob } from 'src/decorators.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import {
  GooglePhotosImportFileCreateDto,
  GooglePhotosImportFileDto,
  GooglePhotosImportResponseDto,
} from 'src/dtos/google-photos-import.dto.js';
import { mapNotification } from 'src/dtos/notification.dto.js';
import {
  GooglePhotosImportStatus,
  JobName,
  JobStatus,
  NotificationLevel,
  NotificationType,
  Permission,
  QueueName,
  SystemMetadataKey,
} from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import type {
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

    return { ...file, uploaded: 0 };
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

    return { ...file, uploaded: size };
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

    for (const file of state.files) {
      const uploaded = await this.getUploadedSize(this.getFilePath(auth.user.id, file.id));
      if (uploaded !== file.size) {
        throw new BadRequestException(`${file.name} is not fully uploaded yet`);
      }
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
    });
    const notification = mapNotification(item);
    this.websocketRepository.clientSend('on_notification', userId, notification);
    await this.eventRepository.emit('NotificationCreate', { userId, notification });
  }

  private assertEditable(state: GooglePhotosImportState) {
    if (!EDITABLE_STATUSES.has(state.status)) {
      throw new BadRequestException('The import is in progress');
    }
  }

  private async mapState(userId: string, state: GooglePhotosImportState): Promise<GooglePhotosImportResponseDto> {
    const files = await Promise.all(
      state.files.map(async (file) => ({
        ...file,
        uploaded: await this.getUploadedSize(this.getFilePath(userId, file.id)),
      })),
    );
    return { ...state, files, imported: state.imported ?? [] };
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
