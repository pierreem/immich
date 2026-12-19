<script lang="ts">
  import { locale } from '#lib/stores/preferences.store.ts';
  import { uploadRequest } from '#lib/utils.ts';
  import { getBytesWithUnit } from '#lib/utils/byte-units.ts';
  import { handleError } from '#lib/utils/handle-error.ts';
  import {
    GooglePhotosImportStatus,
    addGooglePhotosImportFile,
    authorizeGoogleDrive,
    disconnectGoogleDrive,
    getBaseUrl,
    getGoogleDriveFiles,
    getGooglePhotosImport,
    importGoogleDriveFiles,
    removeGooglePhotosImportFile,
    resetGooglePhotosImport,
    startGooglePhotosImport,
    type GoogleDriveFileDto,
    type GooglePhotosImportFileDto,
    type GooglePhotosImportResponseDto,
  } from '@immich/sdk';
  import { Alert, Button, Heading, Icon, IconButton, Link, LoadingSpinner, Text } from '@immich/ui';
  import {
    mdiCheckCircleOutline,
    mdiDeleteOutline,
    mdiGoogleDrive,
    mdiLaptop,
    mdiOpenInNew,
    mdiRefresh,
    mdiUpload,
  } from '@mdi/js';
  import { onDestroy, onMount } from 'svelte';
  import { t } from 'svelte-i18n';
  import { fade } from 'svelte/transition';
  import { page } from '$app/state';

  const TAKEOUT_URL = 'https://takeout.google.com/settings/takeout/custom/photos';
  const CHUNK_SIZE = 32 * 1024 * 1024;
  const POLL_INTERVAL_MS = 3000;
  const MAX_CHUNK_ATTEMPTS = 5;
  const DRIVE_CALLBACK_PATH = '/api/google-photos-import/drive/callback';

  type ImportMethod = 'upload' | 'drive';

  let importState = $state<GooglePhotosImportResponseDto>();
  let liveProgress = $state<Record<string, number>>({});
  let isUploading = $state(false);
  let fileInput = $state<HTMLInputElement>();
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let selectedMethod = $state<ImportMethod>();
  let driveFiles = $state<GoogleDriveFileDto[]>();
  let selectedDriveFileIds = $state<string[]>([]);
  let isLoadingDriveFiles = $state(false);
  let isStartingDriveImport = $state(false);

  const driveCallbackResult = page.url.searchParams.get('googleDrive');
  const isActive = $derived(
    importState?.status === GooglePhotosImportStatus.Queued ||
      importState?.status === GooglePhotosImportStatus.Running ||
      importState?.status === GooglePhotosImportStatus.Downloading,
  );
  const drive = $derived(importState?.drive);
  const method = $derived<ImportMethod>(
    selectedMethod ?? (drive?.connected || importState?.files.some((file) => file.fromDrive) ? 'drive' : 'upload'),
  );
  const isAlreadyImported = (file: GoogleDriveFileDto) =>
    (importState?.imported ?? []).some(({ name, size }) => name === file.name && size === file.size);
  const files = $derived(importState?.files ?? []);
  const importedFiles = $derived(
    [...(importState?.imported ?? [])].sort(
      (a, b) => b.importedAt.localeCompare(a.importedAt) || a.name.localeCompare(b.name, undefined, { numeric: true }),
    ),
  );
  const isReady = $derived(!isUploading && files.length > 0 && files.every((file) => file.uploaded === file.size));
  const canStart = $derived(
    !isUploading && files.length > 0 && files.every((file) => file.fromDrive || file.uploaded === file.size),
  );

  const formatBytes = (bytes: number) => {
    const [value, unit] = getBytesWithUnit(bytes);
    return `${value} ${unit}`;
  };

  const formatDate = (date: string) => new Date(date).toLocaleDateString($locale, { dateStyle: 'medium' });

  const getUploaded = (file: GooglePhotosImportFileDto) => liveProgress[file.id] ?? file.uploaded;

  const load = async () => {
    try {
      importState = await getGooglePhotosImport();
    } catch (error) {
      handleError(error, $t('google_photos_import_error_loading'));
    }
  };

  const uploadFile = async (entry: GooglePhotosImportFileDto, file: File) => {
    let offset = entry.uploaded;
    let attempts = 0;
    while (offset < file.size) {
      const start = offset;
      try {
        const { data } = await uploadRequest<GooglePhotosImportFileDto>({
          url: `${getBaseUrl()}/google-photos-import/files/${entry.id}?offset=${start}`,
          method: 'PUT',
          data: file.slice(start, start + CHUNK_SIZE, 'application/octet-stream'),
          onUploadProgress: (event) => (liveProgress[entry.id] = start + event.loaded),
        });
        offset = data.uploaded;
        attempts = 0;
      } catch (error) {
        attempts++;
        if (attempts >= MAX_CHUNK_ATTEMPTS) {
          throw error;
        }

        const current = await getGooglePhotosImport();
        offset = current.files.find(({ id }) => id === entry.id)?.uploaded ?? offset;
      }
      liveProgress[entry.id] = offset;
    }
  };

  const handleFiles = async (selected: FileList | null) => {
    if (!selected || selected.length === 0) {
      return;
    }

    isUploading = true;
    let isUploadComplete = false;
    try {
      for (const file of selected) {
        const existing = files.find(({ name, size }) => name === file.name && size === file.size);
        const entry =
          existing ??
          (await addGooglePhotosImportFile({
            googlePhotosImportFileCreateDto: { name: file.name, size: file.size },
          }));
        if (!existing) {
          await load();
        }
        await uploadFile(entry, file);
      }
      isUploadComplete = true;
    } catch (error) {
      handleError(error, $t('google_photos_import_error_upload'));
    } finally {
      isUploading = false;
      liveProgress = {};
      if (fileInput) {
        fileInput.value = '';
      }
      await load();
    }

    if (isUploadComplete && isReady) {
      await handleStart();
    }
  };

  const handleRemove = async (id: string) => {
    try {
      await removeGooglePhotosImportFile({ id });
    } catch (error) {
      handleError(error, $t('google_photos_import_error_remove'));
    }
    await load();
  };

  const handleStart = async () => {
    try {
      importState = await startGooglePhotosImport();
    } catch (error) {
      handleError(error, $t('google_photos_import_error_start'));
    }
  };

  const loadDriveFiles = async () => {
    isLoadingDriveFiles = true;
    try {
      driveFiles = await getGoogleDriveFiles();
      selectedDriveFileIds = driveFiles.filter((file) => !isAlreadyImported(file)).map(({ id }) => id);
    } catch (error) {
      handleError(error, $t('google_photos_import_drive_error_list'));
      await load();
    } finally {
      isLoadingDriveFiles = false;
    }
  };

  const handleDriveConnect = async () => {
    try {
      const { url } = await authorizeGoogleDrive({
        googleDriveAuthorizeDto: { redirectUri: `${location.origin}${DRIVE_CALLBACK_PATH}` },
      });
      location.assign(url);
    } catch (error) {
      handleError(error, $t('google_photos_import_drive_error_connect'));
    }
  };

  const handleDriveDisconnect = async () => {
    try {
      await disconnectGoogleDrive();
      driveFiles = undefined;
    } catch (error) {
      handleError(error, $t('google_photos_import_drive_error_disconnect'));
    }
    await load();
  };

  const toggleDriveFile = (id: string) => {
    selectedDriveFileIds = selectedDriveFileIds.includes(id)
      ? selectedDriveFileIds.filter((selectedId) => selectedId !== id)
      : [...selectedDriveFileIds, id];
  };

  const handleDriveImport = async () => {
    isStartingDriveImport = true;
    try {
      importState = await importGoogleDriveFiles({ googleDriveImportDto: { fileIds: selectedDriveFileIds } });
    } catch (error) {
      handleError(error, $t('google_photos_import_drive_error_import'));
    } finally {
      isStartingDriveImport = false;
    }
  };

  const handleReset = async () => {
    try {
      await resetGooglePhotosImport();
    } catch (error) {
      handleError(error, $t('google_photos_import_error_reset'));
    }
    await load();
  };

  onMount(async () => {
    pollTimer = setInterval(() => {
      if (isActive) {
        void load();
      }
    }, POLL_INTERVAL_MS);
    await load();
    if (drive?.connected && method === 'drive') {
      await loadDriveFiles();
    }
  });

  onDestroy(() => clearInterval(pollTimer));
