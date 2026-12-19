<script lang="ts">
  import SettingInputField from '#lib/components/shared-components/settings/SettingInputField.svelte';
  import SettingSwitch from '#lib/components/shared-components/settings/SettingSwitch.svelte';
  import SystemConfigButtonRow from '#lib/components/shared-components/settings/SystemConfigButtonRow.svelte';
  import { SettingInputFieldType } from '#lib/constants.ts';
  import { createPreloadedQuery } from '#lib/queries/client.ts';
  import { getAdminConfigQuery } from '#lib/queries/config-admin.query.ts';
  import { Text } from '@immich/ui';
  import { cloneDeep } from 'lodash-es';
  import { t } from 'svelte-i18n';
  import { fade } from 'svelte/transition';

  const CALLBACK_PATH = '/api/google-photos-import/drive/callback';

  const query = createPreloadedQuery(getAdminConfigQuery);
  const config = $derived(query.data);

  let configToEdit = $state(cloneDeep(config));

  const redirectUri = `${location.origin}${CALLBACK_PATH}`;
  const setupSteps = $derived([
    $t('admin.google_drive_setup_project'),
    $t('admin.google_drive_setup_api'),
    $t('admin.google_drive_setup_consent'),
    $t('admin.google_drive_setup_scope'),
    $t('admin.google_drive_setup_client'),
    $t('admin.google_drive_setup_copy'),
  ]);
</script>

<div>
  <div in:fade={{ duration: 500 }}>
    <form autocomplete="off" onsubmit={(event) => event.preventDefault()}>
      <div class="ms-4 mt-4 flex flex-col gap-4">
        <div class="rounded-2xl border border-gray-200 p-4 dark:border-gray-700">
          <Text fontWeight="semi-bold">{$t('admin.google_drive_setup_title')}</Text>
          <ol class="mt-2 list-decimal space-y-1 ps-5">
            {#each setupSteps as step (step)}
              <li><Text size="small">{step}</Text></li>
            {/each}
          </ol>
          <code class="mt-2 block rounded-lg bg-gray-100 p-2 text-xs break-all select-all dark:bg-gray-800">
            {redirectUri}
          </code>
        </div>

        <SettingSwitch
          title={$t('admin.google_drive_enable_description')}
          key="googleDrive.enabled"
          bind:checked={configToEdit.googleDrive.enabled}
        />

        <SettingInputField
          inputType={SettingInputFieldType.TEXT}
          label={$t('admin.google_drive_client_id')}
          description={$t('admin.google_drive_client_id_description')}
          key="googleDrive.clientId"
          bind:value={configToEdit.googleDrive.clientId}
          required={configToEdit.googleDrive.enabled}
          disabled={!configToEdit.googleDrive.enabled}
          isEdited={configToEdit.googleDrive.clientId !== config.googleDrive.clientId}
        />

        <SettingInputField
          inputType={SettingInputFieldType.PASSWORD}
          label={$t('admin.google_drive_client_secret')}
          description={$t('admin.google_drive_client_secret_description')}
          key="googleDrive.clientSecret"
          bind:value={configToEdit.googleDrive.clientSecret}
          required={configToEdit.googleDrive.enabled}
          disabled={!configToEdit.googleDrive.enabled}
          isEdited={configToEdit.googleDrive.clientSecret !== config.googleDrive.clientSecret}
        />

        <SystemConfigButtonRow bind:configToEdit keys={['googleDrive']} />
      </div>
    </form>
  </div>
</div>
