-- Migration: Disallow Dependents from Recording Transactions & Add Family to Category Budgets Check
-- 1. Updates category_budgets check constraint to permit 'Family' as a valid budget category.
-- 2. Updates record_family_transaction RPC to enforce that Dependents (whose contribution is 0) cannot record transactions.

-- ── 1. Allow 'Family' in category_budgets ───────────────────────────────────

alter table public.category_budgets
  drop constraint if exists category_budgets_category_check;

alter table public.category_budgets
  add constraint category_budgets_category_check check (category in (
    'Bills & Utilities',
    'Food & Dining',
    'Grocery',
    'Transport',
    'Health',
    'Shopping',
    'Entertainment',
    'Other',
    'Family'
  ));

-- ── 2. Guard record_family_transaction against Dependents ───────────────────

create or replace function public.record_family_transaction(
  p_expense_id uuid,
  p_member_id uuid,
  p_type text,
  p_amount numeric,
  p_note text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_family_id uuid;
  v_tx_id uuid;
  v_total numeric;
  v_paid numeric;
  v_member_role text;
begin
  select family_id, total into v_family_id, v_total
    from public.family_expenses
   where id = p_expense_id;

  if v_family_id is null then
    raise exception 'EXPENSE_NOT_FOUND';
  end if;
  if not public.is_family_member(v_family_id) then
    raise exception 'NOT_A_MEMBER';
  end if;

  select role into v_member_role
    from public.family_members
   where id = p_member_id and family_id = v_family_id;

  if v_member_role is null then
    raise exception 'MEMBER_NOT_IN_FAMILY';
  end if;

  -- Dependents have 0 contribution and cannot add transactions
  if v_member_role = 'Dependent' then
    raise exception 'DEPENDENT_CANNOT_TRANSACT';
  end if;

  if p_type in ('payment', 'extra') then
    select coalesce(sum(fc.paid_amount), 0) into v_paid
      from public.family_expense_contributors fc
     where fc.expense_id = p_expense_id;

    if v_paid + p_amount > v_total + 0.01 then
      raise exception 'OVERPAY_EXCEEDS_EXPENSE';
    end if;
  end if;

  insert into public.family_transactions (family_id, expense_id, member_id, type, amount, note)
  values (v_family_id, p_expense_id, p_member_id, p_type, p_amount, coalesce(p_note, ''))
  returning id into v_tx_id;

  if p_type in ('payment', 'extra') then
    insert into public.family_expense_contributors (expense_id, member_id, amount, paid_amount)
    values (p_expense_id, p_member_id, 0, 0)
    on conflict (expense_id, member_id) do nothing;

    update public.family_expense_contributors
    set paid_amount = paid_amount + p_amount
    where expense_id = p_expense_id and member_id = p_member_id;
  end if;

  return v_tx_id;
end;
$$;

revoke execute on function public.record_family_transaction(uuid, uuid, text, numeric, text) from public;
grant execute on function public.record_family_transaction(uuid, uuid, text, numeric, text) to authenticated;
