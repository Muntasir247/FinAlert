import { supabase } from './supabase';
import type { Transaction } from './transactions';

export interface Budget {
  id: string;
  user_id: string;
  monthly_income: number;
  savings_target_percentage: number;
  total_spending_budget: number;
  created_at: string;
  updated_at: string;
}

export interface CategoryBudget {
  id: string;
  budget_id: string;
  user_id: string;
  category: string;
  allocated_amount: number;
  percentage_of_budget: number;
  created_at: string;
  updated_at: string;
}

export interface BudgetPlan {
  budget: Budget;
  categoryBudgets: CategoryBudget[];
}

export interface SaveBudgetInput {
  monthly_income: number;
  savings_target_percentage: number;
  total_spending_budget: number;
  categoryBudgets: {
    category: string;
    allocated_amount: number;
    percentage_of_budget: number;
  }[];
}

export interface CategoryBudgetWithSpend {
  category: string;
  limit: number;
  spent: number;
  remaining: number;
  percentage_used: number;
  percentage_of_budget: number;
}

// Combine the plan's category limits with the current month's logged expenses
// to produce live per-category budget usage.
export function computeCategoryBudgetsWithSpend(
  categoryBudgets: CategoryBudget[],
  transactions: Transaction[],
  now: Date = new Date(),
  familySpentThisMonth: number = 0
): CategoryBudgetWithSpend[] {
  const monthKey = now.getFullYear() * 100 + (now.getMonth() + 1);

  const spentByCategory: Record<string, number> = {};
  for (const tx of transactions) {
    if (tx.type !== 'expense') continue;
    const [y, m] = tx.date.split('-').map(Number);
    if (y * 100 + m !== monthKey) continue;
    spentByCategory[tx.category] = (spentByCategory[tx.category] || 0) + tx.amount;
  }

  return categoryBudgets.map((cb) => {
    let spent = spentByCategory[cb.category] || 0;
    if (cb.category === 'Family') {
      spent += familySpentThisMonth;
    }
    const limit = cb.allocated_amount;
    const remaining = limit - spent;
    const percentage_used = limit > 0 ? (spent / limit) * 100 : 0;
    return {
      category: cb.category,
      limit,
      spent,
      remaining,
      percentage_used,
      percentage_of_budget: cb.percentage_of_budget,
    };
  });
}

// Fetch the user's most recent budget plan (budget + its category limits).
// Returns null when the user has not set up a budget yet.
export async function fetchBudgetPlan(userId: string): Promise<BudgetPlan | null> {
  const { data: budget, error } = await supabase
    .from('budgets')
    .select('*')
    .eq('user_id', userId)
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw error;
  }

  if (!budget) {
    return null;
  }

  const { data: categoryBudgets, error: catError } = await supabase
    .from('category_budgets')
    .select('*')
    .eq('budget_id', budget.id)
    .order('created_at', { ascending: true });

  if (catError) {
    throw catError;
  }

  return {
    budget: budget as Budget,
    categoryBudgets: (categoryBudgets ?? []) as CategoryBudget[],
  };
}

