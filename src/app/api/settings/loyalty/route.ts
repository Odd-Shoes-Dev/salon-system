import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';

export async function PATCH(request: NextRequest) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (!['owner', 'admin'].includes(user.role)) {
      return NextResponse.json({ error: 'Only owners and admins can update loyalty settings' }, { status: 403 });
    }

    const body = await request.json();
    const pointsPerUgx = Number(body.loyalty_points_per_ugx);
    const minimumPoints = Number(body.loyalty_threshold);
    const redemptionPoints = body.loyalty_redemption_points === null || body.loyalty_redemption_points === ''
      ? null
      : Number(body.loyalty_redemption_points);
    const redemptionValue = body.loyalty_redemption_value_ugx === null || body.loyalty_redemption_value_ugx === ''
      ? null
      : Number(body.loyalty_redemption_value_ugx);

    if (!Number.isSafeInteger(pointsPerUgx) || pointsPerUgx < 1 || pointsPerUgx > 2147483647) {
      return NextResponse.json({ error: 'Points earned per 1,000 UGX must be a positive whole number' }, { status: 400 });
    }
    if (!Number.isSafeInteger(minimumPoints) || minimumPoints < 1 || minimumPoints > 2147483647) {
      return NextResponse.json({ error: 'Minimum points to redeem must be a positive whole number' }, { status: 400 });
    }
    if ((redemptionPoints === null) !== (redemptionValue === null)) {
      return NextResponse.json({ error: 'Enter both redemption conversion values, or leave both blank to disable redemption' }, { status: 400 });
    }
    if (redemptionPoints !== null && (!Number.isSafeInteger(redemptionPoints) || redemptionPoints < 1 ||
        redemptionPoints > 2147483647 || !Number.isSafeInteger(redemptionValue) ||
        (redemptionValue as number) < 1 || (redemptionValue as number) > 2147483647)) {
      return NextResponse.json({ error: 'Redemption conversion values must be positive whole numbers' }, { status: 400 });
    }

    const [data] = await sql`
      UPDATE salons SET
        loyalty_points_per_ugx = ${pointsPerUgx},
        loyalty_threshold = ${minimumPoints},
        loyalty_redemption_points = ${redemptionPoints},
        loyalty_redemption_value_ugx = ${redemptionValue},
        updated_at = NOW()
      WHERE id = ${user.salon_id}
      RETURNING loyalty_points_per_ugx, loyalty_threshold,
                loyalty_redemption_points, loyalty_redemption_value_ugx
    `;
    if (!data) return NextResponse.json({ error: 'Failed to save loyalty settings' }, { status: 500 });
    return NextResponse.json(data);
  } catch (error) {
    console.error('Loyalty settings update error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
