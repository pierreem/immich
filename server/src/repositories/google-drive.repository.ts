import { Injectable } from '@nestjs/common';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

export type GoogleDriveClient = { clientId: string; clientSecret: string };

export type GoogleDriveFile = { id: string; name: string; size: number; createdTime: string };

export type GoogleDriveTokens = { accessToken: string; refreshToken?: string };

export const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';

const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const DRIVE_URL = 'https://www.googleapis.com/drive/v3';
const TAKEOUT_QUERY =
  "name contains 'takeout' and trashed = false and mimeType != 'application/vnd.google-apps.folder'";
const TAKEOUT_NAME = /^takeout-.*\.zip$/i;

export class GoogleDriveApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }

  get isInvalidGrant() {
    return this.message.includes('invalid_grant');
  }
}

type DriveFileResponse = { id: string; name: string; size?: string; createdTime: string };

@Injectable()
export class GoogleDriveRepository {
  constructor(private logger: LoggingRepository) {
    this.logger.setContext(GoogleDriveRepository.name);
  }

  getAuthorizeUrl(client: GoogleDriveClient, redirectUri: string, state: string) {
    const params = new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: GOOGLE_DRIVE_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      state,
    });
    return `${AUTHORIZE_URL}?${params}`;
  }

  async exchangeCode(client: GoogleDriveClient, redirectUri: string, code: string): Promise<GoogleDriveTokens> {
    const result = await this.requestToken({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code,
    });
    return { accessToken: result.access_token, refreshToken: result.refresh_token };
  }

  async refreshAccessToken(client: GoogleDriveClient, refreshToken: string): Promise<string> {
    const result = await this.requestToken({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    return result.access_token;
  }

  async revoke(token: string) {
    try {
      await fetch(REVOKE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }),
      });
    } catch (error) {
      this.logger.warn(`Unable to revoke the Google Drive token: ${error}`);
    }
  }

  async getEmail(accessToken: string): Promise<string | undefined> {
    const about = await this.get<{ user?: { emailAddress?: string } }>(accessToken, '/about?fields=user(emailAddress)');
    return about.user?.emailAddress;
  }

  async listTakeoutFiles(accessToken: string): Promise<GoogleDriveFile[]> {
    const files: GoogleDriveFile[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({
        q: TAKEOUT_QUERY,
        fields: 'nextPageToken, files(id, name, size, createdTime)',
        orderBy: 'createdTime desc, name',
        pageSize: '1000',
      });
      if (pageToken) {
        params.set('pageToken', pageToken);
      }

      const page = await this.get<{ files: DriveFileResponse[]; nextPageToken?: string }>(
        accessToken,
        `/files?${params}`,
      );
      files.push(
        ...page.files
          .filter((file) => file.size !== undefined && TAKEOUT_NAME.test(file.name))
          .map((file) => this.mapFile(file)),
      );
      pageToken = page.nextPageToken;
    } while (pageToken);

    return files;
  }

  async getFile(accessToken: string, fileId: string): Promise<GoogleDriveFile> {
    const file = await this.get<DriveFileResponse>(
      accessToken,
      `/files/${encodeURIComponent(fileId)}?fields=id,name,size,createdTime`,
    );
    return this.mapFile(file);
  }

  async download(accessToken: string, fileId: string, offset: number, signal: AbortSignal): Promise<Readable> {
    const response = await fetch(`${DRIVE_URL}/files/${encodeURIComponent(fileId)}?alt=media`, {
      headers: { Authorization: `Bearer ${accessToken}`, Range: `bytes=${offset}-` },
      signal,
    });
    if (!response.ok || !response.body) {
      throw new GoogleDriveApiError(response.status, await response.text());
    }

    if (offset > 0 && response.status !== 206) {
      await response.body.cancel();
      throw new GoogleDriveApiError(response.status, 'Google Drive ignored the requested byte range');
    }

    return Readable.fromWeb(response.body as WebReadableStream<Uint8Array>);
  }

  private mapFile(file: DriveFileResponse): GoogleDriveFile {
    return { id: file.id, name: file.name, size: Number(file.size ?? 0), createdTime: file.createdTime };
  }

  private async get<T>(accessToken: string, path: string): Promise<T> {
    const response = await fetch(`${DRIVE_URL}${path}`, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!response.ok) {
      throw new GoogleDriveApiError(response.status, await response.text());
    }

    return (await response.json()) as T;
  }

  private async requestToken(body: Record<string, string>) {
    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body),
    });
    if (!response.ok) {
      throw new GoogleDriveApiError(response.status, await response.text());
    }

    return (await response.json()) as { access_token: string; refresh_token?: string };
  }
}
