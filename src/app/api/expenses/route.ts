import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { resolveBranchId } from '@/lib/defaultBranch';
import { checkAccountBalance } from '@/lib/accounts';

export async function GET(request: NextRequest) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { searchParams } = new URL(request.url);
    const from   = searchParams.get('from_date');
    const to     = searchParams.get('to_date');
    const cat    = searchParams.get('category');
    const period = searchParams.get('period') || 'month';
    const pmFilter = searchParams.get('payment_method');

    let fromDate: string, toDate: string;
    const now = new Date();
    if (from && to) {
      fromDate = from; toDate = to;
    } else {
      switch (period) {
        case 'today': fromDate = toDate = now.toISOString().split('T')[0]; break;
        case 'week': {
          const d = new Date(now); d.setDate(d.getDate() - d.getDay());
          fromDate = d.toISOString().split('T')[0]; toDate = now.toISOString().split('T')[0]; break;
        }
        case 'last_month': {
          const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);
          fromDate = d.toISOString().split('T')[0];
          toDate   = new Date(now.getFullYear(), now.getMonth(), 0).toISOString().split('T')[0]; break;
        }
        case 'year':
          fromDate = `${now.getFullYear()}-01-01`; toDate = now.toISOString().split('T')[0]; break;
        default:
          fromDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
          toDate   = now.toISOString().split('T')[0];
      }
    }

    const branchId = user.branch_id;

    const minAmountParam = searchParams.get('minAmount');
    const maxAmountParam = searchParams.get('maxAmount');
    const minAmount = minAmountParam && !isNaN(parseFloat(minAmountParam)) ? parseFloat(minAmountParam) : null;
    const maxAmount = maxAmountParam && !isNaN(parseFloat(maxAmountParam)) ? parseFloat(maxAmountParam) : null;
    const descSearch = searchParams.get('search') || null;
    const descPattern = descSearch ? `%${descSearch}%` : null;

    const data = await sql`
      SELECT e.*, s.name AS created_by_staff_name
      FROM expenses e
      LEFT JOIN staff s ON s.id = e.created_by
      WHERE e.salon_id = ${user.salon_id}
        AND e.deleted_at IS NULL
        AND e.expense_date >= ${fromDate}
        AND e.expense_date <= ${toDate}
        AND (${cat}::text IS NULL OR e.category = ${cat}::text)
        AND (${pmFilter}::text IS NULL OR e.payment_method = ${pmFilter}::text)
        AND (${branchId}::uuid IS NULL OR e.branch_id = ${branchId}::uuid)
        AND (${minAmount}::numeric IS NULL OR e.amount >= ${minAmount}::numeric)
        AND (${maxAmount}::numeric IS NULL OR e.amount <= ${maxAmount}::numeric)
        AND (${descPattern}::text IS NULL OR e.description ILIKE ${descPattern}::text)
      ORDER BY e.expense_date DESC
    `;

    // Revenue: use visits so we can apply the same branch filter
    const revData = await sql`
      SELECT (total_amount - COALESCE(checkout_discount, 0) - COALESCE(coupon_amount, 0) - COALESCE(points_discount, 0)) AS amount FROM visits
      WHERE salon_id = ${user.salon_id} AND is_active = true
        AND created_at >= ${fromDate + 'T00:00:00.000Z'}
        AND created_at <= ${toDate + 'T23:59:59.999Z'}
        AND (${branchId}::uuid IS NULL OR branch_id = ${branchId}::uuid)`;

    const totalRevenue  = revData.reduce((s: number, r: any) => s + Number(r.amount), 0);
    const totalExpenses = data.reduce((s: number, e: any) => s + Number(e.amount), 0);

    const byCategory: Record<string, number> = {};
    const byPaymentMethod: Record<string, number> = {};
    for (const e of data as any[]) {
      byCategory[e.category]            = (byCategory[e.category]            || 0) + Number(e.amount);
      byPaymentMethod[e.payment_method] = (byPaymentMethod[e.payment_method] || 0) + Number(e.amount);
    }

    // Group categories into their optional parent group (e.g. "Fixed Costs").
    // Categories aren't a real FK on expenses (just a text field), so match
    // by name the same way the rest of this feature already does.
    const categoryRows = await sql`
      SELECT c.name, c.group_id, g.name AS group_name
      FROM expense_categories c
      LEFT JOIN expense_category_groups g ON g.id = c.group_id AND g.deleted_at IS NULL
      WHERE c.salon_id = ${user.salon_id} AND c.deleted_at IS NULL
    `;
    const nameToGroup = new Map<string, { id: string; name: string }>();
    for (const c of categoryRows as any[]) {
      if (c.group_id) nameToGroup.set(c.name.toLowerCase(), { id: c.group_id, name: c.group_name });
    }

    const byGroup = new Map<string, { groupId: string | null; groupName: string | null; amount: number; categories: { category: string; amount: number }[] }>();
    for (const [category, amount] of Object.entries(byCategory)) {
      const group = nameToGroup.get(category.toLowerCase()) ?? null;
      const key = group?.id ?? `__ungrouped__${category}`;
      if (!byGroup.has(key)) {
        byGroup.set(key, { groupId: group?.id ?? null, groupName: group?.name ?? null, amount: 0, categories: [] });
      }
      const entry = byGroup.get(key)!;
      entry.amount += amount;
      entry.categories.push({ category, amount });
    }

    // Attach branch_name to each expense row
    let expenses: any[] = data as any[];
    const expBranchIds = [...new Set((data as any[]).map((e: any) => e.branch_id).filter(Boolean))] as string[];
    if (expBranchIds.length > 0) {
      const brRows = await sql`SELECT id, name FROM branches WHERE id = ANY(${expBranchIds})`;
      const brMap: Record<string, string> = Object.fromEntries((brRows as any[]).map(b => [b.id, b.name]));
      expenses = (data as any[]).map((e: any) => ({ ...e, branch_name: e.branch_id ? (brMap[e.branch_id] ?? null) : null }));
    }

    return NextResponse.json({
      expenses,
      summary: {
        total:           totalExpenses,
        count:           data.length,
        revenue:         totalRevenue,
        netProfit:       totalRevenue - totalExpenses,
        byCategory:        Object.entries(byCategory).map(([category, amount]) => ({ category, amount })),
        byCategoryGrouped: [...byGroup.values()],
        byPaymentMethod:   Object.entries(byPaymentMethod).map(([method, amount]) => ({ method, amount })),
      },
      period: { from: fromDate, to: toDate },
    });
  } catch (err) {
    console.error('GET /api/expenses error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role === 'viewer') {
      return NextResponse.json({ error: 'Viewers cannot create expenses' }, { status: 403 });
    }

    const { category, amount, description, expense_date, account_id } = await request.json();
    if (!category?.trim()) return NextResponse.json({ error: 'Category is required' }, { status: 400 });
    if (!amount || Number(amount) <= 0) return NextResponse.json({ error: 'Amount must be greater than 0' }, { status: 400 });

    const branchId = await resolveBranchId(user);

    const expenseDate = expense_date || new Date().toISOString().split('T')[0];

    // account_id may be any of the salon's accounts (not just the three
    // system ones) — check it can cover this before recording the expense,
    // so an account can't be silently driven negative. No account_id means
    // this expense isn't tracked against any account (payment_method='other'),
    // same as before.
    let acctId: string | null = null;
    let pm = 'other';
    if (account_id) {
      const balanceCheck = await checkAccountBalance(account_id, user.salon_id, Number(amount));
      if (!balanceCheck.ok) return NextResponse.json({ error: balanceCheck.error }, { status: balanceCheck.status });
      acctId = balanceCheck.account.id;
      pm = balanceCheck.account.type === 'expense' ? 'bank' : balanceCheck.account.type;
    }

    const [data] = await sql`
      INSERT INTO expenses (salon_id, branch_id, category, amount, description, expense_date, payment_method, account_id, created_by)
      VALUES (${user.salon_id}, ${branchId}, ${category.trim()}, ${Number(amount)}, ${description?.trim() || null}, ${expenseDate}, ${pm}, ${acctId}, ${user.id})
      RETURNING *`;

    // Write 'out' transaction to the chosen account (non-fatal)
    try {
      if (acctId) {
        await sql`INSERT INTO account_transactions (salon_id, account_id, amount, direction, description, reference_type, reference_id, recorded_by, transaction_date)
          VALUES (${user.salon_id}, ${acctId}, ${Number(amount)}, 'out', ${description?.trim() || category.trim()}, 'expense', ${data.id}, ${user.id}, ${expenseDate})`;
      }
    } catch (accErr) {
      console.error('Expense account transaction error (non-fatal):', accErr);
    }

    return NextResponse.json(data, { status: 201 });
  } catch (err) {
    console.error('POST /api/expenses error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
