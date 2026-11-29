-- 023_wallet_deposit_bridge.sql
--
-- Wallet is the single money model. Stripe Checkout only proves that money
-- arrived; this function is the ONLY path that turns that proof into spendable
-- balance. The transaction insert and wallet update happen in one transaction,
-- and (user_id, related_id) makes every retry / duplicate Stripe event a no-op.
-- A deposit blocked by the daily cap stays `pending` for review; money that
-- reached Stripe is never dropped.

create unique index if not exists transactions_deposit_source_uniq
  on public.transactions (user_id, related_id)
  where type = 'deposit' and related_id is not null;

create or replace function public.credit_wallet_deposit(
  p_user_id uuid,
  p_amount numeric,
  p_source text,
  p_event_id text default null,
  p_payment_intent_id text default null,
  p_checkout_session_id text default null,
  p_request_id text default null,
  p_daily_limit numeric default 1000
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_balance numeric;
  v_tx_id uuid;
  v_tx_status text;
  v_daily numeric;
  v_source text := 'wallet_topup:' || p_source;
begin
  if p_user_id is null or p_amount is null or p_amount <= 0 then
    raise exception using errcode = '22023', message = 'invalid_deposit';
  end if;
  if p_source is null or length(trim(p_source)) = 0 then
    raise exception using errcode = '22023', message = 'invalid_deposit_source';
  end if;
  if p_daily_limit is null or p_daily_limit <= 0 then
    raise exception using errcode = '22023', message = 'invalid_daily_limit';
  end if;

  -- Serialize every credit for this wallet. The duplicate check MUST come
  -- before the daily-cap check: replaying an already credited deposit is a
  -- success even when the user has since reached the cap.
  insert into public.wallets (user_id, balance)
  values (p_user_id, 0)
  on conflict (user_id) do nothing;

  perform 1 from public.wallets where user_id = p_user_id for update;

  select id, status into v_tx_id, v_tx_status
  from public.transactions
  where user_id = p_user_id
    and related_id = v_source
    and type = 'deposit';

  if v_tx_id is not null then
    select balance into v_balance from public.wallets where user_id = p_user_id;
    if v_tx_status = 'completed' then
      return jsonb_build_object('status', 'duplicate', 'transaction_id', v_tx_id, 'balance', v_balance);
    end if;
    return jsonb_build_object('status', 'pending_review', 'transaction_id', v_tx_id, 'balance', v_balance);
  end if;

  select coalesce(sum(amount), 0) into v_daily
  from public.transactions
  where user_id = p_user_id
    and type = 'deposit'
    and status = 'completed'
    and created_at >= now() - interval '24 hours';

  if v_daily + p_amount > p_daily_limit then
    -- Money already arrived at Stripe: never lose or silently credit it. Keep
    -- an auditable pending row for manual review instead of an exception that
    -- would make Stripe retry forever.
    insert into public.transactions (
      id, user_id, type, status, amount, related_id, description, metadata
    ) values (
      gen_random_uuid(), p_user_id, 'deposit', 'pending', p_amount, v_source,
      'Wallet top-up pending daily-limit review',
      jsonb_build_object(
        'source', 'stripe_checkout', 'review_reason', 'daily_deposit_limit',
        'event_id', p_event_id, 'payment_intent_id', p_payment_intent_id,
        'checkout_session_id', p_checkout_session_id, 'deposit_request_id', p_request_id
      )
    )
    on conflict (user_id, related_id) where type = 'deposit' do nothing
    returning id into v_tx_id;

    select balance into v_balance from public.wallets where user_id = p_user_id;
    return jsonb_build_object('status', 'pending_review', 'transaction_id', v_tx_id, 'balance', v_balance);
  end if;

  insert into public.transactions (
    id, user_id, type, status, amount, related_id, description, metadata, completed_at
  ) values (
    gen_random_uuid(), p_user_id, 'deposit', 'completed', p_amount, v_source,
    'Wallet top-up (Stripe Checkout)',
    jsonb_build_object(
      'source', 'stripe_checkout',
      'event_id', p_event_id,
      'payment_intent_id', p_payment_intent_id,
      'checkout_session_id', p_checkout_session_id,
      'deposit_request_id', p_request_id
    ),
    now()
  )
  on conflict (user_id, related_id)
    where type = 'deposit'
  do nothing
  returning id into v_tx_id;

  if v_tx_id is null then
    -- Another event won the race after the first lookup.
    select id, status into v_tx_id, v_tx_status
    from public.transactions
    where user_id = p_user_id and related_id = v_source and type = 'deposit';
    select balance into v_balance from public.wallets where user_id = p_user_id;
    if v_tx_status = 'completed' then
      return jsonb_build_object('status', 'duplicate', 'transaction_id', v_tx_id, 'balance', v_balance);
    end if;
    return jsonb_build_object('status', 'pending_review', 'transaction_id', v_tx_id, 'balance', v_balance);
  end if;

  update public.wallets
  set balance = balance + p_amount, updated_at = now()
  where user_id = p_user_id
  returning balance into v_balance;

  return jsonb_build_object('status', 'credited', 'transaction_id', v_tx_id, 'balance', v_balance);
end;
$$;

revoke all on function public.credit_wallet_deposit(uuid, numeric, text, text, text, text, text, numeric) from public, anon, authenticated;
grant execute on function public.credit_wallet_deposit(uuid, numeric, text, text, text, text, text, numeric) to service_role;