</script>

<section class="my-4">
  <div class="flex flex-col gap-6 sm:ms-8" in:fade={{ duration: 500 }}>
    <Text size="small">{$t('google_photos_import_description')}</Text>

    {#if driveCallbackResult === 'error'}
      <Alert color="danger" title={$t('google_photos_import_drive_connect_failed')} />
    {/if}

    {#if !importState}
      <LoadingSpinner />
    {:else if isActive}
      <div class="flex flex-col gap-3">
        <div class="flex items-center gap-3">
          <LoadingSpinner />
          <Heading size="tiny">
            {#if importState.status === GooglePhotosImportStatus.Downloading}
              {$t('google_photos_import_drive_downloading')}
            {:else if importState.status === GooglePhotosImportStatus.Queued}
              {$t('google_photos_import_queued')}
            {:else}
              {$t('google_photos_import_running')}
            {/if}
          </Heading>
        </div>
        {#if importState.status === GooglePhotosImportStatus.Downloading}
          {#each files as file (file.id)}
            <div class="flex flex-col gap-1">
              <div class="flex justify-between gap-2 text-sm">
                <span class="truncate">{file.name}</span>
                <span class="shrink-0 text-gray-500">{formatBytes(file.uploaded)} / {formatBytes(file.size)}</span>
              </div>
              <div class="h-2 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700">
                <div
                  class="h-full rounded-full bg-immich-primary dark:bg-immich-dark-primary"
                  style:width="{Math.round((file.uploaded / file.size) * 100)}%"
                ></div>
              </div>
            </div>
          {/each}
        {:else if importState.progress}
          <Text size="small">
            {$t('google_photos_import_progress', {
              values: {
                found: importState.progress.found,
                uploaded: importState.progress.uploaded,
                errors: importState.progress.errors,
              },
            })}
          </Text>
        {/if}
        <Text size="small" color="muted">{$t('google_photos_import_running_hint')}</Text>
        {#if importState.status === GooglePhotosImportStatus.Downloading}
          <div>
            <Button size="small" shape="round" variant="outline" onclick={handleReset}>
              {$t('google_photos_import_drive_cancel')}
            </Button>
          </div>
        {/if}
      </div>
    {:else if importState.status === GooglePhotosImportStatus.Completed}
      <Alert color="success" title={$t('google_photos_import_completed')}>
        {#if importState.progress}
          {$t('google_photos_import_result', {
            values: {
              uploaded: importState.progress.uploaded,
              duplicates: importState.progress.duplicates,
              errors: importState.progress.errors,
            },
          })}
        {/if}
        {#if method === 'drive'}
          <Text size="small" class="mt-2">{$t('google_photos_import_drive_cleanup_hint')}</Text>
        {/if}
      </Alert>
      <div>
        <Button size="small" shape="round" onclick={handleReset}>{$t('google_photos_import_new')}</Button>
      </div>
    {:else}
      {#if importState.status === GooglePhotosImportStatus.Failed}
        <Alert color="danger" title={$t('google_photos_import_failed')}>
          <Text size="small">{$t('google_photos_import_failed_hint')}</Text>
          {#if importState.error}
            <pre class="mt-2 max-h-40 overflow-auto text-xs whitespace-pre-wrap">{importState.error}</pre>
          {/if}
        </Alert>
      {/if}

      <div class="flex flex-col gap-2">
        <Heading size="tiny">{$t('google_photos_import_choose_method')}</Heading>
        <div class="grid gap-3 md:grid-cols-2">
          <button
            type="button"
            class="flex flex-col gap-2 rounded-2xl border-2 p-4 text-start transition-colors {method === 'upload'
              ? 'border-immich-primary dark:border-immich-dark-primary'
              : 'border-gray-200 dark:border-gray-700'}"
            aria-pressed={method === 'upload'}
            onclick={() => (selectedMethod = 'upload')}
          >
            <span class="flex items-center gap-2 font-semibold">
              <Icon icon={mdiLaptop} size="20" />
              {$t('google_photos_import_method_upload')}
            </span>
            <Text size="small">{$t('google_photos_import_method_upload_description')}</Text>
            <Text size="small" color="muted">{$t('google_photos_import_method_upload_requirements')}</Text>
          </button>
          <button
            type="button"
            class="flex flex-col gap-2 rounded-2xl border-2 p-4 text-start transition-colors disabled:opacity-60 {method ===
            'drive'
              ? 'border-immich-primary dark:border-immich-dark-primary'
              : 'border-gray-200 dark:border-gray-700'}"
            aria-pressed={method === 'drive'}
            disabled={!drive?.available}
            onclick={() => {
              selectedMethod = 'drive';
              if (drive?.connected && !driveFiles) {
                void loadDriveFiles();
              }
            }}
          >
            <span class="flex items-center gap-2 font-semibold">
              <Icon icon={mdiGoogleDrive} size="20" />
              {$t('google_photos_import_method_drive')}
            </span>
            <Text size="small">{$t('google_photos_import_method_drive_description')}</Text>
            <Text size="small" color="muted">{$t('google_photos_import_method_drive_requirements')}</Text>
            {#if !drive?.available}
              <Text size="small" color="muted">{$t('google_photos_import_method_drive_unavailable')}</Text>
            {/if}
          </button>
        </div>
      </div>

      <div class="flex flex-col gap-2">
        <Heading size="tiny">{$t('google_photos_import_step_export')}</Heading>
        <ol class="ms-5 list-decimal text-sm">
          <li>
            <Link href={TAKEOUT_URL} target="_blank" rel="noopener noreferrer">
              {$t('google_photos_import_open_takeout')}
            </Link>
          </li>
          <li>{$t('google_photos_import_takeout_select')}</li>
          {#if method === 'drive'}
            <li>{$t('google_photos_import_takeout_format_drive')}</li>
            <li>{$t('google_photos_import_takeout_wait_drive')}</li>
          {:else}
            <li>{$t('google_photos_import_takeout_format')}</li>
            <li>{$t('google_photos_import_takeout_wait')}</li>
          {/if}
        </ol>
        <div>
          <Button size="small" shape="round" leadingIcon={mdiOpenInNew} href={TAKEOUT_URL} target="_blank">
            Google Takeout
          </Button>
        </div>
      </div>

      {#if method === 'drive'}
        <div class="flex flex-col gap-2">
          <Heading size="tiny">{$t('google_photos_import_step_drive_connect')}</Heading>
          {#if drive?.connected}
            <div class="flex flex-wrap items-center gap-3">
              <Text size="small">
                {$t('google_photos_import_drive_connected', { values: { email: drive.email ?? '' } })}
              </Text>
              <Button size="small" shape="round" variant="outline" onclick={handleDriveDisconnect}>
                {$t('google_photos_import_drive_disconnect')}
              </Button>
            </div>
          {:else}
            <Text size="small">{$t('google_photos_import_drive_connect_hint')}</Text>
            <div>
              <Button size="small" shape="round" leadingIcon={mdiGoogleDrive} onclick={handleDriveConnect}>
                {$t('google_photos_import_drive_connect')}
              </Button>
            </div>
          {/if}
        </div>

        {#if drive?.connected}
          <div class="flex flex-col gap-2">
            <div class="flex items-center gap-2">
              <Heading size="tiny">{$t('google_photos_import_step_drive_select')}</Heading>
              <IconButton
                icon={mdiRefresh}
                shape="round"
                variant="ghost"
                color="secondary"
                aria-label={$t('refresh')}
                disabled={isLoadingDriveFiles}
                onclick={loadDriveFiles}
              />
            </div>
            {#if isLoadingDriveFiles || !driveFiles}
              <LoadingSpinner />
            {:else if driveFiles.length === 0}
              <Text size="small" color="muted">{$t('google_photos_import_drive_no_files')}</Text>
            {:else}
              <ul class="flex max-h-64 flex-col gap-1 overflow-auto text-sm">
                {#each driveFiles as file (file.id)}
                  <li>
                    <label class="flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={selectedDriveFileIds.includes(file.id)}
                        onchange={() => toggleDriveFile(file.id)}
                      />
                      <span class="grow truncate">{file.name}</span>
                      {#if isAlreadyImported(file)}
                        <span class="shrink-0 text-success">{$t('google_photos_import_drive_already_imported')}</span>
                      {/if}
                      <span class="shrink-0 text-gray-500">
                        {formatBytes(file.size)} · {formatDate(file.createdTime)}
                      </span>
                    </label>
                  </li>
                {/each}
              </ul>
              <Text size="small" color="muted">{$t('google_photos_import_drive_import_hint')}</Text>
              <div>
                <Button
                  size="small"
                  shape="round"
                  disabled={selectedDriveFileIds.length === 0 || isStartingDriveImport || isUploading}
                  onclick={handleDriveImport}
                >
                  {$t('google_photos_import_drive_import', { values: { count: selectedDriveFileIds.length } })}
                </Button>
              </div>
            {/if}
          </div>
        {/if}
      {:else}
        <div class="flex flex-col gap-2">
          <Heading size="tiny">{$t('google_photos_import_step_upload')}</Heading>
          <Text size="small">{$t('google_photos_import_upload_hint')}</Text>
          <input
            bind:this={fileInput}
            type="file"
            accept=".zip,application/zip"
            multiple
            class="hidden"
            onchange={(event) => handleFiles(event.currentTarget.files)}
          />
          <div>
            <Button
              size="small"
              shape="round"
              leadingIcon={mdiUpload}
              disabled={isUploading}
              onclick={() => fileInput?.click()}
            >
              {$t('google_photos_import_choose_files')}
            </Button>
          </div>
        </div>
      {/if}

      {#if files.length > 0}
        <div class="flex flex-col gap-2">
          <Heading size="tiny">{$t('google_photos_import_pending_files')}</Heading>
          {#each files as file (file.id)}
            {const uploaded = $derived(getUploaded(file))}
            <div class="flex items-center gap-3">
              <div class="flex grow flex-col gap-1">
                <div class="flex justify-between gap-2 text-sm">
                  <span class="flex items-center gap-1 truncate">
                    {#if file.fromDrive}
                      <Icon icon={mdiGoogleDrive} size="14" class="shrink-0" />
                    {/if}
                    {file.name}
                  </span>
                  <span class="shrink-0 text-gray-500">{formatBytes(uploaded)} / {formatBytes(file.size)}</span>
                </div>
                <div class="h-2 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700">
                  <div
                    class="h-full rounded-full bg-immich-primary dark:bg-immich-dark-primary"
                    style:width="{Math.round((uploaded / file.size) * 100)}%"
                  ></div>
                </div>
                {#if uploaded < file.size && !isUploading && !file.fromDrive}
                  <Text size="tiny" color="muted">{$t('google_photos_import_resume_hint')}</Text>
                {/if}
              </div>
              <IconButton
                icon={mdiDeleteOutline}
                shape="round"
                variant="ghost"
                color="secondary"
                aria-label={$t('remove')}
                disabled={isUploading}
                onclick={() => handleRemove(file.id)}
              />
            </div>
          {/each}

          <div class="flex gap-2">
            <Button size="small" shape="round" disabled={!canStart} onclick={handleStart}>
              {importState.status === GooglePhotosImportStatus.Failed
                ? $t('google_photos_import_retry')
                : $t('google_photos_import_start')}
            </Button>
            <Button size="small" shape="round" variant="outline" disabled={isUploading} onclick={handleReset}>
              {$t('google_photos_import_delete_all')}
            </Button>
          </div>
          <Text size="small" color="muted">{$t('google_photos_import_start_hint')}</Text>
        </div>
      {/if}
    {/if}

    {#if importedFiles.length > 0}
      <div class="flex flex-col gap-2">
        <Heading size="tiny">
          {$t('google_photos_import_imported_files', { values: { count: importedFiles.length } })}
        </Heading>
        <ul class="flex max-h-64 flex-col gap-1 overflow-auto text-sm">
          {#each importedFiles as file (file.name + file.size)}
            <li class="flex items-center gap-2">
              <Icon icon={mdiCheckCircleOutline} size="16" class="shrink-0 text-success" />
              <span class="grow truncate">{file.name}</span>
              <span class="shrink-0 text-gray-500">{formatBytes(file.size)} · {formatDate(file.importedAt)}</span>
            </li>
          {/each}
        </ul>
      </div>
    {/if}
  </div>
</section>
