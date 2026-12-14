-- Ativa um plano pago para a conta do dono, para não perder a Gestão quando
-- a migração 20261214110000_management_paid_only.sql for aplicada.
--
-- RODE DEPOIS de 20261214100000_plan_credits.sql e ANTES de
-- 20261214110000_management_paid_only.sql (Supabase > SQL Editor > Run).
--
-- Troque o e-mail abaixo se o seu login no Blue Render for outro.
-- Plano Studio por 36 meses. Atenção: a partir daí o saldo de créditos desta
-- conta passa a ser REDEFINIDO para 7.000 todo mês (regra dos planos pagos).

insert into public.plan_grants (email, user_id, plan, months, source, status, starts_at, ends_at, next_refill_at, notes, created_by)
select lower(u.email), u.id, 'studio', 36, 'admin', 'active', now(), now() + interval '36 months', now(), 'Conta do dono (ativação manual)', 'sql-editor'
from auth.users u
where lower(u.email) = lower('jpmaiasilv@gmail.com')
  and not exists (select 1 from public.plan_grants g where g.user_id = u.id and g.status = 'active');

-- Conferência: deve mostrar 1 linha com o plano 'studio' e status 'active'.
-- Se não mostrar nada, o e-mail acima não é o do seu login: troque e rode de novo.
select email, plan, status, ends_at from public.plan_grants where email = lower('jpmaiasilv@gmail.com');
