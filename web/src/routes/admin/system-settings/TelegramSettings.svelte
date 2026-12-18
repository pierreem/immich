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

  const query = createPreloadedQuery(getAdminConfigQuery);
  const config = $derived(query.data);

  let configToEdit = $state(cloneDeep(config));

  const setupSteps = $derived([
    $t('admin.telegram_setup_create'),
    $t('admin.telegram_setup_privacy'),
    $t('admin.telegram_setup_link'),
    $t('admin.telegram_setup_commands'),
  ]);
</script>

<div>
  <div in:fade={{ duration: 500 }}>
    <form autocomplete="off" onsubmit={(event) => event.preventDefault()}>
      <div class="ms-4 mt-4 flex flex-col gap-4">
        <div class="rounded-2xl border border-gray-200 p-4 dark:border-gray-700">
          <Text fontWeight="semi-bold">{$t('admin.telegram_setup_title')}</Text>
          <ol class="mt-2 list-decimal space-y-1 ps-5">
            {#each setupSteps as step (step)}
              <li><Text size="small">{step}</Text></li>
            {/each}
          </ol>
          <Text size="small" color="muted" class="mt-2">{$t('admin.telegram_setup_limits')}</Text>
        </div>

        <SettingSwitch
          title={$t('admin.telegram_enable_description')}
          key="telegram.enabled"
          bind:checked={configToEdit.telegram.enabled}
        />

        <SettingInputField
          inputType={SettingInputFieldType.PASSWORD}
          label={$t('admin.telegram_bot_token')}
          description={$t('admin.telegram_bot_token_description')}
          key="telegram.botToken"
          bind:value={configToEdit.telegram.botToken}
          required={configToEdit.telegram.enabled}
          disabled={!configToEdit.telegram.enabled}
          isEdited={configToEdit.telegram.botToken !== config.telegram.botToken}
        />

        <SettingInputField
          inputType={SettingInputFieldType.TEXT}
          label={$t('admin.telegram_api_url')}
          description={$t('admin.telegram_api_url_description')}
          key="telegram.apiUrl"
          bind:value={configToEdit.telegram.apiUrl}
          placeholder="https://api.telegram.org"
          disabled={!configToEdit.telegram.enabled}
          isEdited={configToEdit.telegram.apiUrl !== config.telegram.apiUrl}
        />

        <SystemConfigButtonRow bind:configToEdit keys={['telegram']} />
      </div>
    </form>
  </div>
</div>
