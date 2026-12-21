import { asMutation, queryClient } from '#lib/queries/client.ts';
import { QueryKeys } from '#lib/queries/query-keys.ts';
import { connectTvDevice, disconnectTvDevice, getTvDevices, updateTvDevice } from '@immich/sdk';
import { queryOptions } from '@tanstack/svelte-query';

const invalidateTvDevices = () => queryClient.invalidateQueries({ queryKey: QueryKeys.tvDevices() });

export const getTvDevicesQuery = () =>
  queryOptions({
    queryKey: QueryKeys.tvDevices(),
    queryFn: ({ signal }) => getTvDevices({ signal }),
  });

export const connectTvDeviceMutation = () =>
  asMutation(connectTvDevice, {
    onSuccess: invalidateTvDevices,
    meta: { success: { toast: 'tv_connected' }, error: { toast: 'errors.unable_to_connect_tv' } },
  });

export const updateTvDeviceMutation = () =>
  asMutation(updateTvDevice, {
    onSettled: invalidateTvDevices,
    meta: { success: { toast: 'tv_album_updated' }, error: { toast: 'errors.unable_to_update_tv' } },
  });

export const disconnectTvDeviceMutation = () =>
  asMutation(disconnectTvDevice, {
    onSettled: invalidateTvDevices,
    meta: { success: { toast: 'tv_disconnected' }, error: { toast: 'errors.unable_to_disconnect_tv' } },
  });
