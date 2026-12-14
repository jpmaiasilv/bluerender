import { useEffect, useState } from 'react';
import { supabase } from '../supabase';
import { useAuth } from '../auth/AuthProvider';

export type ManagementAccess = 'loading' | 'allowed' | 'blocked';

/**
 * Whether the current organization may use Gestão (clients, projects/kanban,
 * financial). Asks the database the SAME question its security rules ask
 * (my_org_has_paid_plan — see supabase/migrations/20261214110000_management_paid_only.sql),
 * so the screen and the data access can never disagree.
 *
 * The database is what actually protects the data; this only decides what to
 * show. If the check itself fails (e.g. offline, or before that migration is
 * applied), it answers 'allowed' and lets the database decide — never locks a
 * paying customer out of the screen because of a transient error.
 */
const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; value: Promise<boolean> }>();

function check(organizationId: string): Promise<boolean> {
  const hit = cache.get(organizationId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = (async () => {
    if (!supabase) return true;
    const { data, error } = await supabase.rpc('my_org_has_paid_plan', { org: organizationId });
    if (error) {
      console.warn('[billing] could not check the paid plan; letting the database decide', error.message);
      cache.delete(organizationId);
      return true;
    }
    return data === true;
  })();
  cache.set(organizationId, { at: Date.now(), value });
  return value;
}

/** Forget cached answers (e.g. right after a successful checkout). */
export function invalidateManagementAccess(): void {
  cache.clear();
}

export function useManagementAccess(): ManagementAccess {
  const { currentOrganization } = useAuth();
  const organizationId = currentOrganization?.id ?? null;
  const [state, setState] = useState<{ orgId: string | null; access: ManagementAccess }>({ orgId: null, access: 'loading' });

  useEffect(() => {
    if (!organizationId) return;
    let alive = true;
    void check(organizationId).then((ok) => {
      if (alive) setState({ orgId: organizationId, access: ok ? 'allowed' : 'blocked' });
    });
    return () => {
      alive = false;
    };
  }, [organizationId]);

  if (!organizationId || state.orgId !== organizationId) return 'loading';
  return state.access;
}
