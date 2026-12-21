<script lang="ts">
  import Combobox, { type ComboBoxOption } from '#lib/components/shared-components/Combobox.svelte';
  import { getAllAlbumsQuery } from '#lib/queries/album.query.ts';
  import { createQuery, executeMutation } from '#lib/queries/client.ts';
  import {
    connectTvDeviceMutation,
    disconnectTvDeviceMutation,
    getTvDevicesQuery,
    updateTvDeviceMutation,
  } from '#lib/queries/tv.query.ts';
  import { locale } from '#lib/stores/preferences.store.ts';
  import type { TvDeviceResponseDto } from '@immich/sdk';
  import { Button, Field, Heading, Icon, IconButton, Input, LoadingSpinner, Text } from '@immich/ui';
  import { mdiDownload, mdiLinkOff, mdiTelevision } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { t } from 'svelte-i18n';
  import { fade } from 'svelte/transition';
  import { page } from '$app/state';

  const appPath = '/immich-tv.apk';

  const devicesQuery = createQuery(getTvDevicesQuery);
  const albumsQuery = createQuery(getAllAlbumsQuery);

  const devices = $derived(devicesQuery.data ?? []);
  const albumOptions = $derived.by(() => {
    const options = (albumsQuery.data ?? []).map(({ id, albumName }) => ({
      id,
      value: id,
      label: albumName || $t('unnamed_album'),
    }));
    options.sort((a, b) => a.label.localeCompare(b.label, $locale ?? undefined));
    return options;
  });

  let code = $state(page.url.searchParams.get('tvCode') ?? '');
  let selectedAlbum = $state<ComboBoxOption>();
  let isConnecting = $state(false);

  const canConnect = $derived(code.trim().length > 0 && !!selectedAlbum && !isConnecting);

  const getAlbumOption = ({ albumId }: TvDeviceResponseDto) =>
    albumOptions.find(({ id }) => id === albumId) ?? { value: albumId, label: $t('tv_album_unavailable') };

  const getLastSeen = ({ lastSeenAt }: TvDeviceResponseDto) =>
    lastSeenAt
      ? $t('tv_last_seen', {
          values: { date: DateTime.fromISO(lastSeenAt).toRelative({ locale: $locale ?? undefined }) ?? '' },
        })
      : $t('tv_never_seen');

  const handleConnect = async (event: Event) => {
    event.preventDefault();
    if (!canConnect || !selectedAlbum) {
      return;
    }

    isConnecting = true;
    await executeMutation(connectTvDeviceMutation, [{ tvDeviceCreateDto: { code, albumId: selectedAlbum.value } }], {
      onSuccess: () => {
        code = '';
        selectedAlbum = undefined;
      },
    });
    isConnecting = false;
  };

  const handleAlbumChange = (device: TvDeviceResponseDto, option?: ComboBoxOption) => {
    if (option && option.value !== device.albumId) {
      void executeMutation(updateTvDeviceMutation, [{ id: device.id, tvDeviceUpdateDto: { albumId: option.value } }]);
    }
  };

  const handleDisconnect = (device: TvDeviceResponseDto) =>
    executeMutation(disconnectTvDeviceMutation, [{ id: device.id }], {
      confirm: { prompt: $t('tv_disconnect_confirmation', { values: { name: device.name } }) },
    });
</script>

<section class="my-4" in:fade={{ duration: 500 }}>
  <div class="flex flex-col gap-8 sm:ms-8">
    {#if devicesQuery.isPending || albumsQuery.isPending}
      <LoadingSpinner />
    {:else}
      {#each devices as device (device.id)}
        <div class="flex flex-col gap-3">
          <div class="flex items-center gap-3">
            <Icon icon={mdiTelevision} size="28" class="shrink-0 text-primary" />
            <div class="min-w-0 grow">
              <Text fontWeight="medium" class="truncate">{device.name}</Text>
              <Text size="tiny" color="muted">{getLastSeen(device)}</Text>
            </div>
            <IconButton
              icon={mdiLinkOff}
              color="danger"
              variant="ghost"
              shape="round"
              aria-label={$t('tv_disconnect')}
              onclick={() => handleDisconnect(device)}
            />
          </div>
          <div class="max-w-sm">
            <Combobox
              label={$t('tv_album')}
              options={albumOptions}
              selectedOption={getAlbumOption(device)}
              onSelect={(option) => handleAlbumChange(device, option)}
            />
          </div>
        </div>
      {/each}

      <form class="flex max-w-sm flex-col gap-4" onsubmit={handleConnect}>
        <div>
          <Heading size="tiny">{$t('tv_connect')}</Heading>
          <Text size="small" color="muted">{$t('tv_connect_description')}</Text>
        </div>
        <Field label={$t('tv_code')}>
          <Input bind:value={code} autocomplete="off" autocapitalize="characters" maxlength={20} />
        </Field>
        <Combobox
          label={$t('tv_album')}
          placeholder={$t('tv_choose_album')}
          options={albumOptions}
          bind:selectedOption={selectedAlbum}
        />
        <Button type="submit" shape="round" class="self-start" disabled={!canConnect} loading={isConnecting}>
          {$t('connect')}
        </Button>
      </form>
    {/if}

    <div class="flex max-w-sm flex-col gap-4">
      <div>
        <Heading size="tiny">{$t('tv_app')}</Heading>
        <Text size="small" color="muted">
          {$t('tv_app_description', { values: { url: `${page.url.host}${appPath}` } })}
        </Text>
      </div>
      <Button href={appPath} download leadingIcon={mdiDownload} shape="round" color="secondary" class="self-start">
        {$t('download')}
      </Button>
    </div>
  </div>
</section>
