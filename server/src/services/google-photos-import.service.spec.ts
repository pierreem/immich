import { BadRequestException, ConflictException } from '@nestjs/common';
import { IncomingMessage } from 'node:http';
import { PassThrough, Readable, Writable } from 'node:stream';
import { StorageCore } from 'src/cores/storage.core.js';
import { GooglePhotosImportStatus, JobName, JobStatus, NotificationLevel, SystemMetadataKey } from 'src/enum.js';
import { GoogleDriveApiError } from 'src/repositories/google-drive.repository.js';
import {
  GooglePhotosImportService,
  IMMICH_GO_COMMAND,
  parseImmichGoProgress,
  parseImmichGoReport,
} from 'src/services/google-photos-import.service.js';
import { GooglePhotosImportState } from 'src/types.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const FILE_ID = '0123abcd-0000-4000-8000-000000000001';
const DRIVE_FILE_ID = 'drive-file-1';
const REDIRECT_URI = 'https://photos.example.com/api/google-photos-import/drive/callback';
const NO_DRIVE = { available: false, connected: false };

const driveState = (status = GooglePhotosImportStatus.Downloading): GooglePhotosImportState => ({
  status,
  files: [{ id: FILE_ID, name: 'takeout-001.zip', size: 100, driveFileId: DRIVE_FILE_ID }],
});

const IMMICH_GO_REPORT = `Immich read 100%, Assets found: 3, Upload errors: 0, Uploaded 2

Asset Tracking Report:
=====================
Total Assets:          3  (2.0 KB)
  Processed:           2  (1.3 KB)
  Discarded:           1  (674 B)
  Errors:              0  (0 B)

Asset Lifecycle (PROCESSED):
  uploaded successfully              :       2  (1.3 KB)
  metadata updated                   :       2

Asset Lifecycle (DISCARDED):
  discarded local duplicate          :       1  (674 B)
  server has duplicate               :       4  (1 MB)
`;

