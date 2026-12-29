import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { supabaseAdminEngine } from '@/lib/supabase-server';
import { apiError } from '@/lib/api-response';
import { assertOwnerCanWrite } from '@/lib/subscription';
import { isTenantLoginBlocked } from '@/lib/tenant-access';
import {
  MAX_NOTE, cleanText, recordHistory, notifyChange, type SubmissionType,
} from '@/lib/onboarding-checklist';

// =====================================================================================
// ONE ONBOARDING ITEM — submit, confirm, re-request.
//
// PATCH body { action: 'submit' | 'confirm' | 'rerequest' | 'request_delete' | 'cancel_delete', ... }
//   submit        (tenant only): { submissionType, fileUrl?, fileName?, note? }
//   confirm       (owner only):  { note? } — timestamped; locks current version
//   rerequest     (owner only):  { reason } — works on 'submitted' OR a previously 'confirmed' item
//   request_delete(owner only):  { reason } — flags a duplicate/wrong item for super-admin approval
//   cancel_delete (owner only):  withdraws a pending delete request
// =====================================================================================

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ itemId: string }> }) {
  try {
    const { itemId: id } = await params;
    const ownerId = request.headers.get('x-rentmaster-uid');
    const tenantId = request.headers.get('x-rentmaster-tenant-id');
    if (!ownerId && !tenantId) return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });

    const body = await request.json();
    const action = String(body?.action || '');

    const query = supabaseAdminEngine.from('onboarding_items').select('*').eq('id', id);
    const { data: item } = await (tenantId
      ? query.eq('tenant_id', tenantId)
      : query.eq('owner_id', ownerId!)).maybeSingle();
    if (!item) return NextResponse.json({ error: 'Checklist item not found.' }, { status: 404 });

    const now = new Date().toISOString();

    if (tenantId) {
      if (action !== 'submit') {
        return NextResponse.json({ error: 'Tenants may only submit checklist items.' }, { status: 403 });
      }
      const { data: own } = await supabaseAdminEngine
        .from('tenants').select('property_id, allow_login_unassigned')
        .eq('id', tenantId).maybeSingle();
      if (!own || isTenantLoginBlocked(own)) {
        return NextResponse.json({ error: 'Your account is not linked to a property right now. Please contact your landlord.' }, { status: 403 });
      }

      // A confirmed item is locked until the owner explicitly re-requests it; a deleted item is
      // gone from the workflow (it stays visible to the tenant as "Deleted by owner").
      if (item.status === 'confirmed') {
        return NextResponse.json({ error: 'This item is already confirmed. Ask your landlord to re-request it.' }, { status: 409 });
      }
      if (item.status === 'deleted') {
        return NextResponse.json({ error: 'This item was deleted by the owner.' }, { status: 409 });
      }
      // The owner decides what proof is required: 'photo', 'hard_copy' or 'both'. Pre-migration
      // rows without request_type default to 'photo'. For 'both', BOTH controls are mandatory.
      const requestedType = ['photo', 'hard_copy', 'both'].includes(item.request_type)
        ? item.request_type : 'photo';
      const wantsPhoto = requestedType === 'photo' || requestedType === 'both';
      const wantsHardCopy = requestedType === 'hard_copy' || requestedType === 'both';
      const fileUrl = wantsPhoto ? cleanText(body?.fileUrl, 1000) : null;
      const hardCopy = body?.hardCopy === true;
      if (wantsPhoto && !fileUrl) {
        return NextResponse.json({ error: 'Upload a photo or file first.' }, { status: 400 });
      }
      if (wantsHardCopy && !hardCopy) {
        return NextResponse.json({ error: 'Confirm the hard-copy handover as well.' }, { status: 400 });
      }
      const submissionType: SubmissionType = wantsPhoto && wantsHardCopy
        ? 'both' : wantsPhoto ? 'file' : 'physical_handover';
      // Same submission type / file may be re-submitted for a rerequested item; bump version only
      // when the owner asked for a fresh copy, not on ordinary edits of a pending submission.
      const nextVersion = item.status === 'rerequested' ? Number(item.version) + 1 : Number(item.version);
      const note = cleanText(body?.note, MAX_NOTE) || null;

      const { data: updated, error } = await supabaseAdminEngine.from('onboarding_items').update({
        submission_type: submissionType,
        file_url: fileUrl,
        file_name: wantsPhoto ? cleanText(body?.fileName, 200) || null : null,
        hard_copy_confirmed: wantsHardCopy,
        hard_copy_at: wantsHardCopy ? now : null,
        status: 'submitted',
        version: nextVersion,
        note,
        submitted_at: now,
        updated_at: now,
      }).eq('id', id).eq('tenant_id', tenantId).select('*').single();
      if (error) return apiError(request, error);

      await recordHistory({
        itemId: id, tenantId, actorId: tenantId, actorRole: 'tenant', action: 'submitted',
        version: nextVersion, submissionType, fileUrl,
        fileName: updated.file_name, note,
      });
      notifyChange({
        to: String(item.owner_id), audience: 'owner',
        title: 'Tenant submitted an onboarding item',
        body: `${item.title} is ready for your confirmation.`,
        tag: `onboarding-submit-${id}`,
      });
      return NextResponse.json({ success: true, data: updated }, { status: 200 });
    }

    // --- Owner actions --------------------------------------------------------------
    const guard = await assertOwnerCanWrite(request.headers.get('x-rentmaster-role'), ownerId);
    if (!guard.ok) return NextResponse.json(guard.body, { status: guard.status });
    const role = request.headers.get('x-rentmaster-role') || 'owner';

    if (action === 'confirm') {
      if (item.status !== 'submitted' && item.status !== 'rerequested') {
        return NextResponse.json({ error: 'Only a submitted item can be confirmed.' }, { status: 409 });
      }
      const note = cleanText(body?.note, MAX_NOTE) || null;
      const { data: updated, error } = await supabaseAdminEngine.from('onboarding_items').update({
        status: 'confirmed', confirmed_at: now, confirmed_by: ownerId, note, updated_at: now,
      }).eq('id', id).eq('owner_id', ownerId!).select('*').single();
      if (error) return apiError(request, error);

      await recordHistory({
        itemId: id, tenantId: String(item.tenant_id), actorId: ownerId!, actorRole: role,
        action: 'confirmed', version: Number(item.version), note,
      });
      notifyChange({
        to: String(item.tenant_id), audience: 'tenant',
        title: 'Owner confirmed an onboarding item',
        body: `${item.title} has been confirmed.`,
        tag: `onboarding-confirm-${id}`,
      });
      return NextResponse.json({ success: true, data: updated }, { status: 200 });
    }

    if (action === 'rerequest') {
      // Works on 'submitted' OR an already-'confirmed' item (fresh copy / clarification later).
      if (item.status !== 'submitted' && item.status !== 'confirmed' && item.status !== 'rerequested') {
        return NextResponse.json({ error: 'Nothing has been submitted for this item yet.' }, { status: 409 });
      }
      const reason = cleanText(body?.reason, MAX_NOTE);
      if (!reason) {
        return NextResponse.json({ error: 'Give a reason for the re-request.' }, { status: 400 });
      }
      const nextVersion = Number(item.version) + 1;
      const { data: updated, error } = await supabaseAdminEngine.from('onboarding_items').update({
        status: 'rerequested',
        version: nextVersion,
        rerequest_reason: reason,
        rerequested_at: now,
        rerequested_by: ownerId,
        updated_at: now,
      }).eq('id', id).eq('owner_id', ownerId!).select('*').single();
      if (error) return apiError(request, error);

      await recordHistory({
        itemId: id, tenantId: String(item.tenant_id), actorId: ownerId!, actorRole: role,
        action: 'rerequested', version: nextVersion, reason,
      });
      notifyChange({
        to: String(item.tenant_id), audience: 'tenant',
        title: 'Owner requested an onboarding item again',
        body: `${item.title}: ${reason}`,
        tag: `onboarding-rerequest-${id}`,
      });
      return NextResponse.json({ success: true, data: updated }, { status: 200 });
    }

    if (action === 'set_request_type') {
      const requestType = body?.request_type;
      if (!['photo', 'hard_copy', 'both'].includes(requestType)) {
        return NextResponse.json({ error: 'Choose photo, hard copy, or both.' }, { status: 400 });
      }
      if (item.status === 'deleted') {
        return NextResponse.json({ error: 'This item is already deleted.' }, { status: 409 });
      }
      const nextVersion = Number(item.version) + 1;
      const reason = cleanText(body?.reason, MAX_NOTE)
        || `Owner changed the required proof to ${requestType}.`;
      const { data: updated, error } = await supabaseAdminEngine.from('onboarding_items').update({
        request_type: requestType,
        status: 'pending',
        submission_type: requestType === 'hard_copy' ? 'physical_handover' : 'file',
        file_url: null,
        file_name: null,
        hard_copy_confirmed: false,
        hard_copy_at: null,
        submitted_at: null,
        confirmed_at: null,
        confirmed_by: null,
        rerequest_reason: reason,
        rerequested_at: now,
        rerequested_by: ownerId,
        version: nextVersion,
        updated_at: now,
      }).eq('id', id).eq('owner_id', ownerId!).select('*').single();
      if (error) {
        if (error.code === 'PGRST204' || error.code === '42703') {
          return NextResponse.json({
            success: false,
            error: 'Request types need ADD_ONBOARDING_REQUEST_TYPES.sql to be run first.',
          }, { status: 409 });
        }
        return apiError(request, error);
      }
      await recordHistory({
        itemId: id, tenantId: String(item.tenant_id), actorId: ownerId!, actorRole: role,
        action: 'rerequested', version: nextVersion, reason,
      });
      notifyChange({
        to: String(item.tenant_id), audience: 'tenant',
        title: 'Owner changed what is required for an onboarding item',
        body: `${item.title}: ${reason}`,
        tag: `onboarding-type-${id}`,
      });
      return NextResponse.json({ success: true, data: updated }, { status: 200 });
    }

    if (action === 'request_delete' || action === 'cancel_delete') {
      if (item.status === 'deleted') {
        return NextResponse.json({ error: 'This item is already deleted.' }, { status: 409 });
      }
      const reason = cleanText(body?.reason, MAX_NOTE);
      if (action === 'request_delete') {
        if (!reason) {
          return NextResponse.json({ error: 'Give a reason for deleting this item.' }, { status: 400 });
        }
        if (item.delete_requested) {
          return NextResponse.json({ error: 'A delete request is already pending for this item.' }, { status: 409 });
        }
      }
      const patch: Record<string, unknown> = {
        delete_requested: action === 'request_delete',
        delete_reason: action === 'request_delete' ? reason : null,
        delete_requested_at: action === 'request_delete' ? now : null,
        delete_requested_by: action === 'request_delete' ? ownerId : null,
        delete_rejection_reason: null,
        updated_at: now,
      };
      const { data: updated, error } = await supabaseAdminEngine.from('onboarding_items')
        .update(patch).eq('id', id).eq('owner_id', ownerId!).select('*').single();
      if (error) {
        if (error.code === 'PGRST204' || error.code === '42703') {
          return NextResponse.json({
            success: false,
            error: 'Delete requests need ADD_ONBOARDING_DELETE_REQUESTS.sql to be run first.',
          }, { status: 409 });
        }
        return apiError(request, error);
      }
      await recordHistory({
        itemId: id, tenantId: String(item.tenant_id), actorId: ownerId!, actorRole: role,
        action: 'delete_requested', version: Number(item.version), reason: reason || null,
      });
      return NextResponse.json({ success: true, data: updated }, { status: 200 });
    }

    return NextResponse.json({ error: 'Unknown action.' }, { status: 400 });
  } catch (err) {
    return apiError(request, err);
  }
}
