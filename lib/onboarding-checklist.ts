import { supabaseAdminEngine } from './supabase-server';
import crypto from 'crypto';
import { notifyUser } from './notify';

// =====================================================================================
// TENANT ONBOARDING CHECKLIST — shared scoping, history and notifications.
//
// Kept out of route.ts because Next.js only allows HTTP handlers there. `/api/admin/*` is
// AUTHENTICATED, not AUTHORIZED: every caller must be scoped here by `tenants.owner_id` for
// owners/building admins, and by `x-rentmaster-tenant-id` for tenants. Never trust an id from
// the request body. All three tables are created by ADD_ONBOARDING_CHECKLIST.sql.
// =====================================================================================

export type ItemStatus = 'pending' | 'submitted' | 'confirmed' | 'rerequested' | 'deleted';
export type SubmissionType = 'file' | 'physical_handover' | 'both';
export type RequestType = 'photo' | 'hard_copy' | 'both';

export const MAX_NOTE = 1000;
export const MAX_TITLE = 200;

export const DEFAULT_TEMPLATE_ITEMS = [
  'Rental Deed',
  'DMP Tenant Information Form',
  'NID copies',
  'Passport photos',
  'Utility / meter notes',
  'Clarifications',
];

export function cleanText(value: unknown, max = MAX_TITLE): string {
  return String(value ?? '').trim().slice(0, max);
}

/** Verify this owner (or building admin for their own spaces) actually owns the tenant. */
export async function ownerOwnsTenant(ownerId: string, tenantId: string): Promise<boolean> {
  const { data } = await supabaseAdminEngine
    .from('tenants').select('id, name, owner_id')
    .eq('id', tenantId).eq('owner_id', ownerId).maybeSingle();
  return !!data;
}

/** Append an immutable history row. Never throw — the main write already succeeded. */
export async function recordHistory(row: {
  itemId: string;
  tenantId: string;
  actorId: string;
  actorRole: string;
  action: 'created' | 'submitted' | 'confirmed' | 'rerequested'
        | 'delete_requested' | 'delete_approved' | 'delete_rejected';
  version: number;
  submissionType?: SubmissionType | null;
  fileUrl?: string | null;
  fileName?: string | null;
  note?: string | null;
  reason?: string | null;
}): Promise<void> {
  try {
    const { error } = await supabaseAdminEngine.from('onboarding_item_history').insert([{
      id: crypto.randomUUID(),
      item_id: row.itemId,
      tenant_id: row.tenantId,
      actor_id: row.actorId,
      actor_role: row.actorRole,
      action: row.action,
      version: row.version,
      submission_type: row.submissionType ?? null,
      file_url: row.fileUrl ?? null,
      file_name: row.fileName ?? null,
      note: row.note ?? null,
      reason: row.reason ?? null,
    }]);
    if (error) console.error('[onboarding] history insert failed (non-fatal):', error.message);
  } catch (err) {
    console.error('[onboarding] history insert crashed (non-fatal):', err);
  }
}

/** Notify the counterparty. Fire-and-forget, never fail the underlying action. */
export function notifyChange(args: {
  to: string;
  audience: 'owner' | 'tenant';
  title: string;
  body: string;
  tag: string;
}): void {
  void notifyUser({
    userId: args.to,
    audience: args.audience,
    title: args.title,
    body: args.body,
    tag: args.tag,
    actionUrl: args.audience === 'owner' ? '/owner#onboarding' : '/tenant#onboarding',
  });
}