describe(GooglePhotosImportService.name, () => {
  let sut: GooglePhotosImportService;
  let mocks: ServiceMocks;
  let store: Record<string, unknown>;

  const auth = AuthFactory.create();
  const folder = `/data/google-photos-import/${auth.user.id}`;
  const filePath = `${folder}/${FILE_ID}.zip`;
  const userState = () =>
    (store[SystemMetadataKey.GooglePhotosImports] as Record<string, GooglePhotosImportState> | undefined)?.[
      auth.user.id
    ];
  const setUserState = (state: GooglePhotosImportState) => {
    store[SystemMetadataKey.GooglePhotosImports] = { [auth.user.id]: state };
  };
  const connect = () => {
    store[SystemMetadataKey.GoogleDriveAccounts] = {
      [auth.user.id]: { refreshToken: 'refresh-token', email: 'me@example.com' },
    };
  };
  const uploadedState = (status = GooglePhotosImportStatus.Pending): GooglePhotosImportState => ({
    status,
    files: [{ id: FILE_ID, name: 'takeout-001.zip', size: 100 }],
  });

  beforeAll(() => {
    StorageCore.setMediaLocation('/data');
  });

  beforeEach(() => {
    ({ sut, mocks } = newTestService(GooglePhotosImportService));

    store = {};
    mocks.systemMetadata.get.mockImplementation((key) => Promise.resolve((store[key] as any) ?? null));
    mocks.systemMetadata.set.mockImplementation((key, value) => {
      store[key] = value;
      return Promise.resolve();
    });
    mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
    mocks.storage.createOrOverwriteFile.mockResolvedValue();
    mocks.storage.unlinkDir.mockResolvedValue();
    mocks.crypto.randomUUID.mockReturnValue(FILE_ID);
    mocks.crypto.randomBytesAsText.mockReturnValue('secret');
    mocks.crypto.hashSha256.mockReturnValue(Buffer.from('hashed'));
    mocks.apiKey.create.mockResolvedValue({ id: 'api-key-id' } as any);
    mocks.apiKey.delete.mockResolvedValue();
    mocks.user.get.mockResolvedValue(auth.user as any);
    mocks.notification.create.mockResolvedValue({
      id: 'notification-id',
      createdAt: new Date(),
      level: NotificationLevel.Success,
      type: 'Custom',
      title: 'title',
      description: 'description',
      data: null,
      readAt: null,
    } as any);
  });

  it('should work', () => {
    expect(sut).toBeDefined();
  });

  describe(parseImmichGoProgress.name, () => {
    it('should read the last progress line', () => {
      expect(
        parseImmichGoProgress(
          'Immich read 100%, Assets found: 3, Upload errors: 0, Uploaded 1  Immich read 100%, Assets found: 3, Upload errors: 1, Uploaded 2',
        ),
      ).toEqual({ found: 3, errors: 1, uploaded: 2 });
    });

    it('should ignore other output', () => {
      expect(parseImmichGoProgress('Log file: run.log')).toBeUndefined();
    });
  });

  describe(parseImmichGoReport.name, () => {
    it('should read the counts of the final report', () => {
      expect(parseImmichGoReport(IMMICH_GO_REPORT)).toEqual({ found: 2, uploaded: 2, duplicates: 4, errors: 0 });
    });
  });

  describe('getStatus', () => {
    it('should return an empty pending import by default', async () => {
      await expect(sut.getStatus(auth)).resolves.toEqual({
        status: GooglePhotosImportStatus.Pending,
        files: [],
        imported: [],
        drive: NO_DRIVE,
      });
    });

    it('should report how many bytes of each archive were received', async () => {
      setUserState(uploadedState());
      mocks.storage.stat.mockResolvedValue({ size: 40 } as any);

      await expect(sut.getStatus(auth)).resolves.toEqual({
        status: GooglePhotosImportStatus.Pending,
        files: [{ id: FILE_ID, name: 'takeout-001.zip', size: 100, uploaded: 40, fromDrive: false }],
        imported: [],
        drive: NO_DRIVE,
      });
      expect(mocks.storage.stat).toHaveBeenCalledWith(filePath);
    });
  });

  describe('addFile', () => {
    it('should create an empty archive file', async () => {
      await expect(sut.addFile(auth, { name: 'takeout-001.zip', size: 100 })).resolves.toEqual({
        id: FILE_ID,
        name: 'takeout-001.zip',
        size: 100,
        uploaded: 0,
        fromDrive: false,
      });

      expect(mocks.storage.mkdirSync).toHaveBeenCalledWith(folder);
      expect(mocks.storage.createOrOverwriteFile).toHaveBeenCalledWith(filePath, Buffer.alloc(0));
      expect(userState()?.files).toEqual([{ id: FILE_ID, name: 'takeout-001.zip', size: 100 }]);
    });

    it('should start a new import after a completed one and keep the imported archives', async () => {
      const imported = [{ name: 'takeout-000.zip', size: 50, importedAt: '2026-12-01T00:00:00.000Z' }];
      setUserState({ status: GooglePhotosImportStatus.Completed, files: [], imported });

      await sut.addFile(auth, { name: 'takeout-001.zip', size: 100 });

      expect(mocks.storage.unlinkDir).toHaveBeenCalledWith(folder, { recursive: true, force: true });
      expect(userState()?.status).toBe(GooglePhotosImportStatus.Pending);
      expect(userState()?.imported).toEqual(imported);
    });

    it('should refuse new archives while an import is running', async () => {
      setUserState(uploadedState(GooglePhotosImportStatus.Running));

      await expect(sut.addFile(auth, { name: 'takeout-002.zip', size: 100 })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('uploadChunk', () => {
    it('should append the chunk at the current offset', async () => {
      setUserState(uploadedState());
      mocks.storage.stat.mockResolvedValueOnce({ size: 0 } as any).mockResolvedValueOnce({ size: 5 } as any);
      const written = new PassThrough();
      mocks.storage.createWriteStream.mockReturnValue(written);

      const result = await sut.uploadChunk(auth, FILE_ID, 0, Readable.from([Buffer.from('hello')]) as IncomingMessage);

      expect(mocks.storage.createWriteStream).toHaveBeenCalledWith(filePath, { flags: 'a' });
      expect(result.uploaded).toBe(5);
    });

    it('should reject a chunk at the wrong offset', async () => {
      setUserState(uploadedState());
      mocks.storage.stat.mockResolvedValue({ size: 10 } as any);

      await expect(
        sut.uploadChunk(auth, FILE_ID, 0, Readable.from([Buffer.from('hello')]) as IncomingMessage),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.storage.createWriteStream).not.toHaveBeenCalled();
    });
  });

  describe('start', () => {
    it('should queue the import once every archive is uploaded', async () => {
      setUserState(uploadedState());

      await sut.start(auth);

      expect(userState()?.status).toBe(GooglePhotosImportStatus.Queued);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.GooglePhotosImport,
        data: { userId: auth.user.id },
      });
    });

    it('should refuse to start with an incomplete archive', async () => {
      setUserState(uploadedState());
      mocks.storage.stat.mockResolvedValue({ size: 50 } as any);

      await expect(sut.start(auth)).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('should refuse to start without archives', async () => {
      await expect(sut.start(auth)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('reset', () => {
    it('should delete the archives and forget the import', async () => {
      setUserState(uploadedState(GooglePhotosImportStatus.Failed));

      await sut.reset(auth);

      expect(mocks.storage.unlinkDir).toHaveBeenCalledWith(folder, { recursive: true, force: true });
      expect(userState()).toBeUndefined();
    });

    it('should keep the list of imported archives', async () => {
      const imported = [{ name: 'takeout-000.zip', size: 50, importedAt: '2026-12-01T00:00:00.000Z' }];
      setUserState({ ...uploadedState(), imported });

      await sut.reset(auth);

      expect(userState()).toEqual({ status: GooglePhotosImportStatus.Pending, files: [], imported });
    });

    it('should not reset a running import', async () => {
      setUserState(uploadedState(GooglePhotosImportStatus.Running));

      await expect(sut.reset(auth)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('handleImport', () => {
    it('should run immich-go with a temporary API key and clean up after a success', async () => {
      setUserState({
        ...uploadedState(GooglePhotosImportStatus.Queued),
        imported: [
          { name: 'takeout-000.zip', size: 50, importedAt: '2026-12-01T00:00:00.000Z' },
          { name: 'takeout-001.zip', size: 100, importedAt: '2026-12-01T00:00:00.000Z' },
        ],
      });
      mocks.process.runCommand.mockImplementation((_command, _args, onOutput) => {
        onOutput('Immich read 100%, Assets found: 3, Upload errors: 0, Uploaded 2');
        return Promise.resolve({ exitCode: 0, output: IMMICH_GO_REPORT });
      });

      await expect(sut.handleImport({ userId: auth.user.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.apiKey.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: auth.user.id, key: Buffer.from('hashed'), permissions: ['all'] }),
      );
      expect(mocks.process.runCommand).toHaveBeenCalledWith(
        IMMICH_GO_COMMAND,
        expect.arrayContaining(['upload', 'from-google-photos', '--api-key=secret', '--no-ui', filePath]),
        expect.any(Function),
      );
      expect(mocks.apiKey.delete).toHaveBeenCalledWith(auth.user.id, 'api-key-id');
      expect(mocks.storage.unlinkDir).toHaveBeenCalledWith(folder, { recursive: true, force: true });
      expect(userState()).toEqual(
        expect.objectContaining({
          status: GooglePhotosImportStatus.Completed,
          files: [],
          imported: [
            { name: 'takeout-000.zip', size: 50, importedAt: '2026-12-01T00:00:00.000Z' },
            { name: 'takeout-001.zip', size: 100, importedAt: expect.any(String) },
          ],
          progress: { found: 2, uploaded: 2, duplicates: 4, errors: 0 },
        }),
      );
      expect(userState()?.imported?.[1].importedAt).not.toBe('2026-12-01T00:00:00.000Z');
      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: auth.user.id, level: NotificationLevel.Success }),
      );
      expect(mocks.event.emit).toHaveBeenCalledWith('NotificationCreate', expect.anything());
    });

    it('should keep the archives and report the error after a failure', async () => {
      setUserState(uploadedState(GooglePhotosImportStatus.Queued));
      mocks.process.runCommand.mockResolvedValue({ exitCode: 1, output: 'Error: server unreachable' });

      await expect(sut.handleImport({ userId: auth.user.id })).resolves.toBe(JobStatus.Failed);

      expect(mocks.apiKey.delete).toHaveBeenCalledWith(auth.user.id, 'api-key-id');
      expect(mocks.storage.unlinkDir).not.toHaveBeenCalled();
      expect(userState()).toEqual(
        expect.objectContaining({
          status: GooglePhotosImportStatus.Failed,
          files: uploadedState().files,
          error: 'Error: server unreachable',
        }),
      );
      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({ level: NotificationLevel.Error }),
      );
    });

    it('should skip an import that was not started', async () => {
      setUserState(uploadedState());

      await expect(sut.handleImport({ userId: auth.user.id })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.process.runCommand).not.toHaveBeenCalled();
    });
  });

  describe('Google Drive', () => {
    const driveConfig = { googleDrive: { enabled: true, clientId: 'client-id', clientSecret: 'client-secret' } };

    beforeEach(() => {
      store[SystemMetadataKey.SystemConfig] = driveConfig;
      mocks.googleDrive.refreshAccessToken.mockResolvedValue('access-token');
    });

    it('should report the Drive connection', async () => {
      connect();

      await expect(sut.getStatus(auth)).resolves.toEqual(
        expect.objectContaining({ drive: { available: true, connected: true, email: 'me@example.com' } }),
      );
    });

    it('should start the authorization with a one-time state', async () => {
      mocks.googleDrive.getAuthorizeUrl.mockReturnValue('https://accounts.google.com/consent');

      await expect(sut.authorizeDrive(auth, { redirectUri: REDIRECT_URI })).resolves.toEqual({
        url: 'https://accounts.google.com/consent',
      });

      expect(mocks.googleDrive.getAuthorizeUrl).toHaveBeenCalledWith(
        { clientId: 'client-id', clientSecret: 'client-secret' },
        REDIRECT_URI,
        'secret',
      );
      expect(store[SystemMetadataKey.GoogleDriveAccounts]).toEqual({
        [auth.user.id]: expect.objectContaining({ pendingState: 'secret', pendingRedirectUri: REDIRECT_URI }),
      });
    });

    it('should refuse another redirect path', async () => {
      await expect(sut.authorizeDrive(auth, { redirectUri: 'https://evil.example.com/steal' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('should refuse to connect when the administrator did not configure it', async () => {
      store[SystemMetadataKey.SystemConfig] = {};

      await expect(sut.authorizeDrive(auth, { redirectUri: REDIRECT_URI })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('should save the refresh token when Google calls back', async () => {
      store[SystemMetadataKey.GoogleDriveAccounts] = {
        [auth.user.id]: {
          pendingState: 'state',
          pendingRedirectUri: REDIRECT_URI,
          pendingExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      };
      mocks.googleDrive.exchangeCode.mockResolvedValue({ accessToken: 'access', refreshToken: 'refresh' });
      mocks.googleDrive.getEmail.mockResolvedValue('me@example.com');

      await expect(sut.handleDriveCallback({ code: 'code', state: 'state' })).resolves.toBe(
        'https://photos.example.com/user-settings?isOpen=google-photos-import&googleDrive=connected',
      );
      expect(mocks.googleDrive.exchangeCode).toHaveBeenCalledWith(expect.anything(), REDIRECT_URI, 'code');
      expect(store[SystemMetadataKey.GoogleDriveAccounts]).toEqual({
        [auth.user.id]: { refreshToken: 'refresh', email: 'me@example.com' },
      });
    });

    it('should reject an unknown state', async () => {
      await expect(sut.handleDriveCallback({ code: 'code', state: 'unknown' })).resolves.toBe(
        '/user-settings?isOpen=google-photos-import&googleDrive=error',
      );
      expect(mocks.googleDrive.exchangeCode).not.toHaveBeenCalled();
    });

    it('should reject an expired state', async () => {
      store[SystemMetadataKey.GoogleDriveAccounts] = {
        [auth.user.id]: {
          pendingState: 'state',
          pendingRedirectUri: REDIRECT_URI,
          pendingExpiresAt: new Date(Date.now() - 1000).toISOString(),
        },
      };

      await expect(sut.handleDriveCallback({ code: 'code', state: 'state' })).resolves.toContain('googleDrive=error');
      expect(mocks.googleDrive.exchangeCode).not.toHaveBeenCalled();
    });

    it('should disconnect and revoke the token', async () => {
      connect();
      mocks.googleDrive.revoke.mockResolvedValue();

      await sut.disconnectDrive(auth);

      expect(mocks.googleDrive.revoke).toHaveBeenCalledWith('refresh-token');
      expect(store[SystemMetadataKey.GoogleDriveAccounts]).toEqual({});
    });

    it('should forget an expired connection', async () => {
      connect();
      mocks.googleDrive.refreshAccessToken.mockRejectedValue(
        new GoogleDriveApiError(400, '{"error": "invalid_grant"}'),
      );

      await expect(sut.getDriveFiles(auth)).rejects.toBeInstanceOf(BadRequestException);
      expect(store[SystemMetadataKey.GoogleDriveAccounts]).toEqual({});
    });

    it('should queue the download of the selected archives', async () => {
      connect();
      mocks.googleDrive.getFile.mockResolvedValue({
        id: DRIVE_FILE_ID,
        name: 'takeout-001.zip',
        size: 100,
        createdTime: '2026-12-01T00:00:00.000Z',
      });

      const result = await sut.importDriveFiles(auth, { fileIds: [DRIVE_FILE_ID] });

      expect(result.status).toBe(GooglePhotosImportStatus.Downloading);
      expect(result.files).toEqual([expect.objectContaining({ name: 'takeout-001.zip', fromDrive: true })]);
      expect(mocks.storage.createOrOverwriteFile).toHaveBeenCalledWith(filePath, Buffer.alloc(0));
      expect(userState()?.files).toEqual([
        { id: FILE_ID, name: 'takeout-001.zip', size: 100, driveFileId: DRIVE_FILE_ID },
      ]);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.GooglePhotosDriveDownload,
        data: { userId: auth.user.id },
      });
    });

    it('should refuse a file that is not a Takeout archive', async () => {
      connect();
      mocks.googleDrive.getFile.mockResolvedValue({
        id: DRIVE_FILE_ID,
        name: 'holidays.zip',
        size: 100,
        createdTime: '2026-12-01T00:00:00.000Z',
      });

      await expect(sut.importDriveFiles(auth, { fileIds: [DRIVE_FILE_ID] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('should download the missing bytes, then queue the import', async () => {
      connect();
      setUserState(driveState());
      mocks.storage.stat.mockResolvedValueOnce({ size: 40 } as any).mockResolvedValue({ size: 100 } as any);
      mocks.googleDrive.download.mockResolvedValue(Readable.from([Buffer.alloc(60)]));
      mocks.storage.createWriteStream.mockReturnValue(new Writable({ write: (_chunk, _encoding, done) => done() }));

      await expect(sut.handleDriveDownload({ userId: auth.user.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.googleDrive.download).toHaveBeenCalledWith('access-token', DRIVE_FILE_ID, 40, expect.anything());
      expect(mocks.storage.createWriteStream).toHaveBeenCalledWith(filePath, { flags: 'a' });
      expect(userState()?.status).toBe(GooglePhotosImportStatus.Queued);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.GooglePhotosImport,
        data: { userId: auth.user.id },
      });
    });

    it('should report a failed download', async () => {
      connect();
      setUserState(driveState());
      mocks.storage.stat.mockResolvedValue({ size: 0 } as any);
      mocks.googleDrive.refreshAccessToken.mockRejectedValue(
        new GoogleDriveApiError(400, '{"error": "invalid_grant"}'),
      );

      await expect(sut.handleDriveDownload({ userId: auth.user.id })).resolves.toBe(JobStatus.Failed);

      expect(userState()).toEqual(
        expect.objectContaining({ status: GooglePhotosImportStatus.Failed, error: expect.stringContaining('expired') }),
      );
      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({ level: NotificationLevel.Error }),
      );
    });

    it('should resume the download when retrying', async () => {
      connect();
      setUserState(driveState(GooglePhotosImportStatus.Failed));
      mocks.storage.stat.mockResolvedValue({ size: 40 } as any);

      await expect(sut.start(auth)).resolves.toEqual(
        expect.objectContaining({ status: GooglePhotosImportStatus.Downloading }),
      );
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.GooglePhotosDriveDownload,
        data: { userId: auth.user.id },
      });
    });

    it('should resume downloads and imports interrupted by a restart', async () => {
      store[SystemMetadataKey.GooglePhotosImports] = {
        'user-1': driveState(),
        'user-2': driveState(GooglePhotosImportStatus.Running),
        'user-3': driveState(GooglePhotosImportStatus.Completed),
      };

      await sut.onBootstrap();

      expect(mocks.job.queue).toHaveBeenCalledTimes(2);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.GooglePhotosDriveDownload,
        data: { userId: 'user-1' },
      });
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.GooglePhotosImport, data: { userId: 'user-2' } });
    });
  });
});
