import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { supabaseAdminEngine } from '@/lib/supabase-server';
import { apiError } from '@/lib/api-response';
import { assertOwnerCanWrite } from '@/lib/subscription';
import { MAX_TITLE, cleanText } from '@/lib/onboarding-checklist';

// =====================================================================================
// OWNER ONBOARDING TEMPLATES — edit / delete one template.
// POST /api/admin/onboarding creates a template via { save_as_template }.
// Every query is scoped by owner_id = verified x-rentmaster-uid.
// =====================================================================================

async function ownerGuard(request: NextRequest): Promise<string | NextResponse> {
  const ownerId = request.headers.get('x-rentmaster-uid');
  if (!ownerId || request.headers.get('x-rentmaster-tenant-id')) {
    return NextResponse.json({ error: 'Only the owner can manage templates.' }, { status: 403 });
  }
  const guard = await assertOwnerCanWrite(request.headers.get('x-rentmaster-role'), ownerId);
  if (!guard.ok) return NextResponse.json(guard.body, { status: guard.status });
  return ownerId;
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ templateId: string }> }) {
  try {
    const owner = await ownerGuard(request);
    if (typeof owner !== 'string') return owner;
    const { templateId } = await params;
    const body = await request.json();

    const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (body?.name !== undefined) {
      const name = cleanText(body.name, 120);
      if (!name) return NextResponse.json({ error: 'Template name cannot be empty.' }, { status: 400 });
      updates.name = name;
    }
    if (Array.isArray(body?.items)) {
      const items = Array.from(new Set(body.items.map((x: unknown) => cleanText(x, MAX_TITLE)).filter(Boolean))).slice(0, 50);
      if (!items.length) return NextResponse.json({ error: 'Add at least one item.' }, { status: 400 });
      updates.items = items;
    }
    if (Object.keys(updates).length === 1) {
      return NextResponse.json({ error: 'Nothing to update.' }, { status: 400 });
    }

    const { data, error } = await supabaseAdminEngine.from('onboarding_templates')
      .update(updates).eq('id', templateId).eq('owner_id', owner)
      .select('*').single();
    if (error) {
      if (error.code === 'PGRST116') return NextResponse.json({ error: 'Template not found.' }, { status: 404 });
      return apiError(request, error);
    }
    return NextResponse.json({ success: true, data }, { status: 200 });
  } catch (err) {
    return apiError(request, err);
  }
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ templateId: string }> }) {
  try {
    const owner = await ownerGuard(request);
    if (typeof owner !== 'string') return owner;
    const { templateId } = await params;
    const { error } = await supabaseAdminEngine.from('onboarding_templates')
      .delete().eq('id', templateId).eq('owner_id', owner);
    if (error) return apiError(request, error);
    return NextResponse.json({ success: true }, { status: 200 });
  } catch (err) {
    return apiError(request, err);
  }
}
