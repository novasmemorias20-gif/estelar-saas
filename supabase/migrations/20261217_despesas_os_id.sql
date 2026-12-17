-- Custo por OS (17/12/2026)
-- Liga uma despesa a uma ordem de serviço: material, combustível,
-- transporte etc. gastos naquela OS. A despesa continua sendo uma só —
-- aparece no Financeiro e na OS, sem duplicar.
--
-- Pré-requisito: as tabelas public.despesas e public.ordens_servico já
-- existem (o Financeiro já usa despesas). Este arquivo NÃO cria tabela,
-- NÃO mexe em RLS/políticas e pode ser rodado mais de uma vez sem erro
-- (idempotente).
--
-- Como aplicar: painel do Supabase > SQL Editor > colar este arquivo
-- inteiro > Run. Depois abrir uma OS no Cosmos e lançar um custo de teste.

alter table public.despesas
  add column if not exists os_id uuid
  references public.ordens_servico (id) on delete set null;

create index if not exists despesas_os_id_idx
  on public.despesas (os_id);

comment on column public.despesas.os_id is
  'OS à qual este custo pertence (material, combustível, transporte...). Null = despesa geral, sem OS. Ao excluir a OS, vira null e a despesa continua no Financeiro.';

-- Rollback (só se quiser desfazer; apaga o vínculo, não as despesas):
--   drop index if exists public.despesas_os_id_idx;
--   alter table public.despesas drop column if exists os_id;
