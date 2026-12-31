import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { sql } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { resolveBranchId } from '@/lib/defaultBranch';
import { generateReceiptMessage } from '@/lib/whatsapp';
import { getDefaultReceiptSmsTemplate, renderSmsTemplate } from '@/lib/esms';
import { smsProvider } from '@/lib/sms';
import { generateReceiptNumber } from '@/lib/utils';
import { resolveInflowAccount, labelForAccountType } from '@/lib/accounts';

// GET /api/visits - List visits for the salon
export async function GET(request: NextRequest) {
  try {
    const user = await getCurrentUser();
    
    if (!user) {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }
    
    const searchParams = request.nextUrl.searchParams;
    const date = searchParams.get('date');
    const fromDate = searchParams.get('from_date');
    const toDate = searchParams.get('to_date');
    const clientId = searchParams.get('client_id');
    const paymentMethod = searchParams.get('payment_method');
    const search = searchParams.get('search');
    const paginated = searchParams.get('paginated') === 'true';
    const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10));
    const pageSize = Math.min(100, Math.max(1, parseInt(searchParams.get('pageSize') || '20', 10)));
    const limit = parseInt(searchParams.get('limit') || '50');

    // Resolve date range
    let fromISO: string | null = null;
    let toISO: string | null = null;
    if (fromDate && toDate) { fromISO = `${fromDate}T00:00:00.000Z`; toISO = `${toDate}T23:59:59.999Z`; }
    else if (fromDate) { fromISO = `${fromDate}T00:00:00.000Z`; }
    else if (date === 'today') { fromISO = new Date().toISOString().split('T')[0] + 'T00:00:00.000Z'; }
    else if (date === 'week') { const d = new Date(); d.setDate(d.getDate() - d.getDay()); d.setHours(0,0,0,0); fromISO = d.toISOString(); }
    else if (date === 'month') { fromISO = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString(); }
    else if (date === 'last_month') { const n = new Date(); fromISO = new Date(n.getFullYear(), n.getMonth()-1, 1).toISOString(); toISO = new Date(n.getFullYear(), n.getMonth(), 0, 23, 59, 59, 999).toISOString(); }
    else if (date && date !== 'all') { fromISO = date; toISO = `${date}T23:59:59`; }

    const pm = paymentMethod && paymentMethod !== 'all' ? paymentMethod : null;
    const cid = clientId || null;
    const statusParam = searchParams.get('status');
    const isActive = statusParam === 'voided' ? false : true;
    // null means owner seeing all branches; otherwise restrict to session branch
    const branchId = user.branch_id;
    // When loading a specific client's history, bypass the branch filter so
    // staff can see the client's FULL visit record across every branch.
    // A client belongs to the salon, not any single location.
    const effectiveBranchId = cid ? null : branchId;

    // Pre-resolve search client IDs
    let searchClientIds: string[] | null = null;
    let receiptPattern: string | null = null;
    if (search?.trim()) {
      receiptPattern = `%${search.trim()}%`;
      const matched = await sql`SELECT id FROM clients WHERE salon_id = ${user.salon_id} AND (name ILIKE ${receiptPattern} OR phone ILIKE ${receiptPattern}) LIMIT 200`;

      searchClientIds = matched.map((c: any) => c.id);
    }

    const visitsJoin = (extra: string) => `
      SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client,
        json_build_object('id', s.id, 'name', s.name) AS staff,
        COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'original_price', vs.original_price, 'discount_amount', vs.discount_amount, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services
      FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id
      LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id
      ${extra}
      GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC`;

    if (paginated) {
      const offset = (page - 1) * pageSize;

      let data: any[];
      let countNum = 0;

      if (searchClientIds !== null && searchClientIds.length > 0) {
        const cnt = fromISO && toISO
          ? await sql`SELECT COUNT(*) AS cnt FROM visits v WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.created_at <= ${toISO} AND (v.client_id = ANY(${searchClientIds as string[]}) OR v.receipt_number ILIKE ${receiptPattern})`
          : fromISO
          ? await sql`SELECT COUNT(*) AS cnt FROM visits v WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND (v.client_id = ANY(${searchClientIds as string[]}) OR v.receipt_number ILIKE ${receiptPattern})`
          : await sql`SELECT COUNT(*) AS cnt FROM visits v WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND (v.client_id = ANY(${searchClientIds as string[]}) OR v.receipt_number ILIKE ${receiptPattern})`;
        countNum = Number(cnt[0]?.cnt ?? 0);
        data = fromISO && toISO
          ? await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.created_at <= ${toISO} AND (v.client_id = ANY(${searchClientIds as string[]}) OR v.receipt_number ILIKE ${receiptPattern}) GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`
          : fromISO
          ? await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND (v.client_id = ANY(${searchClientIds as string[]}) OR v.receipt_number ILIKE ${receiptPattern}) GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`
          : await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND (v.client_id = ANY(${searchClientIds as string[]}) OR v.receipt_number ILIKE ${receiptPattern}) GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`;
      } else if (receiptPattern) {
        // search with no matching clients â€” filter by receipt only
        const cnt = fromISO && toISO
          ? await sql`SELECT COUNT(*) AS cnt FROM visits v WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.created_at <= ${toISO} AND v.receipt_number ILIKE ${receiptPattern}`
          : fromISO
          ? await sql`SELECT COUNT(*) AS cnt FROM visits v WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.receipt_number ILIKE ${receiptPattern}`
          : await sql`SELECT COUNT(*) AS cnt FROM visits v WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.receipt_number ILIKE ${receiptPattern}`;
        countNum = Number(cnt[0]?.cnt ?? 0);
        data = fromISO && toISO
          ? await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.created_at <= ${toISO} AND v.receipt_number ILIKE ${receiptPattern} GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`
          : await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.receipt_number ILIKE ${receiptPattern} GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`;
      } else {
        // No search â€” apply date/client/pm filters
        const cnt = fromISO && toISO && cid && pm
          ? await sql`SELECT COUNT(*) AS cnt FROM visits v WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.created_at <= ${toISO} AND v.client_id = ${cid} AND v.payment_method = ${pm}`
          : fromISO && toISO && cid
          ? await sql`SELECT COUNT(*) AS cnt FROM visits v WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.created_at <= ${toISO} AND v.client_id = ${cid}`
          : fromISO && toISO && pm
          ? await sql`SELECT COUNT(*) AS cnt FROM visits v WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.created_at <= ${toISO} AND v.payment_method = ${pm}`
          : fromISO && toISO
          ? await sql`SELECT COUNT(*) AS cnt FROM visits v WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.created_at <= ${toISO}`
          : fromISO && cid
          ? await sql`SELECT COUNT(*) AS cnt FROM visits v WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.client_id = ${cid}`
          : fromISO && pm
          ? await sql`SELECT COUNT(*) AS cnt FROM visits v WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.payment_method = ${pm}`
          : fromISO
          ? await sql`SELECT COUNT(*) AS cnt FROM visits v WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO}`
          : cid
          ? await sql`SELECT COUNT(*) AS cnt FROM visits v WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.client_id = ${cid}`
          : pm
          ? await sql`SELECT COUNT(*) AS cnt FROM visits v WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.payment_method = ${pm}`
          : await sql`SELECT COUNT(*) AS cnt FROM visits v WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid)`;
        countNum = Number(cnt[0]?.cnt ?? 0);
        data = fromISO && toISO && cid && pm
          ? await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.created_at <= ${toISO} AND v.client_id = ${cid} AND v.payment_method = ${pm} GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`
          : fromISO && toISO && cid
          ? await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.created_at <= ${toISO} AND v.client_id = ${cid} GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`
          : fromISO && toISO && pm
          ? await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.created_at <= ${toISO} AND v.payment_method = ${pm} GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`
          : fromISO && toISO
          ? await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.created_at <= ${toISO} GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`
          : fromISO && cid
          ? await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.client_id = ${cid} GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`
          : fromISO && pm
          ? await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.payment_method = ${pm} GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`
          : fromISO
          ? await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`
          : cid
          ? await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.client_id = ${cid} GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`
          : pm
          ? await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.payment_method = ${pm} GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`
          : await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`;
      }

      const summaryRows = fromISO && toISO
        ? await sql`SELECT total_amount, checkout_discount, coupon_amount, points_discount, payment_method, points_earned FROM visits WHERE salon_id = ${user.salon_id} AND is_active = ${isActive} AND (${branchId}::uuid IS NULL OR branch_id = ${branchId}::uuid) AND created_at >= ${fromISO} AND created_at <= ${toISO}`
        : fromISO
        ? await sql`SELECT total_amount, checkout_discount, coupon_amount, points_discount, payment_method, points_earned FROM visits WHERE salon_id = ${user.salon_id} AND is_active = ${isActive} AND (${branchId}::uuid IS NULL OR branch_id = ${branchId}::uuid) AND created_at >= ${fromISO}`
        : await sql`SELECT total_amount, checkout_discount, coupon_amount, points_discount, payment_method, points_earned FROM visits WHERE salon_id = ${user.salon_id} AND is_active = ${isActive} AND (${branchId}::uuid IS NULL OR branch_id = ${branchId}::uuid)`;

      const totals = summaryRows.reduce(
        (acc: any, row: any) => {
          const amount = Number(row.total_amount || 0) - Number(row.checkout_discount || 0) -
            Number(row.coupon_amount || 0) - Number(row.points_discount || 0);
          acc.totalSales += amount; acc.pointsAwarded += Number(row.points_earned || 0); acc.transactionCount += 1;
          if (row.payment_method === 'cash') acc.cashSales += amount;
          if (row.payment_method === 'mtn_mobile_money') acc.mtnSales += amount;
          if (row.payment_method === 'airtel_money') acc.airtelSales += amount;
          return acc;
        },
        { totalSales: 0, pointsAwarded: 0, transactionCount: 0, cashSales: 0, mtnSales: 0, airtelSales: 0 }
      );

      // Attach branch names so the UI can label which branch each visit was at
      const paginatedBranchIds = [...new Set(data.map((v: any) => v.branch_id).filter(Boolean))] as string[];
      if (paginatedBranchIds.length > 0) {
        const brRows = await sql`SELECT id, name FROM branches WHERE id = ANY(${paginatedBranchIds})`;
        const brMap: Record<string, string> = Object.fromEntries((brRows as any[]).map(b => [b.id, b.name]));
        data = data.map((v: any) => ({ ...v, branch_name: brMap[v.branch_id] ?? null }));
      }

      // Attach addons
      const paginatedVisitIds = data.map((v: any) => v.id) as string[];
      if (paginatedVisitIds.length > 0) {
        const addonRows = await sql`
          SELECT va.visit_id, va.quantity, va.price_at_time, sa.name
          FROM visit_addons va
          JOIN service_addons sa ON sa.id = va.addon_id
          WHERE va.visit_id = ANY(${paginatedVisitIds})`;
        const addonMap: Record<string, any[]> = {};
        for (const a of addonRows as any[]) {
          if (!addonMap[a.visit_id]) addonMap[a.visit_id] = [];
          addonMap[a.visit_id].push({ name: a.name, quantity: Number(a.quantity), price: Number(a.price_at_time) });
        }
        data = data.map((v: any) => ({ ...v, visit_addons: addonMap[v.id] || [] }));
      }

      return NextResponse.json({
        data,
        pagination: { page, pageSize, total: countNum, totalPages: Math.max(1, Math.ceil(countNum / pageSize)) },
        summary: { ...totals, avgOrderValue: totals.transactionCount > 0 ? totals.totalSales / totals.transactionCount : 0 },
      });
    }

    // Non-paginated list
    let data = searchClientIds !== null && searchClientIds.length > 0
      ? fromISO
        ? await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND (v.client_id = ANY(${searchClientIds as string[]}) OR v.receipt_number ILIKE ${receiptPattern}) GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${limit}`
        : await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND (v.client_id = ANY(${searchClientIds as string[]}) OR v.receipt_number ILIKE ${receiptPattern}) GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${limit}`
      : cid
      ? fromISO
        ? await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.client_id = ${cid} GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${limit}`
        : await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.client_id = ${cid} GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${limit}`
      : fromISO && toISO
      ? await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} AND v.created_at <= ${toISO} GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${limit}`
      : fromISO
      ? await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) AND v.created_at >= ${fromISO} GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${limit}`
      : await sql`SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone) AS client, json_build_object('id', s.id, 'name', s.name) AS staff, COALESCE(json_agg(json_build_object('id', vs.id, 'service', json_build_object('id', svc.id, 'name', svc.name, 'price', svc.price), 'quantity', vs.quantity, 'unit_price', vs.unit_price, 'worker_ids', vs.worker_ids)) FILTER (WHERE vs.id IS NOT NULL), '[]') AS visit_services FROM visits v LEFT JOIN clients c ON c.id = v.client_id LEFT JOIN staff s ON s.id = v.staff_id LEFT JOIN visit_services vs ON vs.visit_id = v.id LEFT JOIN services svc ON svc.id = vs.service_id WHERE v.salon_id = ${user.salon_id} AND v.is_active = ${isActive} AND (${effectiveBranchId}::uuid IS NULL OR v.branch_id = ${effectiveBranchId}::uuid) GROUP BY v.id, c.id, s.id ORDER BY v.created_at DESC LIMIT ${limit}`;

    // Attach branch names so the UI can label which branch each visit was at
    const listBranchIds = [...new Set(data.map((v: any) => v.branch_id).filter(Boolean))] as string[];
    if (listBranchIds.length > 0) {
      const brRows = await sql`SELECT id, name FROM branches WHERE id = ANY(${listBranchIds})`;
      const brMap: Record<string, string> = Object.fromEntries((brRows as any[]).map(b => [b.id, b.name]));
      data = data.map((v: any) => ({ ...v, branch_name: brMap[v.branch_id] ?? null }));
    }

    // Attach addons
    const listVisitIds = data.map((v: any) => v.id) as string[];
    if (listVisitIds.length > 0) {
      const addonRows = await sql`
        SELECT va.visit_id, va.quantity, va.price_at_time, sa.name
        FROM visit_addons va
        JOIN service_addons sa ON sa.id = va.addon_id
        WHERE va.visit_id = ANY(${listVisitIds})`;
      const addonMap: Record<string, any[]> = {};
      for (const a of addonRows as any[]) {
        if (!addonMap[a.visit_id]) addonMap[a.visit_id] = [];
        addonMap[a.visit_id].push({ name: a.name, quantity: Number(a.quantity), price: Number(a.price_at_time) });
      }
      data = data.map((v: any) => ({ ...v, visit_addons: addonMap[v.id] || [] }));
    }

    return NextResponse.json(data);
  } catch (error) {
    console.error('Visits GET error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// POST /api/visits - Create new visit
export async function POST(request: NextRequest) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role === 'viewer') {
      return NextResponse.json({ error: 'Viewers cannot record sales' }, { status: 403 });
    }

    const body = await request.json();
    const { client_id, services, payment_method, account_id, send_receipt, transaction_date, worker_id: legacyWorkerId, worker_ids: rawWorkerIds, addons = [], amount_paid: rawAmountPaid, checkout_discount: rawCheckoutDiscount, coupon_code, points_redeemed: rawPointsRedeemed } = body;
    const workerIds: string[] = Array.isArray(rawWorkerIds) && rawWorkerIds.length > 0 ? rawWorkerIds : legacyWorkerId ? [legacyWorkerId] : [];
    const primaryWorkerId = workerIds[0] || null;

    let visitCreatedAt: string | undefined;
    if (transaction_date) {
      if (user.role !== 'owner' && user.role !== 'admin') {
        return NextResponse.json({ error: 'Only owners and admins can backdate transactions' }, { status: 403 });
      }
      const today = new Date().toISOString().split('T')[0];
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
      if (transaction_date < thirtyDaysAgo) return NextResponse.json({ error: 'Transactions cannot be backdated more than 30 days' }, { status: 400 });
      if (transaction_date > today) return NextResponse.json({ error: 'Transaction date cannot be in the future' }, { status: 400 });
      visitCreatedAt = new Date(transaction_date + 'T12:00:00.000Z').toISOString();
    }

    if (!client_id || !services || services.length === 0 || !payment_method) {
      return NextResponse.json({ error: 'Client, services, and payment method are required' }, { status: 400 });
    }

    // account_id (optional) lets the payment land on any of the salon's
    // accounts, not just the three system ones cash/mtn/airtel cover — the
    // stored payment_method is then derived from that account's type.
    const resolvedAccount = await resolveInflowAccount(user.salon_id, payment_method, account_id);
    const effectivePaymentMethod = account_id && resolvedAccount ? labelForAccountType(resolvedAccount.type) : payment_method;

    const [client] = await sql`SELECT * FROM clients WHERE id = ${client_id} AND salon_id = ${user.salon_id}`;
    if (!client) return NextResponse.json({ error: 'Client not found' }, { status: 404 });

    interface ServiceDetail { id: string; name: string; price: number; originalPrice: number; discountAmount: number; isDiscounted: boolean; quantity: number; workerIds: string[]; }
    const serviceDetails: ServiceDetail[] = [];
    let total = 0;

    for (const item of services) {
      const [service] = await sql`SELECT * FROM services WHERE id = ${item.service_id} AND salon_id = ${user.salon_id}`;
      if (service) {
        const quantity = item.quantity || 1;
        const originalPrice = service.price;
        const customPrice = item.custom_price !== undefined && item.custom_price !== null ? Number(item.custom_price) : originalPrice;
        const discountAmount = Math.max(0, originalPrice - customPrice);
        total += customPrice * quantity;
        const svcWorkerIds: string[] = Array.isArray(item.worker_ids) ? item.worker_ids : item.worker_id ? [item.worker_id] : [];
        serviceDetails.push({ id: service.id, name: service.name, price: customPrice, originalPrice, discountAmount, isDiscounted: discountAmount > 0, quantity, workerIds: svcWorkerIds });
      }
    }

    interface AddonDetail { addon_id: string; name: string; price: number; quantity: number; serviceIndex?: number; }
    const addonDetails: AddonDetail[] = [];
    for (const item of addons) {
      const [addon] = await sql`SELECT id, name, price FROM service_addons WHERE id = ${item.addon_id} AND salon_id = ${user.salon_id} AND is_active = true`;
      if (addon) {
        const qty = item.quantity || 1;
        const addonPrice = item.custom_price !== undefined && item.custom_price !== null
          ? Math.max(0, Number(item.custom_price))
          : addon.price;
        total += addonPrice * qty;
        addonDetails.push({ addon_id: addon.id, name: addon.name, price: addonPrice, quantity: qty, serviceIndex: item.service_index });
      }
    }

    // Validate coupon if provided
    let appliedCoupon: { id: string; remaining_value: number; discount_type: string; value: number } | null = null;
    let couponAmount = 0;
    if (coupon_code) {
      const code = String(coupon_code).trim().toUpperCase();
      const [coupon] = await sql`SELECT * FROM coupons WHERE salon_id = ${user.salon_id} AND code = ${code}`;
      if (!coupon || coupon.status !== 'active' || Number(coupon.remaining_value) <= 0) {
        return NextResponse.json({ error: 'Invalid or already used coupon code' }, { status: 400 });
      }
      if (coupon.expires_at && new Date(coupon.expires_at) < new Date()) {
        await sql`UPDATE coupons SET status = 'expired' WHERE id = ${coupon.id}`;
        return NextResponse.json({ error: 'This coupon has expired' }, { status: 400 });
      }
      appliedCoupon = {
        id: coupon.id,
        remaining_value: Number(coupon.remaining_value),
        discount_type: coupon.discount_type,
        value: Number(coupon.value),
      };
    }

    const redeemPoints = rawPointsRedeemed === undefined ? 0 : Number(rawPointsRedeemed);
    if (!Number.isInteger(redeemPoints) || redeemPoints < 0) {
      return NextResponse.json({ error: 'Points to redeem must be a non-negative whole number' }, { status: 400 });
    }

    const [salon] = await sql`
      SELECT name, phone, address, loyalty_points_per_ugx, loyalty_threshold,
             loyalty_redemption_points, loyalty_redemption_value_ugx
      FROM salons WHERE id = ${user.salon_id}
    `;

    if (redeemPoints > 0) {
      const pointsPerConversion = Number(salon?.loyalty_redemption_points || 0);
      const conversionValueUgx = Number(salon?.loyalty_redemption_value_ugx || 0);
      const minimumPoints = Number(salon?.loyalty_threshold || 1000);
      if (pointsPerConversion <= 0 || conversionValueUgx <= 0) {
        return NextResponse.json({ error: 'Point redemption has not been configured for this salon' }, { status: 400 });
      }
      if (redeemPoints < minimumPoints) {
        return NextResponse.json({ error: `At least ${minimumPoints} points are required to redeem` }, { status: 400 });
      }
      if (redeemPoints > Number(client.loyalty_points || 0)) {
        return NextResponse.json({
          error: `Not enough points. Available: ${Number(client.loyalty_points || 0)}`,
          available_points: Number(client.loyalty_points || 0),
        }, { status: 400 });
      }
    }

    // Coupons are applied first; redeemed points discount the remaining balance.
    const checkoutDiscount = Math.max(0, Number(rawCheckoutDiscount) || 0);
    const subtotalAfterDiscount = Math.max(0, total - checkoutDiscount);
    if (appliedCoupon) {
      couponAmount = appliedCoupon.discount_type === 'percentage'
        ? Math.round(subtotalAfterDiscount * (appliedCoupon.value / 100))
        : Math.min(appliedCoupon.remaining_value, subtotalAfterDiscount);
    }
    const amountBeforePoints = Math.max(0, subtotalAfterDiscount - couponAmount);
    const pointsDiscount = redeemPoints > 0
      ? Math.floor((redeemPoints * Number(salon?.loyalty_redemption_value_ugx)) /
          Number(salon?.loyalty_redemption_points))
      : 0;
    if (redeemPoints > 0 && pointsDiscount <= 0) {
      return NextResponse.json({ error: 'Those points do not convert to a UGX discount; redeem more points' }, { status: 400 });
    }
    if (pointsDiscount > amountBeforePoints) {
      return NextResponse.json({ error: 'Points cannot discount more than the remaining sale balance' }, { status: 400 });
    }
    const amountDue = Math.max(0, amountBeforePoints - pointsDiscount);
    const amountPaid = rawAmountPaid !== undefined && rawAmountPaid !== null
      ? Math.max(0, Number(rawAmountPaid))
      : amountDue; // default: fully paid
    const balanceDue = Math.max(0, amountDue - amountPaid);
    const paymentStatus = balanceDue === 0 ? 'paid' : 'partial';

    const loyaltyRate = salon?.loyalty_points_per_ugx || 10;
    // No points are earned on any discounted sale, including point redemption.
    const hasAnyDiscount = checkoutDiscount > 0 || redeemPoints > 0 || serviceDetails.some(s => s.isDiscounted);
    const totalPoints = appliedCoupon || hasAnyDiscount ? 0 : serviceDetails.reduce((sum, s) =>
      sum + Math.floor((s.price * s.quantity / 1000) * loyaltyRate), 0);

    const receiptNumber = generateReceiptNumber(salon?.name || 'SALON');
    const visitBranchId = await resolveBranchId(user);
    const visitId = randomUUID();
    const couponToRedeem = appliedCoupon && couponAmount > 0 ? appliedCoupon : null;
    const visitServiceIds = serviceDetails.map(() => randomUUID());

    const createVisitQuery = sql`
      WITH coupon_row AS (
        SELECT id, remaining_value
        FROM coupons
        WHERE id = ${couponToRedeem?.id || null}::uuid
        FOR UPDATE
      ),
      coupon_guard AS (
        SELECT 1 AS allowed
        WHERE ${!couponToRedeem} OR EXISTS (
          SELECT 1
          FROM coupons c
          JOIN coupon_row cr ON cr.id = c.id
          WHERE c.salon_id = ${user.salon_id}
            AND c.status = 'active'
            AND cr.remaining_value > 0
            AND (c.expires_at IS NULL OR c.expires_at >= NOW())
            AND (${couponToRedeem?.discount_type === 'percentage' || false}
                 OR cr.remaining_value >= ${couponAmount})
        )
      ),
      client_update AS (
        UPDATE clients
        SET loyalty_points = COALESCE(loyalty_points, 0) - ${redeemPoints} + ${totalPoints},
            total_spent = COALESCE(total_spent, 0) + ${amountDue},
            total_visits = COALESCE(total_visits, 0) + 1,
            last_visit = COALESCE(${visitCreatedAt || null}::timestamptz, NOW()),
            last_visit_branch_id = ${visitBranchId},
            updated_at = NOW()
        WHERE id = ${client_id}
          AND salon_id = ${user.salon_id}
          AND COALESCE(loyalty_points, 0) >= ${redeemPoints}
          AND EXISTS (SELECT 1 FROM coupon_guard)
        RETURNING id, loyalty_points
      ),
      coupon_update AS (
        UPDATE coupons c
        SET remaining_value = CASE
              WHEN ${couponToRedeem?.discount_type === 'percentage' || false} THEN 0
              ELSE GREATEST(0, cr.remaining_value - ${couponAmount})
            END,
            status = CASE
              WHEN ${couponToRedeem?.discount_type === 'percentage' || false}
                   OR cr.remaining_value <= ${couponAmount} THEN 'used'
              ELSE 'active'
            END
        FROM coupon_row cr
        WHERE c.id = cr.id
          AND EXISTS (SELECT 1 FROM client_update)
        RETURNING c.id
      ),
      coupon_gate AS (
        SELECT cu.id
        FROM client_update cu
        WHERE ${!couponToRedeem} OR EXISTS (SELECT 1 FROM coupon_update)
      ),
      visit_insert AS (
        INSERT INTO visits (
          id, salon_id, branch_id, client_id, staff_id, total_amount, payment_method,
          points_earned, points_redeemed, points_discount, receipt_number, status,
          is_active, recorded_at, worker_id, created_at, amount_paid, checkout_discount,
          balance_due, payment_status, coupon_id, coupon_amount
        )
        SELECT
          ${visitId}, ${user.salon_id}, ${visitBranchId}, ${client_id}, ${user.id},
          ${total}, ${effectivePaymentMethod}, ${totalPoints}, ${redeemPoints},
          ${pointsDiscount}, ${receiptNumber}, 'completed', true, NOW(), ${primaryWorkerId},
          COALESCE(${visitCreatedAt || null}::timestamptz, NOW()), ${amountPaid},
          ${checkoutDiscount}, ${balanceDue}, ${paymentStatus},
          ${couponToRedeem?.id || null}, ${couponAmount}
        FROM coupon_gate
        RETURNING *
      )
      SELECT visit_insert.*, client_update.loyalty_points AS points_balance
      FROM visit_insert
      CROSS JOIN client_update
    `;

    const transactionQueries = [createVisitQuery];
    for (const wid of workerIds) {
      transactionQueries.push(sql`
        INSERT INTO visit_workers (visit_id, worker_id, salon_id)
        SELECT ${visitId}, ${wid}, ${user.salon_id}
        WHERE EXISTS (SELECT 1 FROM visits WHERE id = ${visitId} AND salon_id = ${user.salon_id})
        ON CONFLICT DO NOTHING
      `);
    }
    for (const [index, s] of serviceDetails.entries()) {
      transactionQueries.push(sql`
        INSERT INTO visit_services
          (id, visit_id, service_id, quantity, price, unit_price, original_price,
           discount_amount, discounted_by, worker_ids)
        SELECT ${visitServiceIds[index]}, ${visitId}, ${s.id}, ${s.quantity},
          ${s.price}, ${s.price}, ${s.originalPrice}, ${s.discountAmount},
          ${s.isDiscounted ? user.id : null}, ${s.workerIds}
        WHERE EXISTS (SELECT 1 FROM visits WHERE id = ${visitId} AND salon_id = ${user.salon_id})
      `);
    }
    for (const a of addonDetails) {
      const visitServiceId = a.serviceIndex !== undefined ? visitServiceIds[a.serviceIndex] || null : null;
      transactionQueries.push(sql`
        INSERT INTO visit_addons (visit_id, addon_id, salon_id, quantity, price_at_time, visit_service_id)
        SELECT ${visitId}, ${a.addon_id}, ${user.salon_id}, ${a.quantity}, ${a.price}, ${visitServiceId}
        WHERE EXISTS (SELECT 1 FROM visits WHERE id = ${visitId} AND salon_id = ${user.salon_id})
      `);
    }
    if (couponToRedeem) {
      transactionQueries.push(sql`
        INSERT INTO coupon_redemptions
          (coupon_id, visit_id, salon_id, amount_used, remaining_after, redeemed_by)
        SELECT ${couponToRedeem.id}, ${visitId}, ${user.salon_id}, ${couponAmount},
          c.remaining_value, ${user.id}
        FROM coupons c
        WHERE c.id = ${couponToRedeem.id}
          AND EXISTS (SELECT 1 FROM visits WHERE id = ${visitId} AND salon_id = ${user.salon_id})
      `);
    }

    const transactionResults = await sql.transaction(transactionQueries);
    const [visit] = transactionResults[0] as any[];
    if (!visit) {
      const [latestClient] = await sql`
        SELECT loyalty_points FROM clients WHERE id = ${client_id} AND salon_id = ${user.salon_id}
      `;
      if (!latestClient) return NextResponse.json({ error: 'Client not found' }, { status: 404 });
      if (Number(latestClient.loyalty_points || 0) < redeemPoints) {
        return NextResponse.json({
          error: `Not enough points. Available: ${Number(latestClient.loyalty_points || 0)}`,
          available_points: Number(latestClient.loyalty_points || 0),
        }, { status: 409 });
      }
      if (couponToRedeem) {
        return NextResponse.json({ error: 'This coupon was just used or is no longer available. Please validate it again.' }, { status: 409 });
      }
      return NextResponse.json({ error: 'The sale could not be created. Please try again.' }, { status: 409 });
    }

    const newPoints = Number(visit.points_balance || 0);
    // total_amount is the subtotal; reports subtract checkout, coupon, and point discounts.

    try {
      if (amountPaid > 0 && resolvedAccount) {
        await sql`INSERT INTO account_transactions (salon_id, account_id, amount, direction, description, reference_type, reference_id, recorded_by, transaction_date) VALUES (${user.salon_id}, ${resolvedAccount.id}, ${amountPaid}, 'in', ${`Receipt ${receiptNumber}`}, 'visit', ${visit.id}, ${user.id}, ${visitCreatedAt ? visitCreatedAt.split('T')[0] : new Date().toISOString().split('T')[0]})`;
      }
    } catch (accErr) {
      console.error('Account transaction record error (non-fatal):', accErr);
    }

    let smsResult: { success: boolean; error?: string; messageId?: string } | null = null;

    if (send_receipt && client.phone) {
      const [templateRow] = await sql`SELECT template FROM message_templates WHERE salon_id = ${user.salon_id} AND name = 'receipt_sms'`;
      const template = templateRow?.template || getDefaultReceiptSmsTemplate();
      const servicesText = serviceDetails.map((s) => s.quantity > 1 ? `${s.name} x${s.quantity}` : s.name).join(', ');

      const smsText = renderSmsTemplate(template, {
        salonName: salon?.name || 'Salon', clientName: client.name || 'Client', services: servicesText,
        total: Number(amountDue).toLocaleString(), pointsEarned: String(totalPoints), totalPoints: String(newPoints),
        pointsRedeemed: String(redeemPoints), pointsDiscount: String(pointsDiscount),
        receiptNumber, paymentMethod: effectivePaymentMethod,
      });

      try {
        const smsData = await smsProvider.sendMessage(client.phone, smsText);
        smsResult = { success: true, messageId: smsData.id };
      } catch (error: any) {
        console.error('SMS send failed:', error);
        smsResult = { success: false, error: error.message || 'SMS failed' };
      }

      const receipt = generateReceiptMessage({
        receiptNumber, clientName: client.name,
        services: serviceDetails.map(s => ({ name: s.name, price: s.price, quantity: s.quantity })),
        total: amountDue, paymentMethod: effectivePaymentMethod, pointsEarned: totalPoints, totalPoints: newPoints,
        pointsRedeemed: redeemPoints, pointsDiscount,
        salonName: salon?.name || 'Salon', salonPhone: salon?.phone || '+256 700 000 000',
        salonAddress: salon?.address || '123 Main Street, Kampala',
      });
      console.log('WhatsApp Receipt (Demo Mode):', receipt);
    }

    return NextResponse.json({
      ...visit,
      points_redeemed: redeemPoints,
      points_discount: pointsDiscount,
      points_balance: newPoints,
      services: serviceDetails,
      client,
      sms: smsResult,
    }, { status: 201 });
  } catch (error) {
    console.error('Visits POST error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
