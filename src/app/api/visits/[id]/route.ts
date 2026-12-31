import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { sql } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { resolveInflowAccount, labelForAccountType } from '@/lib/accounts';

// GET /api/visits/[id] - Fetch full visit data + service lines + addons + workers
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role === 'viewer') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { id } = await params;

    const [visit] = await sql`
      SELECT v.*, json_build_object('id', c.id, 'name', c.name, 'phone', c.phone,
        'loyalty_points', c.loyalty_points) AS client
      FROM visits v
      JOIN clients c ON c.id = v.client_id
      WHERE v.id = ${id} AND v.salon_id = ${user.salon_id} AND v.is_active = true`;
    if (!visit) return NextResponse.json({ error: 'Visit not found' }, { status: 404 });

    const services = await sql`
      SELECT vs.id, vs.service_id, vs.worker_ids, vs.unit_price, vs.quantity,
             vs.original_price, vs.discount_amount,
             svc.name AS service_name
      FROM visit_services vs
      JOIN services svc ON svc.id = vs.service_id
      WHERE vs.visit_id = ${id}
      ORDER BY vs.created_at`;

    const addons = await sql`
      SELECT va.addon_id, va.quantity, va.price_at_time, sa.name
      FROM visit_addons va
      JOIN service_addons sa ON sa.id = va.addon_id
      WHERE va.visit_id = ${id}`;

    // Active workers (to assign going forward) plus anyone already assigned
    // to this visit even if they've since been deactivated — otherwise
    // reopening this visit to edit it would show their line with no name.
    const assignedWorkerIds = [...new Set((services as { worker_ids: string[] | null }[]).flatMap(s => s.worker_ids ?? []))];
    const workers = await sql`
      SELECT id, name, job_title FROM workers
      WHERE salon_id = ${user.salon_id} AND (is_active = true OR id = ANY(${assignedWorkerIds}))
      ORDER BY name`;

    return NextResponse.json({
      visit,
      services: (services as any[]).map(s => ({
        id: s.id,
        service_id: s.service_id,
        service_name: s.service_name,
        unit_price: Number(s.unit_price),
        original_price: Number(s.original_price),
        quantity: s.quantity,
        worker_ids: s.worker_ids || [],
        discount_amount: Number(s.discount_amount || 0),
      })),
      addons: (addons as any[]).map(a => ({
        addon_id: a.addon_id,
        name: a.name,
        quantity: a.quantity,
        price: Number(a.price_at_time),
      })),
      workers,
    });
  } catch (error) {
    console.error('Visits GET [id] error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// PUT /api/visits/[id]
// Two modes:
//   1. Staff reassignment: body has { service_assignments }
//   2. Full same-day edit: body has { services, payment_method, ... }
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'owner' && user.role !== 'admin') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { id } = await params;
    const body = await request.json();

    // ── Mode 1: Staff reassignment (existing) ────────────────
    if (body.service_assignments) {
      const [visit] = await sql`
        SELECT id FROM visits
        WHERE id = ${id} AND salon_id = ${user.salon_id} AND is_active = true`;
      if (!visit) return NextResponse.json({ error: 'Visit not found' }, { status: 404 });

      for (const { visit_service_id, worker_ids } of body.service_assignments) {
        await sql`
          UPDATE visit_services
          SET worker_ids = ${worker_ids as string[]}
          WHERE id = ${visit_service_id} AND visit_id = ${id}`;
      }
      return NextResponse.json({ success: true });
    }

    // ── Mode 2: Full same-day edit ───────────────────────────
    const { services, addons = [], payment_method, account_id, worker_ids: rawWorkerIds = [], checkout_discount: rawDiscount, amount_paid: rawAmountPaid, transaction_date, points_redeemed: rawPointsRedeemed } = body;
    if (!services || !Array.isArray(services) || services.length === 0) {
      return NextResponse.json({ error: 'Services are required' }, { status: 400 });
    }
    if (!payment_method) {
      return NextResponse.json({ error: 'Payment method is required' }, { status: 400 });
    }

    // account_id (optional) lets the payment land on any of the salon's
    // accounts, not just the three system ones — see POST /api/visits.
    const resolvedAccount = await resolveInflowAccount(user.salon_id, payment_method, account_id);
    const effectivePaymentMethod = account_id && resolvedAccount ? labelForAccountType(resolvedAccount.type) : payment_method;

    // Load the existing visit
    const [visit] = await sql`
      SELECT v.*, c.loyalty_points AS client_points, c.total_spent AS client_spent, c.total_visits AS client_visits
      FROM visits v
      JOIN clients c ON c.id = v.client_id
      WHERE v.id = ${id} AND v.salon_id = ${user.salon_id} AND v.is_active = true`;
    if (!visit) return NextResponse.json({ error: 'Visit not found' }, { status: 404 });

    // Same-day check — owners and admins can edit any past sale
    const visitDate = new Date(visit.created_at).toISOString().split('T')[0];
    const today = new Date().toISOString().split('T')[0];
    if (visitDate !== today && user.role !== 'owner' && user.role !== 'admin') {
      return NextResponse.json({ error: 'Sales can only be edited on the same day they were recorded' }, { status: 403 });
    }

    const oldPoints = Number(visit.points_earned || 0);

    // ── Calculate new totals ──
    interface SvcDetail { id: string; name: string; price: number; originalPrice: number; discountAmount: number; isDiscounted: boolean; quantity: number; workerIds: string[]; }
    const svcDetails: SvcDetail[] = [];
    let newTotal = 0;
    for (const item of services) {
      const [svc] = await sql`SELECT id, name, price FROM services WHERE id = ${item.service_id} AND salon_id = ${user.salon_id}`;
      if (!svc) continue;
      const qty = item.quantity || 1;
      const origPrice = Number(svc.price);
      const customPrice = item.custom_price !== undefined && item.custom_price !== null ? Number(item.custom_price) : origPrice;
      const discount = Math.max(0, origPrice - customPrice);
      newTotal += customPrice * qty;
      const svcWorkerIds: string[] = Array.isArray(item.worker_ids) ? item.worker_ids : [];
      svcDetails.push({ id: svc.id, name: svc.name, price: customPrice, originalPrice: origPrice, discountAmount: discount, isDiscounted: discount > 0, quantity: qty, workerIds: svcWorkerIds });
    }

    interface AddonDetail { addon_id: string; name: string; price: number; quantity: number; serviceIndex?: number; }
    const addonDetails: AddonDetail[] = [];
    for (const item of addons) {
      const [addon] = await sql`SELECT id, name, price FROM service_addons WHERE id = ${item.addon_id} AND salon_id = ${user.salon_id} AND is_active = true`;
      if (!addon) continue;
      const qty = item.quantity || 1;
      const price = item.custom_price !== undefined && item.custom_price !== null ? Math.max(0, Number(item.custom_price)) : Number(addon.price);
      newTotal += price * qty;
      addonDetails.push({ addon_id: addon.id, name: addon.name, price, quantity: qty, serviceIndex: item.service_index });
    }

    const [salon] = await sql`
      SELECT loyalty_points_per_ugx, loyalty_threshold,
             loyalty_redemption_points, loyalty_redemption_value_ugx
      FROM salons WHERE id = ${user.salon_id}
    `;
    const loyaltyRate = salon?.loyalty_points_per_ugx || 10;
    const oldPointsRedeemed = Number(visit.points_redeemed || 0);
    const redeemPoints = rawPointsRedeemed === undefined ? oldPointsRedeemed : Number(rawPointsRedeemed);
    if (!Number.isInteger(redeemPoints) || redeemPoints < 0) {
      return NextResponse.json({ error: 'Points to redeem must be a non-negative whole number' }, { status: 400 });
    }
    if (redeemPoints > 0) {
      const pointsPerConversion = Number(salon?.loyalty_redemption_points || 0);
      const conversionValueUgx = Number(salon?.loyalty_redemption_value_ugx || 0);
      const minimumPoints = Number(salon?.loyalty_threshold || 1000);
      const preservingExistingRedemption = redeemPoints === oldPointsRedeemed;
      if ((pointsPerConversion <= 0 || conversionValueUgx <= 0) && !preservingExistingRedemption) {
        return NextResponse.json({ error: 'Point redemption has not been configured for this salon' }, { status: 400 });
      }
      if (!preservingExistingRedemption && redeemPoints < minimumPoints) {
        return NextResponse.json({ error: `At least ${minimumPoints} points are required to redeem` }, { status: 400 });
      }
      const availableBeforeSalePoints = Math.max(
        0,
        Number(visit.client_points || 0) - Number(visit.points_earned || 0),
      ) + oldPointsRedeemed;
      if (redeemPoints > availableBeforeSalePoints) {
        return NextResponse.json({ error: 'Not enough points available for this updated sale' }, { status: 409 });
      }
    }

    const checkoutDiscount = Math.max(0, Number(rawDiscount) || 0);
    const couponAmount = Math.min(
      Number(visit.coupon_amount || 0),
      Math.max(0, newTotal - checkoutDiscount),
    );
    const pointsDiscount = redeemPoints > 0
      ? salon?.loyalty_redemption_points && salon?.loyalty_redemption_value_ugx
        ? Math.floor((redeemPoints * Number(salon.loyalty_redemption_value_ugx)) /
            Number(salon.loyalty_redemption_points))
        : Number(visit.points_discount || 0)
      : 0;
    if (redeemPoints > 0 && pointsDiscount <= 0) {
      return NextResponse.json({ error: 'Those points do not convert to a UGX discount; redeem more points' }, { status: 400 });
    }
    const amountBeforePoints = Math.max(0, newTotal - checkoutDiscount - couponAmount);
    if (pointsDiscount > amountBeforePoints) {
      return NextResponse.json({ error: 'Points cannot discount more than the remaining sale balance' }, { status: 400 });
    }
    const amountDue = Math.max(0, amountBeforePoints - pointsDiscount);
    const amountPaid = rawAmountPaid !== undefined && rawAmountPaid !== null
      ? Math.max(0, Math.min(Number(rawAmountPaid), amountDue))
      : amountDue;
    const balanceDue = Math.max(0, amountDue - amountPaid);
    const paymentStatus = balanceDue === 0 ? 'paid' : 'partial';

    const workerIds: string[] = Array.isArray(rawWorkerIds) ? rawWorkerIds : [];
    const primaryWorkerId = workerIds[0] || null;

    const newCreatedAt = transaction_date ? `${transaction_date}T${new Date(visit.created_at).toISOString().split('T')[1]}` : null;
    const oldAmountDue = Math.max(
      0,
      Number(visit.total_amount || 0) - Number(visit.checkout_discount || 0) -
        Number(visit.coupon_amount || 0) - Number(visit.points_discount || 0),
    );
    const editTimestamp = new Date().toISOString();
    const visitServiceIds = svcDetails.map(() => randomUUID());
    const hasAnyDiscount = checkoutDiscount > 0 || couponAmount > 0 ||
      redeemPoints > 0 || svcDetails.some(s => s.isDiscounted);
    const newPoints = hasAnyDiscount ? 0 : svcDetails.reduce((sum, s) =>
      sum + Math.floor((s.price * s.quantity / 1000) * loyaltyRate), 0);

    const transactionQueries = [sql`
      WITH visit_current AS (
        SELECT id FROM visits
        WHERE id = ${id} AND salon_id = ${user.salon_id} AND is_active = true
          AND points_redeemed = ${oldPointsRedeemed} AND points_earned = ${oldPoints}
          AND total_amount = ${Number(visit.total_amount || 0)}
          AND checkout_discount = ${Number(visit.checkout_discount || 0)}
          AND coupon_amount = ${Number(visit.coupon_amount || 0)}
          AND points_discount = ${Number(visit.points_discount || 0)}
        FOR UPDATE
      ),
      client_update AS (
        UPDATE clients
        SET loyalty_points = GREATEST(0, COALESCE(loyalty_points, 0) - ${oldPoints})
              + ${oldPointsRedeemed} - ${redeemPoints} + ${newPoints},
            total_spent = GREATEST(0, COALESCE(total_spent, 0) - ${oldAmountDue} + ${amountDue}),
            updated_at = NOW()
        WHERE id = ${visit.client_id} AND salon_id = ${user.salon_id}
          AND GREATEST(0, COALESCE(loyalty_points, 0) - ${oldPoints})
                + ${oldPointsRedeemed} >= ${redeemPoints}
          AND EXISTS (SELECT 1 FROM visit_current)
        RETURNING loyalty_points
      ),
      visit_update AS (
        UPDATE visits
        SET total_amount = ${newTotal},
            payment_method = ${effectivePaymentMethod},
            points_earned = ${newPoints},
            points_redeemed = ${redeemPoints},
            points_discount = ${pointsDiscount},
            worker_id = ${primaryWorkerId},
            checkout_discount = ${checkoutDiscount},
            coupon_amount = ${couponAmount},
            amount_paid = ${amountPaid},
            balance_due = ${balanceDue},
            payment_status = ${paymentStatus},
            created_at = COALESCE(${newCreatedAt}::timestamptz, created_at),
            edited_at = NOW(),
            edited_by = ${user.id},
            updated_at = ${editTimestamp}::timestamptz
        WHERE id = ${id} AND salon_id = ${user.salon_id}
          AND EXISTS (SELECT 1 FROM client_update)
          AND EXISTS (SELECT 1 FROM visit_current)
        RETURNING id
      )
      SELECT client_update.loyalty_points AS points_balance
      FROM client_update CROSS JOIN visit_update
    `];

    transactionQueries.push(sql`
      DELETE FROM visit_addons
      WHERE visit_id = ${id}
        AND EXISTS (SELECT 1 FROM visits WHERE id = ${id} AND updated_at = ${editTimestamp}::timestamptz)
    `);
    transactionQueries.push(sql`
      DELETE FROM visit_services
      WHERE visit_id = ${id}
        AND EXISTS (SELECT 1 FROM visits WHERE id = ${id} AND updated_at = ${editTimestamp}::timestamptz)
    `);
    transactionQueries.push(sql`
      DELETE FROM visit_workers
      WHERE visit_id = ${id}
        AND EXISTS (SELECT 1 FROM visits WHERE id = ${id} AND updated_at = ${editTimestamp}::timestamptz)
    `);
    for (const [index, s] of svcDetails.entries()) {
      transactionQueries.push(sql`
        INSERT INTO visit_services
          (id, visit_id, service_id, quantity, price, unit_price, original_price,
           discount_amount, discounted_by, worker_ids)
        SELECT ${visitServiceIds[index]}, ${id}, ${s.id}, ${s.quantity}, ${s.price},
          ${s.price}, ${s.originalPrice}, ${s.discountAmount},
          ${s.isDiscounted ? user.id : null}, ${s.workerIds}
        WHERE EXISTS (SELECT 1 FROM visits WHERE id = ${id} AND updated_at = ${editTimestamp}::timestamptz)
      `);
    }
    for (const a of addonDetails) {
      const visitServiceId = a.serviceIndex !== undefined ? visitServiceIds[a.serviceIndex] || null : null;
      transactionQueries.push(sql`
        INSERT INTO visit_addons (visit_id, addon_id, salon_id, quantity, price_at_time, visit_service_id)
        SELECT ${id}, ${a.addon_id}, ${user.salon_id}, ${a.quantity}, ${a.price}, ${visitServiceId}
        WHERE EXISTS (SELECT 1 FROM visits WHERE id = ${id} AND updated_at = ${editTimestamp}::timestamptz)
      `);
    }
    for (const wid of workerIds) {
      transactionQueries.push(sql`
        INSERT INTO visit_workers (visit_id, worker_id, salon_id)
        SELECT ${id}, ${wid}, ${user.salon_id}
        WHERE EXISTS (SELECT 1 FROM visits WHERE id = ${id} AND updated_at = ${editTimestamp}::timestamptz)
        ON CONFLICT DO NOTHING
      `);
    }

    const transactionResults = await sql.transaction(transactionQueries);
    const [clientUpdate] = transactionResults[0] as any[];
    if (!clientUpdate) {
      const [currentClient] = await sql`
        SELECT loyalty_points FROM clients WHERE id = ${visit.client_id} AND salon_id = ${user.salon_id}
      `;
      if (!currentClient) return NextResponse.json({ error: 'Related client not found' }, { status: 404 });
      return NextResponse.json({
        error: 'The client no longer has enough points for this redemption, or the sale was changed elsewhere',
        available_points: Number(currentClient.loyalty_points || 0) + oldPointsRedeemed,
      }, { status: 409 });
    }

    // ── Update account transaction (reverse old, record new) ──
    try {
      await sql`DELETE FROM account_transactions WHERE reference_type = 'visit' AND reference_id = ${id} AND salon_id = ${user.salon_id}`;
      if (resolvedAccount && amountPaid > 0) {
        await sql`INSERT INTO account_transactions (salon_id, account_id, amount, direction, description, reference_type, reference_id, recorded_by, transaction_date)
          VALUES (${user.salon_id}, ${resolvedAccount.id}, ${amountPaid}, 'in', ${`Receipt ${visit.receipt_number} (edited)`}, 'visit', ${id}, ${user.id}, ${today})`;
      }
    } catch (accErr) {
      console.error('Account transaction update error (non-fatal):', accErr);
    }

    return NextResponse.json({
      success: true,
      visit_id: id,
      receipt_number: visit.receipt_number,
      total_amount: newTotal,
      points_earned: newPoints,
      points_redeemed: redeemPoints,
      points_discount: pointsDiscount,
      points_balance: Number(clientUpdate.points_balance),
      payment_method: effectivePaymentMethod,
      checkout_discount: checkoutDiscount,
      amount_paid: amountPaid,
      balance_due: balanceDue,
    });
  } catch (error) {
    console.error('Visits PUT error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// PATCH /api/visits/[id] - Record a balance payment against an existing visit
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role === 'viewer') {
      return NextResponse.json({ error: 'Viewers cannot record payments' }, { status: 403 });
    }

    const { id } = await params;
    const body = await request.json();
    const { payment_amount, payment_method, account_id } = body;

    const paymentAmt = Number(payment_amount);
    if (!payment_amount || paymentAmt <= 0) {
      return NextResponse.json({ error: 'Invalid payment amount' }, { status: 400 });
    }

    const [visit] = await sql`
      SELECT v.*, c.name AS client_name, c.phone AS client_phone
      FROM visits v
      JOIN clients c ON c.id = v.client_id
      WHERE v.id = ${id} AND v.salon_id = ${user.salon_id} AND v.is_active = true`;

    if (!visit) return NextResponse.json({ error: 'Visit not found' }, { status: 404 });
    if (Number(visit.balance_due) <= 0) {
      return NextResponse.json({ error: 'No outstanding balance on this visit' }, { status: 400 });
    }

    const addedPayment = Math.min(paymentAmt, Number(visit.balance_due));
    const newAmountPaid = Number(visit.amount_paid) + addedPayment;
    const newBalanceDue = Math.max(0, Number(visit.balance_due) - addedPayment);
    const newStatus = newBalanceDue === 0 ? 'paid' : 'partial';

    await sql`
      UPDATE visits
      SET amount_paid = ${newAmountPaid},
          balance_due = ${newBalanceDue},
          payment_status = ${newStatus},
          updated_at = NOW()
      WHERE id = ${id} AND salon_id = ${user.salon_id}`;

    // Record account transaction for the balance payment. account_id
    // (optional) lets this land on any account, not just the three system
    // ones — see POST /api/visits. Note: the existing UNIQUE(salon_id,
    // reference_id) constraint on 'visit' transactions means a second
    // balance payment always accumulates onto whichever account the first
    // payment picked, even if a different account is chosen here.
    try {
      const pm = payment_method || visit.payment_method;
      const resolvedAccount = await resolveInflowAccount(user.salon_id, pm, account_id);
      if (resolvedAccount) {
        await sql`INSERT INTO account_transactions
          (salon_id, account_id, amount, direction, description, reference_type, reference_id, recorded_by, transaction_date)
          VALUES (${user.salon_id}, ${resolvedAccount.id}, ${addedPayment}, 'in',
            ${'Balance payment – Receipt ' + visit.receipt_number}, 'visit', ${visit.id},
            ${user.id}, ${new Date().toISOString().split('T')[0]})
          ON CONFLICT (salon_id, reference_id)
          DO UPDATE SET amount = account_transactions.amount + ${addedPayment},
                        description = ${'Balance payment – Receipt ' + visit.receipt_number},
                        updated_at = NOW()`;
      }
    } catch (accErr) {
      console.error('Account transaction error (non-fatal):', accErr);
    }

    return NextResponse.json({
      id: visit.id,
      receipt_number: visit.receipt_number,
      total_amount: Number(visit.total_amount),
      checkout_discount: Number(visit.checkout_discount || 0),
      coupon_amount: Number(visit.coupon_amount || 0),
      previous_amount_paid: Number(visit.amount_paid),
      amount_paid: newAmountPaid,
      balance_due: newBalanceDue,
      points_redeemed: Number(visit.points_redeemed || 0),
      points_discount: Number(visit.points_discount || 0),
      payment_status: newStatus,
      payment_amount: addedPayment,
      payment_method: payment_method || visit.payment_method,
      client_name: visit.client_name,
      client_phone: visit.client_phone,
      created_at: visit.created_at,
    });
  } catch (error) {
    console.error('Visits PATCH error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// DELETE /api/visits/[id] - Soft delete a transaction
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'owner' && user.role !== 'admin') {
      return NextResponse.json({ error: 'Only owners and admins can void transactions' }, { status: 403 });
    }

    const { id } = await params;

    const [visit] = await sql`
      SELECT id, client_id, total_amount, checkout_discount, coupon_amount,
             points_discount, points_earned, points_redeemed, is_active
      FROM visits
      WHERE id = ${id} AND salon_id = ${user.salon_id}`;

    if (!visit || !visit.is_active) {
      return NextResponse.json({ error: 'Transaction not found' }, { status: 404 });
    }

    const [client] = await sql`
      SELECT id, loyalty_points, total_spent, total_visits FROM clients
      WHERE id = ${visit.client_id} AND salon_id = ${user.salon_id}`;

    if (!client) return NextResponse.json({ error: 'Related client not found' }, { status: 404 });

    const [voided] = await sql`
      WITH voided_visit AS (
        UPDATE visits SET
          is_active = false, status = 'voided',
          voided_at = NOW(), voided_by = ${user.id},
          deleted_at = NOW(), deleted_by = ${user.id}, updated_at = NOW()
        WHERE id = ${id} AND salon_id = ${user.salon_id} AND is_active = true
        RETURNING client_id, total_amount, checkout_discount, coupon_amount,
                  points_discount, points_earned, points_redeemed
      ),
      adjusted_client AS (
        UPDATE clients c SET
          loyalty_points = GREATEST(0, COALESCE(c.loyalty_points, 0)
            - COALESCE(v.points_earned, 0) + COALESCE(v.points_redeemed, 0)),
          total_spent = GREATEST(0, COALESCE(c.total_spent, 0) - GREATEST(0,
            v.total_amount - COALESCE(v.checkout_discount, 0)
              - COALESCE(v.coupon_amount, 0) - COALESCE(v.points_discount, 0))),
          total_visits = GREATEST(0, COALESCE(c.total_visits, 0) - 1),
          updated_at = NOW()
        FROM voided_visit v
        WHERE c.id = v.client_id AND c.salon_id = ${user.salon_id}
        RETURNING c.id
      )
      SELECT id FROM adjusted_client
    `;
    if (!voided) return NextResponse.json({ error: 'Transaction not found' }, { status: 404 });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Visits DELETE error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