// Create or update the user's active budget plan. If a plan already exists it
// is updated in place (and its category limits replaced), otherwise a new plan
// is inserted — keeping exactly one active plan per user.
export async function saveBudgetPlan(
  userId: string,
  input: SaveBudgetInput
): Promise<BudgetPlan> {
  const existing = await fetchBudgetPlan(userId);

  let budgetId: string;

  if (existing) {
    const { data, error } = await supabase
      .from('budgets')
      .update({
        monthly_income: input.monthly_income,
        savings_target_percentage: input.savings_target_percentage,
        total_spending_budget: input.total_spending_budget,
        updated_at: new Date().toISOString(),
      })
      .eq('id', existing.budget.id)
      .select()
      .single();

    if (error) {
      throw error;
    }

    budgetId = (data as Budget).id;

    const { error: delError } = await supabase
      .from('category_budgets')
      .delete()
      .eq('budget_id', budgetId);

    if (delError) {
      throw delError;
    }
  } else {
    const { data, error } = await supabase
      .from('budgets')
      .insert({
        user_id: userId,
        monthly_income: input.monthly_income,
        savings_target_percentage: input.savings_target_percentage,
        total_spending_budget: input.total_spending_budget,
      })
      .select()
      .single();

    if (error) {
      throw error;
    }

    budgetId = (data as Budget).id;
  }

  const { data: inserted, error: insertError } = await supabase
    .from('category_budgets')
    .insert(
      input.categoryBudgets.map((cb) => ({
        budget_id: budgetId,
        user_id: userId,
        category: cb.category,
        allocated_amount: cb.allocated_amount,
        percentage_of_budget: cb.percentage_of_budget,
      }))
    )
    .select();

  if (insertError) {
    throw insertError;
  }

  return {
    budget: {
      id: budgetId,
      user_id: userId,
      monthly_income: input.monthly_income,
      savings_target_percentage: input.savings_target_percentage,
      total_spending_budget: input.total_spending_budget,
      created_at: existing?.budget.created_at ?? new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    categoryBudgets: (inserted ?? []) as CategoryBudget[],
  };
}

// Fetch the user's total payments (payments + extras) toward shared family
// expenses for the current month.
export async function fetchUserFamilySpendThisMonth(
  userId: string,
  now: Date = new Date()
): Promise<number> {
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
  const { data: member, error: memberError } = await supabase
    .from('family_members')
    .select('id')
    .eq('user_id', userId)
    .maybeSingle();

  if (memberError || !member) return 0;

  const { data: txs, error: txError } = await supabase
    .from('family_transactions')
    .select('amount, type, created_at')
    .eq('member_id', member.id)
    .in('type', ['payment', 'extra'])
    .gte('created_at', monthStart);

  if (txError || !txs) return 0;

  return txs.reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
}

// Sync the user's family contribution edit from the family screen into
// their active budget plan's 'Family' category allocation.
export async function syncFamilyCategoryBudget(userId: string, amount: number): Promise<void> {
  const plan = await fetchBudgetPlan(userId);
  if (!plan) return;

  const roundedAmount = Math.max(0, Math.round(amount * 100) / 100);
  const spendingBudget = plan.budget.total_spending_budget;
  const percentage = spendingBudget > 0 ? (roundedAmount / spendingBudget) * 100 : 0;
  const roundedPct = Math.round(percentage * 100) / 100;

  const existingFamilyCat = plan.categoryBudgets.find((cb) => cb.category === 'Family');

  if (existingFamilyCat) {
    const { error } = await supabase
      .from('category_budgets')
      .update({
        allocated_amount: roundedAmount,
        percentage_of_budget: roundedPct,
        updated_at: new Date().toISOString(),
      })
      .eq('id', existingFamilyCat.id);

    if (error) {
      console.error('Failed to sync family category budget:', error);
      throw error;
    }
  } else {
    const { error } = await supabase
      .from('category_budgets')
      .insert({
        budget_id: plan.budget.id,
        user_id: userId,
        category: 'Family',
        allocated_amount: roundedAmount,
        percentage_of_budget: roundedPct,
      });

    if (error) {
      console.error('Failed to insert family category budget:', error);
      throw error;
    }
  }
}

// Sync the user's budget plan 'Family' allocation to their family member
// contribution limit (unless they are a Dependent).
export async function syncUserFamilyContribution(userId: string, amount: number): Promise<void> {
  const { data: member, error } = await supabase
    .from('family_members')
    .select('id, role')
    .eq('user_id', userId)
    .maybeSingle();

  if (error || !member) return;

  // Dependents cannot contribute
  if (member.role === 'Dependent') return;

  const roundedAmount = Math.max(0, Math.round(amount * 100) / 100);
  await supabase.rpc('update_own_contribution', {
    p_member_id: member.id,
    p_limit: roundedAmount,
  });
}
