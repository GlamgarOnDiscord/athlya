/**
 * `/dashboard/rooms`: the rooms of the studio (issue #748), in the
 * Configuration group. Admins and managers (`rooms.manage`): `canOpenRoute`
 * gates the page, and the API's `requireCapability('rooms.manage')` and RLS
 * stay the authoritative checks. The client `<RoomsAdmin>` holds the header, the
 * list and the dialogs.
 */
import { RoomsAdmin } from './RoomsAdmin';

import type { Metadata } from 'next';
import type { ReactElement } from 'react';

export const metadata: Metadata = { title: 'Salles' };

export default function RoomsPage(): ReactElement {
  return <RoomsAdmin />;
}
